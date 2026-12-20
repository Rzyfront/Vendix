jest.mock('../../../payment-links/payment-links.service', () => ({ PaymentLinksService: class {} }));

import { WorkflowInstanceRow } from '../workflow-engine.types';
import { HttpCallError } from './http.actions';
import { WorkflowExternalConnectorActions } from './external-connectors.actions';
import { WorkflowActionContext, WorkflowActionInputError } from './workflow-action.types';

const instance = { id: 42, store_id: 3, reference: 'SOL-0042', data: {} } as unknown as WorkflowInstanceRow;

const shipmentMap = {
  carrier: 'coordinadora',
  origin_name: 'Tienda',
  origin_phone: '3001234567',
  origin_street: 'Calle 1 # 2-3',
  origin_city: 'Bogotá',
  origin_state: 'DC',
  origin_postal_code: '110111',
  destination_name: 'Ana',
  destination_phone: '3007654321',
  destination_email: 'ana@correo.co',
  destination_street: 'Carrera 4 # 5-6',
  destination_city: 'Medellín',
  destination_state: 'AN',
  destination_postal_code: '050001',
  weight_kg: '1.5',
};

function build() {
  const client = {
    alegraCreateContact: jest.fn().mockResolvedValue({ id: '77', number: null, total: null }),
    alegraCreateInvoice: jest.fn().mockResolvedValue({ id: '300', number: 'FV-12', total: 23800 }),
    enviaQuote: jest.fn().mockResolvedValue([
      { carrier: 'coordinadora', service: 'ground', price: 12000, currency: 'COP', days: '3' },
      { carrier: 'coordinadora', service: 'express', price: 18000, currency: 'COP', days: '1' },
    ]),
    enviaCreateGuide: jest.fn().mockResolvedValue({
      tracking_number: '123',
      tracking_url: 'https://envia.com/t/123',
      label_url: 'https://s3/label.pdf',
      price: 12000,
      carrier: 'coordinadora',
      service: 'ground',
    }),
    mercadoPagoCreateLink: jest.fn().mockResolvedValue({ url: 'https://mp/link', id: 'pref-1' }),
    mercadoPagoPaymentStatus: jest
      .fn()
      .mockResolvedValue({ status: 'approved', paid: true, amount: 45000, transaction_id: '1' }),
  };
  const prisma = {
    store_settings: {
      findFirst: jest.fn().mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } }),
    },
  };
  const asPublisher = jest.fn((fn: () => Promise<unknown>) => fn());
  const actions = new WorkflowExternalConnectorActions(prisma as never, client as never, {} as never);
  const run = (action: string, map: Record<string, unknown>, extra: Partial<WorkflowActionContext> = {}) =>
    actions.handlers[action as keyof typeof actions.handlers]!({
      instance,
      map,
      actingUserId: 1,
      permissions: [],
      asPublisher,
      ...extra,
    } as WorkflowActionContext);
  return { client, run, asPublisher };
}

