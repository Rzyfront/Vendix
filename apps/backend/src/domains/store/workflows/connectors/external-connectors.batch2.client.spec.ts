import { ResolvedCredential } from '../secrets/workflow-secrets.service';
import { OutboundHttpRequest, OutboundHttpResponse, OutboundTimeoutError } from '../webhooks/webhook-transport';
import { HttpCallError } from '../engine/actions/http.actions';
import { EnviaShipment, ExternalConnectorsClient } from './external-connectors.client';

const ALEGRA = 'contabilidad@tienda.co:a1b2c3d4e5f6';
const MP_TOKEN = 'APP_USR-1234567890-121413-abcdef0123456789';

function key(name: string, value: string, allowed_host: string): ResolvedCredential {
  return { name, kind: 'api_key', meta: { placement: 'bearer', allowed_host }, value };
}

const res = (status: number, body: unknown = {}): OutboundHttpResponse => ({
  status,
  headers: {},
  body: typeof body === 'string' ? body : JSON.stringify(body),
  truncated: false,
});

function build(stored: ResolvedCredential[], replies: OutboundHttpResponse[] = []) {
  const secrets = {
    resolveCredential: jest.fn(async (_s: number, name: string) => stored.find((c) => c.name === name) ?? null),
    apiKeyNamesForHost: jest.fn(async (_s: number, host: string) =>
      stored.filter((c) => c.kind === 'api_key' && c.meta?.allowed_host === host).map((c) => c.name),
    ),
  };
  const limits = { consume: jest.fn().mockResolvedValue({ allowed: true }), refusal: jest.fn() };
  const audit = { recordNow: jest.fn().mockResolvedValue({}) };
  const client = new ExternalConnectorsClient(secrets as never, limits as never, audit as never);
  const sent: OutboundHttpRequest[] = [];
  const queue = [...replies];
  client.transport = jest.fn(async (req: OutboundHttpRequest) => {
    sent.push(req);
    return queue.shift() ?? res(200, {});
  });
  client.resolver = jest.fn(async () => [{ address: '52.1.2.3', family: 4 }]);
  return { client, secrets, limits, audit, sent };
}

const body = (req: OutboundHttpRequest) => JSON.parse(req.body as string);

const address = (name: string) => ({
  name,
  phone: '3001234567',
  street: 'Calle 1 # 2-3',
  city: 'Bogotá',
  state: 'dc',
  postalCode: '110111',
});

const shipment = (over: Partial<EnviaShipment> = {}): EnviaShipment => ({
  carrier: 'Coordinadora',
  origin: address('Tienda'),
  destination: { ...address('Ana'), email: 'ana@correo.co' },
  weightKg: 1.5,
  lengthCm: 20,
  widthCm: 15,
  heightCm: 10,
  declaredValue: 50000,
  content: 'Ropa',
  environment: 'production',
  ...over,
});

const rates = {
  meta: 'rate',
  data: [
    { carrier: 'coordinadora', service: 'express', totalPrice: 18000, currency: 'COP', deliveryDate: { dateDifference: 1 } },
    { carrier: 'coordinadora', service: 'ground', totalPrice: 12000, currency: 'COP', deliveryEstimate: '2-3 días' },
  ],
};

