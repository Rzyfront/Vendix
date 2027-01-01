import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { InvoiceFlowService } from './invoice-flow.service';
import { FiscalTransmissionLedgerService } from '../services/fiscal-transmission-ledger.service';

/**
 * QUI-1549 — en una tienda, lo que se detiene antes de enviar se corrige y se
 * reenvía con el mismo número. El registro de envíos es el real, sobre una base
 * en memoria: es quien rechazaba el reintento corregido.
 */
type Row = Record<string, any>;

const amount = (value: string) => ({ toString: () => value });
const ADDRESS = {
  address_line1: 'Calle 1',
  city: 'Cali',
  municipality_code: '76001',
  country_code: 'CO',
  postal_code: '760001',
};

const setup = (over: Row = {}) => {
  const invoice: Row = {
    id: 100,
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 10,
    supplier_id: 50,
    invoice_number: 'DS100',
    invoice_type: 'support_document',
    status: 'validated',
    customer: null,
    supplier: {
      id: 50,
      name: 'Proveedor',
      tax_id: '52123456',
      document_type: 'NIT',
      verification_digit: '1',
      addresses: ADDRESS,
    },
    customer_name: 'Proveedor',
    customer_tax_id: '52123456',
    customer_document_type: 'NIT',
    customer_address: ADDRESS,
    subtotal_amount: amount('1000.00'),
    discount_amount: amount('0.00'),
    tax_amount: amount('0.00'),
    withholding_amount: amount('0.00'),
    total_amount: amount('1000.00'),
    currency: 'COP',
    issue_date: new Date('2026-03-10T10:00:00.000Z'),
    invoice_items: [
      {
        description: 'Servicio',
        quantity: amount('1'),
        unit_price: amount('1000.00'),
        discount_amount: amount('0.00'),
        tax_amount: amount('0.00'),
        total_amount: amount('1000.00'),
      },
    ],
    invoice_taxes: [],
    resolution: {
      id: 31,
      resolution_number: '18760000001',
      prefix: 'DS',
      range_from: 1,
      range_to: 5000,
      valid_from: new Date('2026-01-01T00:00:00Z'),
      valid_to: new Date('2099-12-31T00:00:00Z'),
      is_active: true,
    },
    related_invoice: null,
    ...over,
  };
  const transmissions: Row[] = [];
  const fiscal_transmissions = {
    findFirst: jest.fn(async () => transmissions[0] ?? null),
    create: jest.fn(async ({ data }: Row) => {
      transmissions.push({ id: 800, ...data });
      return transmissions[0];
    }),
    update: jest.fn(async ({ data }: Row) => Object.assign(transmissions[0], data)),
    updateMany: jest.fn(async ({ data }: Row) => {
      Object.assign(transmissions[0], data);
      return { count: 1 };
    }),
  };
  const unscoped = {
    fiscal_transmissions,
    dian_configurations: { findFirst: jest.fn().mockResolvedValue({ id: 900 }) },
  };
  const none = { findFirst: jest.fn().mockResolvedValue(null) };
  const prisma = {
    invoices: {
      findFirst: jest.fn(async () => ({ ...invoice })),
      updateMany: jest.fn(async ({ data }: Row) => {
        Object.assign(invoice, data);
        return { count: 1 };
      }),
    },
    store_settings: none,
    fiscal_close_sessions: none,
    fiscal_periods: none,
    withoutScope: () => unscoped,
  };
  /** Lo que hace el proveedor real: rango de la DIAN hasta 1000 y código postal. */
  const provider = {
    precheckSupportDocument: jest.fn(async (data: Row) => {
      if (!data.customer_address?.postal_code) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_VALIDATE_001,
          'Falta el código postal',
        );
      }
      if (data.control.range_to !== '1000') {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_RESOLUTION_009,
          'el número final guardado es 5000 y la DIAN tiene 1000',
        );
      }
    }),
    sendSupportDocument: jest.fn().mockResolvedValue({
      success: true,
      tracking_id: 't',
      cuds: 'cuds',
    }),
    checkStatus: jest.fn(),
  };
  const stub = {} as never;
  const service = new InvoiceFlowService(
    prisma as never,
    { resolve: jest.fn().mockResolvedValue(provider) } as never,
    { emit: jest.fn() } as never,
    { enqueue: jest.fn().mockResolvedValue(undefined) } as never,
    new FiscalTransmissionLedgerService(prisma as never),
    {
      isAreaEnabled: jest.fn().mockResolvedValue(true),
      isSubflowEnabled: jest.fn().mockResolvedValue(true),
    } as never,
    { resolvePracticed: jest.fn().mockResolvedValue({ lines: [], total: 0 }) } as never,
    stub,
    stub,
    { reveal: jest.fn().mockReturnValue(null) } as never,
    stub,
    stub,
  );
  jest
    .spyOn(service as never, 'applyDianAcceptance' as never)
    .mockImplementation((async () => ({ ...invoice, status: 'accepted' })) as never);
  const send = () =>
    RequestContextService.run(
      {
        organization_id: 1,
        store_id: 2,
        user_id: 9,
        is_super_admin: false,
        is_owner: true,
      },
      () => service.send(100),
    );
  return { invoice, transmissions, provider, send };
};