describe('External connector actions — batch 2 (QUI-1225 F6)', () => {
  describe('Alegra', () => {
    it('creates a contact (client by default) and saves its id', async () => {
      const k = build();
      const res = await k.run(
        'vendix.alegra.create_contact',
        { name: 'Ana Pérez', identification_type: 'CC', identification: '1020', credential: 'ALEGRA' },
        { output: { tercero: 'id' } },
      );
      expect(k.client.alegraCreateContact).toHaveBeenCalledWith(
        3,
        'ALEGRA',
        expect.objectContaining({ name: 'Ana Pérez', identificationType: 'CC', identification: '1020', contactType: 'client' }),
      );
      expect(res.fields).toEqual({ tercero: '77' });
    });

    it('creates a draft invoice dated on the store business day with parsed items', async () => {
      const k = build();
      const res = await k.run(
        'vendix.alegra.create_invoice',
        { client_identification: '1020', items: '5 | 2 | 10000 | 3\n\n8|1|500.5\n', due_days: '15' },
        { output: { factura: 'number', total: 'total' } },
      );
      const arg = k.client.alegraCreateInvoice.mock.calls[0][2];
      expect(arg).toEqual(
        expect.objectContaining({
          clientId: undefined,
          clientIdentification: '1020',
          items: [
            { id: 5, quantity: 2, price: 10000, taxId: 3 },
            { id: 8, quantity: 1, price: 500.5 },
          ],
          status: 'draft',
          dueDays: 15,
        }),
      );
      expect(arg.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      const days = (Date.parse(arg.dueDate) - Date.parse(arg.date)) / 86_400_000;
      expect(days).toBe(15);
      expect(k.asPublisher).toHaveBeenCalled();
      expect(res.fields).toEqual({ factura: 'FV-12', total: 23800 });
    });

    it('needs exactly one client and well-formed item lines', async () => {
      const k = build();
      await expect(k.run('vendix.alegra.create_invoice', { items: '5|1|1' })).rejects.toBeInstanceOf(
        WorkflowActionInputError,
      );
      await expect(
        k.run('vendix.alegra.create_invoice', { client_id: '4', client_identification: '1020', items: '5|1|1' }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
      await expect(
        k.run('vendix.alegra.create_invoice', { client_id: '4', items: 'camisa | 1 | 1000' }),
      ).rejects.toThrow(/id del ítem en Alegra \| cantidad \| precio/);
      await expect(
        k.run('vendix.alegra.create_invoice', { client_id: '4', items: '5 | 1 | 1000 | IVA' }),
      ).rejects.toThrow(/id del impuesto/);
      expect(k.client.alegraCreateInvoice).not.toHaveBeenCalled();
    });

    it('a permanent refusal fails the step; a temporary one is retried', async () => {
      const k = build();
      k.client.alegraCreateContact.mockRejectedValueOnce(new HttpCallError('invalid', 'Alegra rechazó', false));
      await expect(
        k.run('vendix.alegra.create_contact', { name: 'A', identification_type: 'CC', identification: '1' }),
      ).rejects.toEqual(new WorkflowActionInputError('Alegra rechazó'));
      k.client.alegraCreateContact.mockRejectedValueOnce(new HttpCallError('network', 'caído', true));
      const e = await k
        .run('vendix.alegra.create_contact', { name: 'A', identification_type: 'CC', identification: '1' })
        .catch((x) => x);
      expect(e).not.toBeInstanceOf(WorkflowActionInputError);
      expect(e.message).toBe('caído');
    });
  });

  describe('Envía', () => {
    it('quotes with default dimensions and saves the cheapest rate; the AI reads the options', async () => {
      const k = build();
      const res = await k.run('vendix.envia.quote', shipmentMap, {
        output: { costo: 'price', transportadora: 'carrier', dias: 'days' },
      });
      const shipment = k.client.enviaQuote.mock.calls[0][2];
      expect(shipment).toEqual(
        expect.objectContaining({
          carrier: 'coordinadora',
          weightKg: 1.5,
          lengthCm: 10,
          widthCm: 10,
          heightCm: 10,
          declaredValue: 0,
          environment: 'production',
        }),
      );
      expect(shipment.destination).toEqual(expect.objectContaining({ email: 'ana@correo.co', state: 'AN' }));
      expect(shipment.origin.email).toBeUndefined();
      expect(res.fields).toEqual({ costo: 12000, transportadora: 'coordinadora', dias: '3' });
      expect((res.data as { options: unknown[] }).options).toHaveLength(2);
    });

    it('creates the guide in sandbox and saves tracking number and label', async () => {
      const k = build();
      const res = await k.run(
        'vendix.envia.create_guide',
        { ...shipmentMap, environment: 'sandbox', service: 'ground', credential: 'ENVIA' },
        { output: { guia: 'tracking_number', etiqueta: 'label_url' } },
      );
      expect(k.client.enviaCreateGuide).toHaveBeenCalledWith(
        3,
        'ENVIA',
        expect.objectContaining({ environment: 'sandbox', service: 'ground' }),
      );
      expect(res.fields).toEqual({ guia: '123', etiqueta: 'https://s3/label.pdf' });
    });

    it('a dimension rendered below 1 cm fails the step before calling Envía', async () => {
      const k = build();
      // The contract's `min: 1` is enforced at run time by actionInputs().int.
      await expect(k.run('vendix.envia.quote', { ...shipmentMap, length_cm: '0' })).rejects.toThrow(/"length_cm".*>= 1/);
      await expect(k.run('vendix.envia.quote', { ...shipmentMap, width_cm: '-5' })).rejects.toBeInstanceOf(
        WorkflowActionInputError,
      );
      expect(k.client.enviaQuote).not.toHaveBeenCalled();
    });

    it('a missing required address input fails the step', async () => {
      const k = build();
      const { destination_city: _city, ...map } = shipmentMap;
      await expect(k.run('vendix.envia.create_guide', map)).rejects.toBeInstanceOf(WorkflowActionInputError);
      expect(k.client.enviaCreateGuide).not.toHaveBeenCalled();
    });
  });

  describe('Mercado Pago', () => {
    it('creates a link with the outbox id as idempotency key and the request as default reference', async () => {
      const k = build();
      const res = await k.run(
        'vendix.mercadopago.payment_link',
        { title: 'Pedido 12', amount: '45000' },
        { output: { link: 'url', pref: 'id' }, outboxId: 9 },
      );
      expect(k.client.mercadoPagoCreateLink).toHaveBeenCalledWith(
        3,
        undefined,
        { title: 'Pedido 12', amount: 45000, reference: 'SOL-0042', payerEmail: undefined },
        'wf-9',
      );
      expect(res.fields).toEqual({ link: 'https://mp/link', pref: 'pref-1' });
      expect(res.data).toEqual({ url: 'https://mp/link', id: 'pref-1', reference: 'SOL-0042' });
    });

    it('a link with the default reference is found by «Consultar pago» with {{instance.reference}}', async () => {
      const k = build();
      await k.run('vendix.mercadopago.payment_link', { title: 'Pedido 12', amount: '45000' }, { outboxId: 9 });
      const sentReference = k.client.mercadoPagoCreateLink.mock.calls[0][2].reference;
      // What the designer writes after the template engine renders {{instance.reference}}.
      await k.run('vendix.mercadopago.payment_status', { reference: instance.reference });
      expect(k.client.mercadoPagoPaymentStatus.mock.calls[0][2].reference).toBe(sentReference);
    });

    it('reads a payment by reference and saves status, paid and amount', async () => {
      const k = build();
      const res = await k.run(
        'vendix.mercadopago.payment_status',
        { reference: ' SOL-0042 ' },
        { output: { estado: 'status', pagado: 'paid', valor: 'amount' } },
      );
      expect(k.client.mercadoPagoPaymentStatus).toHaveBeenCalledWith(3, undefined, {
        reference: 'SOL-0042',
        paymentId: undefined,
      });
      expect(res.fields).toEqual({ estado: 'approved', pagado: true, valor: 45000 });
    });
  });
});