describe('ExternalConnectorsClient — batch 2 (QUI-1225 F6)', () => {
  describe('Alegra', () => {
    it('creates a person contact with Basic auth of correo:token, only to api.alegra.com, and audits the name', async () => {
      const k = build([key('ALEGRA', ALEGRA, 'api.alegra.com')], [res(201, { id: 77 })]);
      const out = await k.client.alegraCreateContact(3, undefined, {
        name: 'Ana María Pérez',
        identificationType: 'CC',
        identification: '1020304050',
        contactType: 'client',
        email: 'ana@correo.co',
        city: 'Bogotá',
      });
      expect(out).toEqual({ id: '77', number: null, total: null });
      expect(k.sent[0].url).toBe('https://api.alegra.com/api/v1/contacts');
      expect(k.sent[0].headers?.Authorization).toBe(`Basic ${Buffer.from(ALEGRA).toString('base64')}`);
      expect(body(k.sent[0])).toEqual({
        name: 'Ana María Pérez',
        nameObject: { firstName: 'Ana', lastName: 'María Pérez' },
        identificationObject: { type: 'CC', number: '1020304050' },
        kindOfPerson: 'PERSON_ENTITY',
        type: ['client'],
        email: 'ana@correo.co',
        address: { city: 'Bogotá' },
      });
      expect(k.limits.consume).toHaveBeenCalledWith(3, 'monthly_http_calls');
      expect(JSON.stringify(k.audit.recordNow.mock.calls)).not.toContain('a1b2c3d4e5f6');
    });

    it('a NIT is a legal entity without nameObject', async () => {
      const k = build([key('ALEGRA', ALEGRA, 'api.alegra.com')], [res(201, { id: 8 })]);
      await k.client.alegraCreateContact(3, 'ALEGRA', {
        name: 'Distribuidora SAS',
        identificationType: 'NIT',
        identification: '900123456',
        contactType: 'provider',
      });
      const b = body(k.sent[0]);
      expect(b.kindOfPerson).toBe('LEGAL_ENTITY');
      expect(b.nameObject).toBeUndefined();
      expect(b.type).toEqual(['provider']);
    });

    it('rejects a value that is not correo:token before sending anything', async () => {
      const k = build([key('ALEGRA', 'solo-token', 'api.alegra.com')]);
      await expect(
        k.client.alegraCreateContact(3, 'ALEGRA', {
          name: 'Ana',
          identificationType: 'CC',
          identification: '123456',
          contactType: 'client',
        }),
      ).rejects.toThrow(/correo@tienda.co:token/);
      expect(k.sent).toHaveLength(0);
      expect(k.limits.consume).not.toHaveBeenCalled();
    });

    it('a key of another domain is never sent to Alegra', async () => {
      const k = build([key('OTRA', ALEGRA, 'api.otro.com')]);
      await expect(k.client.alegraCheck(3, 'OTRA')).rejects.toThrow(/solo se puede enviar a api.otro.com/);
      expect(k.sent).toHaveLength(0);
    });

    it('creates an invoice looking the client up by document; returns id, number and total', async () => {
      const k = build(
        [key('ALEGRA', ALEGRA, 'api.alegra.com')],
        [res(200, [{ id: 15 }]), res(201, { id: 300, numberTemplate: { fullNumber: 'FV-12' }, total: 23800 })],
      );
      const out = await k.client.alegraCreateInvoice(3, undefined, {
        clientIdentification: '1020304050',
        items: [
          { id: 5, quantity: 2, price: 10000, taxId: 3 },
          { id: 6, quantity: 1, price: 500 },
        ],
        status: 'draft',
        date: '2026-12-14',
        dueDate: '2026-12-14',
        dueDays: 0,
      });
      expect(out).toEqual({ id: '300', number: 'FV-12', total: 23800 });
      expect(k.sent[0].url).toBe('https://api.alegra.com/api/v1/contacts?identification=1020304050&limit=1');
      expect(body(k.sent[1])).toEqual({
        date: '2026-12-14',
        dueDate: '2026-12-14',
        client: { id: 15 },
        items: [
          { id: 5, quantity: 2, price: 10000, tax: [{ id: 3 }] },
          { id: 6, quantity: 1, price: 500 },
        ],
        status: 'draft',
        paymentForm: 'CASH',
      });
    });

    it('an unknown client document is a permanent error; a 5xx creating the invoice is unconfirmed, 429 is retried', async () => {
      const k = build([key('ALEGRA', ALEGRA, 'api.alegra.com')], [res(200, [])]);
      const inv = {
        clientIdentification: '999',
        items: [{ id: 5, quantity: 1, price: 1 }],
        status: 'open' as const,
        date: '2026-12-14',
        dueDate: '2026-12-29',
        dueDays: 15,
      };
      const e = await k.client.alegraCreateInvoice(3, undefined, inv).catch((x) => x);
      expect(e).toBeInstanceOf(HttpCallError);
      expect(e.retryable).toBe(false);
      expect(e.message).toMatch(/No hay un tercero en Alegra con el documento 999/);
      const k2 = build([key('ALEGRA', ALEGRA, 'api.alegra.com')], [res(503, { message: 'down' }), res(429, {})]);
      const e2 = await k2.client.alegraCreateInvoice(3, undefined, { ...inv, clientIdentification: undefined, clientId: 4 }).catch((x) => x);
      expect(e2).toMatchObject({ retryable: false, unconfirmed: true });
      expect(e2.message).toContain('no se pudo confirmar; revisa antes de repetir');
      await expect(
        k2.client.alegraCreateInvoice(3, undefined, { ...inv, clientIdentification: undefined, clientId: 4 }),
      ).rejects.toMatchObject({ retryable: true });
    });

    it('a failed client lookup creates nothing, so it is retried', async () => {
      const k = build([key('ALEGRA', ALEGRA, 'api.alegra.com')], [res(503, {})]);
      await expect(
        k.client.alegraCreateInvoice(3, undefined, {
          clientIdentification: '999',
          items: [{ id: 5, quantity: 1, price: 1 }],
          status: 'open',
          date: '2026-12-14',
          dueDate: '2026-12-29',
          dueDays: 15,
        }),
      ).rejects.toMatchObject({ retryable: true, unconfirmed: false });
    });

    it('«Probar» reads the company and masks the token in errors', async () => {
      const ok = build([key('ALEGRA', ALEGRA, 'api.alegra.com')], [res(200, { name: 'Mi Tienda SAS' })]);
      await expect(ok.client.alegraCheck(3, undefined)).resolves.toContain('«Mi Tienda SAS»');
      expect(ok.sent[0].method).toBe('GET');
      const bad = build(
        [key('ALEGRA', ALEGRA, 'api.alegra.com')],
        [res(401, { message: `token ${ALEGRA} inválido` })],
      );
      const e = await bad.client.alegraCheck(3, undefined).catch((x) => x);
      expect(e.message).toMatch(/rechazó la credencial "ALEGRA" \(401\)/);
      expect(e.message).not.toContain('a1b2c3d4e5f6');
    });
  });

  describe('Envía', () => {
    it('quotes with the Bearer token at api.envia.com and returns the rates cheapest first', async () => {
      const k = build([key('ENVIA', 'tok-envia-123', 'envia.com')], [res(200, rates)]);
      const out = await k.client.enviaQuote(3, undefined, shipment());
      expect(k.sent[0].url).toBe('https://api.envia.com/ship/rate/');
      expect(k.sent[0].headers?.Authorization).toBe('Bearer tok-envia-123');
      const b = body(k.sent[0]);
      expect(b.shipment).toEqual({ carrier: 'coordinadora', type: 1 });
      expect(b.origin).toEqual(expect.objectContaining({ state: 'DC', country: 'CO', postalCode: '110111' }));
      expect(b.destination.email).toBe('ana@correo.co');
      expect(b.packages[0]).toEqual(expect.objectContaining({ weight: 1.5, declaredValue: 50000, content: 'Ropa' }));
      expect(out.map((r) => [r.service, r.price, r.days])).toEqual([
        ['ground', 12000, '2-3 días'],
        ['express', 18000, '1'],
      ]);
    });

    it('sandbox goes to api-test.envia.com; a 200 with meta error is a permanent failure', async () => {
      const k = build(
        [key('ENVIA', 'tok-envia-123', 'envia.com')],
        [res(200, { meta: 'error', error: { message: 'Código postal inválido' } })],
      );
      const e = await k.client.enviaQuote(3, undefined, shipment({ environment: 'sandbox' })).catch((x) => x);
      expect(k.sent[0].url).toBe('https://api-test.envia.com/ship/rate/');
      expect(e).toBeInstanceOf(HttpCallError);
      expect(e.retryable).toBe(false);
      expect(e.message).toContain('Código postal inválido');
    });

    it('rejects a value that is not an Envía token before sending anything', async () => {
      const k = build([key('ENVIA', 'mi token de envia', 'envia.com')]);
      await expect(k.client.enviaQuote(3, undefined, shipment())).rejects.toThrow(/token de la API de Envía/);
      expect(k.sent).toHaveLength(0);
      expect(k.limits.consume).not.toHaveBeenCalled();
    });

    it('validates the shipment before calling', async () => {
      const k = build([key('ENVIA', 'tok-envia-123', 'envia.com')]);
      await expect(
        k.client.enviaQuote(3, undefined, shipment({ origin: { ...address('T'), state: 'Bogotá D.C.' } })),
      ).rejects.toThrow(/código de Envía/);
      await expect(k.client.enviaQuote(3, undefined, shipment({ carrier: '../x' }))).rejects.toThrow(/transportadora/);
      expect(k.sent).toHaveLength(0);
    });

    it('creates the guide with the cheapest service when none is chosen', async () => {
      const k = build(
        [key('ENVIA', 'tok-envia-123', 'envia.com')],
        [
          res(200, rates),
          res(200, {
            meta: 'generate',
            data: [
              {
                carrier: 'coordinadora',
                service: 'ground',
                trackingNumber: '123456789',
                trackUrl: 'https://envia.com/rastreo?label=123456789',
                label: 'https://s3.envia.com/label.pdf',
                totalPrice: 12000,
              },
            ],
          }),
        ],
      );
      const out = await k.client.enviaCreateGuide(3, undefined, shipment());
      // Quote + label are two calls with one credential lookup.
      expect(k.secrets.apiKeyNamesForHost).toHaveBeenCalledTimes(1);
      expect(k.secrets.resolveCredential).toHaveBeenCalledTimes(1);
      expect(k.sent).toHaveLength(2);
      expect(k.sent[1].url).toBe('https://api.envia.com/ship/generate/');
      expect(body(k.sent[1]).shipment).toEqual({ carrier: 'coordinadora', type: 1, service: 'ground' });
      expect(out).toEqual({
        tracking_number: '123456789',
        tracking_url: 'https://envia.com/rastreo?label=123456789',
        label_url: 'https://s3.envia.com/label.pdf',
        price: 12000,
        carrier: 'coordinadora',
        service: 'ground',
      });
    });

    it('a label whose answer never came is not created again; a failed quote is retried', async () => {
      const stored = [key('ENVIA', 'tok-envia-123', 'envia.com')];
      const k = build(stored, [res(503, {}), res(200, rates), res(200, '{"meta":"gen')]);
      const unconfirmed = {
        retryable: false,
        unconfirmed: true,
        message: expect.stringContaining('no se pudo confirmar; revisa antes de repetir'),
      };
      await expect(k.client.enviaCreateGuide(3, undefined, shipment())).rejects.toMatchObject({ retryable: true });
      // The answer was cut: the label exists.
      await expect(k.client.enviaCreateGuide(3, undefined, shipment())).rejects.toMatchObject(unconfirmed);
      k.client.transport = jest.fn().mockRejectedValueOnce(new OutboundTimeoutError(10));
      await expect(k.client.enviaCreateGuide(3, undefined, shipment({ service: 'ground' }))).rejects.toMatchObject(
        unconfirmed,
      );
    });

    it('«Probar» lists the carriers at queries.envia.com', async () => {
      const k = build([key('ENVIA', 'tok-envia-123', 'envia.com')], [res(200, { data: [{}, {}, {}] })]);
      await expect(k.client.enviaCheck(3, undefined, 'production')).resolves.toContain('3 transportadora(s)');
      expect(k.sent[0].url).toBe('https://queries.envia.com/carrier?country_code=CO');
    });
  });

  describe('Mercado Pago', () => {
    it('creates a Checkout Pro link with the idempotency key and the external reference', async () => {
      const k = build(
        [key('MP', MP_TOKEN, 'api.mercadopago.com')],
        [res(201, { id: 'pref-1', init_point: 'https://www.mercadopago.com.co/checkout/v1/redirect?pref_id=pref-1' })],
      );
      const out = await k.client.mercadoPagoCreateLink(
        3,
        undefined,
        { title: 'Pedido 12', amount: 45000, reference: 'vendix-42', payerEmail: 'Ana <ana@correo.co>' },
        'wf-9',
      );
      expect(out).toEqual({ url: 'https://www.mercadopago.com.co/checkout/v1/redirect?pref_id=pref-1', id: 'pref-1' });
      expect(k.sent[0].url).toBe('https://api.mercadopago.com/checkout/preferences');
      expect(k.sent[0].headers).toEqual(
        expect.objectContaining({ Authorization: `Bearer ${MP_TOKEN}`, 'X-Idempotency-Key': 'wf-9' }),
      );
      expect(body(k.sent[0])).toEqual({
        items: [{ title: 'Pedido 12', quantity: 1, unit_price: 45000 }],
        external_reference: 'vendix-42',
        payer: { email: 'ana@correo.co' },
      });
    });

    it('a timeout is retried with the idempotency key and unconfirmed without it', async () => {
      const k = build([key('MP', 'APP_USR-1234567890-abcdef', 'api.mercadopago.com')]);
      const link = { title: 'Pedido', amount: 1000, reference: 'SOL-1' };
      k.client.transport = jest.fn().mockRejectedValue(new OutboundTimeoutError(10));
      await expect(k.client.mercadoPagoCreateLink(3, 'MP', link, 'wf-9')).rejects.toMatchObject({ retryable: true });
      await expect(k.client.mercadoPagoCreateLink(3, 'MP', link)).rejects.toMatchObject({
        retryable: false,
        unconfirmed: true,
      });
    });

    it('a TEST- token hands the sandbox link', async () => {
      const k = build(
        [key('MP', 'TEST-1234567890-abcdef', 'api.mercadopago.com')],
        [res(201, { id: 'p', init_point: 'https://prod', sandbox_init_point: 'https://sandbox' })],
      );
      const out = await k.client.mercadoPagoCreateLink(3, 'MP', { title: 'X', amount: 1, reference: 'r1' });
      expect(out.url).toBe('https://sandbox');
    });

    it('rejects a value that is not an access token before sending anything', async () => {
      const k = build([key('MP', 'not-a-token', 'api.mercadopago.com')]);
      await expect(k.client.mercadoPagoCheck(3, undefined)).rejects.toThrow(/access token de Mercado Pago/);
      expect(k.sent).toHaveLength(0);
    });

    it('status by reference: an approved payment wins; none yet is pending', async () => {
      const k = build(
        [key('MP', MP_TOKEN, 'api.mercadopago.com')],
        [
          res(200, {
            results: [
              { id: 2, status: 'rejected', transaction_amount: 45000 },
              { id: 1, status: 'approved', transaction_amount: 45000 },
            ],
          }),
          res(200, { results: [] }),
        ],
      );
      await expect(k.client.mercadoPagoPaymentStatus(3, undefined, { reference: 'vendix-42' })).resolves.toEqual({
        status: 'approved',
        paid: true,
        amount: 45000,
        transaction_id: '1',
      });
      expect(k.sent[0].url).toBe(
        'https://api.mercadopago.com/v1/payments/search?external_reference=vendix-42&sort=date_created&criteria=desc&limit=20',
      );
      await expect(k.client.mercadoPagoPaymentStatus(3, undefined, { reference: 'otra' })).resolves.toEqual({
        status: 'pending',
        paid: false,
        amount: null,
        transaction_id: null,
      });
    });

    it('status by payment id: only digits reach the URL', async () => {
      const k = build([key('MP', MP_TOKEN, 'api.mercadopago.com')], [res(200, { id: 99, status: 'in_process', transaction_amount: 10 })]);
      await expect(k.client.mercadoPagoPaymentStatus(3, undefined, { paymentId: '99' })).resolves.toEqual(
        expect.objectContaining({ status: 'in_process', paid: false }),
      );
      expect(k.sent[0].url).toBe('https://api.mercadopago.com/v1/payments/99');
      await expect(k.client.mercadoPagoPaymentStatus(3, undefined, { paymentId: '../users/me' })).rejects.toThrow(
        /solo números/,
      );
      await expect(k.client.mercadoPagoPaymentStatus(3, undefined, {})).rejects.toThrow(/solo uno de los dos/);
    });

    it('«Probar» reads the account of the token', async () => {
      const k = build([key('MP', MP_TOKEN, 'api.mercadopago.com')], [res(200, { nickname: 'TIENDA123' })]);
      await expect(k.client.mercadoPagoCheck(3, undefined)).resolves.toBe(
        'Mercado Pago aceptó la credencial "MP" de la cuenta TIENDA123 (ambiente de producción).',
      );
      expect(k.sent[0].url).toBe('https://api.mercadopago.com/users/me');
    });
  });
});