describe('InvoiceFlowService — documento soporte detenido antes de enviar (QUI-1549)', () => {
  it('falla por el rango, se corrige la resolución y se reenvía con el mismo número', async () => {
    const { invoice, transmissions, provider, send } = setup();
    await expect(send()).rejects.toMatchObject({
      errorCode: 'INVOICING_RESOLUTION_009',
    });
    expect(transmissions).toHaveLength(0);
    expect(provider.sendSupportDocument).not.toHaveBeenCalled();

    invoice.resolution = { ...invoice.resolution, range_to: 1000 };
    await expect(send()).resolves.toMatchObject({ status: 'accepted' });
    expect(provider.sendSupportDocument).toHaveBeenCalledWith(
      expect.objectContaining({ invoice_number: 'DS100' }),
    );
  });

  it('sin código postal: agregarlo a la ficha basta para enviarlo', async () => {
    const old = { ...ADDRESS, postal_code: null };
    const { invoice, provider, send } = setup({ customer_address: old });
    invoice.supplier = { ...invoice.supplier, addresses: old };
    invoice.resolution = { ...invoice.resolution, range_to: 1000 };
    await expect(send()).rejects.toMatchObject({
      errorCode: 'INVOICING_VALIDATE_001',
    });

    invoice.supplier = { ...invoice.supplier, addresses: ADDRESS };
    await expect(send()).resolves.toMatchObject({ status: 'accepted' });
    expect(provider.sendSupportDocument.mock.calls[0][0].customer_address).toEqual(
      ADDRESS,
    );
    expect(invoice.customer_address).toEqual(ADDRESS);
  });

  it('un intento que falló antes de llegar a la DIAN: lo corregido se envía con el mismo número', async () => {
    const old = { ...ADDRESS, postal_code: null };
    const { invoice, transmissions, provider, send } = setup({
      customer_address: old,
    });
    invoice.supplier = { ...invoice.supplier, addresses: old };
    provider.precheckSupportDocument.mockResolvedValueOnce(undefined);
    provider.sendSupportDocument.mockRejectedValueOnce(
      new Error('certificado ilegible'),
    );
    await expect(send()).rejects.toMatchObject({
      errorCode: 'INVOICING_PROVIDER_001',
    });
    expect(transmissions[0]).toMatchObject({ transmission_status: 'error' });
    await expect(send()).rejects.toMatchObject({
      errorCode: 'INVOICING_VALIDATE_001',
    });

    invoice.supplier = { ...invoice.supplier, addresses: ADDRESS };
    invoice.resolution = { ...invoice.resolution, range_to: 1000 };
    await expect(send()).resolves.toMatchObject({ status: 'accepted' });
    expect(provider.sendSupportDocument).toHaveBeenLastCalledWith(
      expect.objectContaining({
        invoice_number: 'DS100',
        customer_address: ADDRESS,
      }),
    );
    expect(transmissions).toHaveLength(1);
  });

  describe('un envío anterior se quedó sin respuesta', () => {
    const unanswered = async (dian_status_code: string, status: string) => {
      const env = setup();
      env.provider.precheckSupportDocument.mockResolvedValueOnce(undefined);
      env.provider.sendSupportDocument.mockResolvedValueOnce({
        success: false,
        cuds: 'cuds-1',
        message: 'sin respuesta',
        provider_data: { timed_out: true },
      });
      env.provider.checkStatus.mockResolvedValue({ status: 'pending' });
      await expect(env.send()).rejects.toMatchObject({
        errorCode: 'INVOICING_PROVIDER_001',
      });
      env.transmissions[0].sent_at = new Date(Date.now() - 60 * 60 * 1000);
      env.provider.checkStatus.mockResolvedValue({
        status,
        provider_data: { dian_status_code },
      });
      return env;
    };

    it('la DIAN no lo tiene: queda para corregir', async () => {
      const { invoice, send } = await unanswered('66', 'rejected');
      await expect(send()).rejects.toMatchObject({
        errorCode: 'INVOICING_RESOLUTION_009',
      });
      expect(invoice).toMatchObject({ status: 'rejected', dian_status: 'error' });
    });

    it('la DIAN lo había aceptado: no se vuelve a enviar', async () => {
      const { provider, send } = await unanswered('00', 'accepted');
      await expect(send()).resolves.toMatchObject({ status: 'accepted' });
      expect(provider.sendSupportDocument).toHaveBeenCalledTimes(1);
    });
  });
});
