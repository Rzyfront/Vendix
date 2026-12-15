import { Prisma } from '@prisma/client';
import { InvoicingService } from './invoicing.service';
import { InvoiceCalculatorService } from './services/invoice-calculator.service';
import { InvoiceFlowService } from './invoice-flow/invoice-flow.service';
import { CustomerFiscalIdentityValidator } from './validators/customer-fiscal-identity.validator';
import { buildFiscalInvoicePdfData } from '../print-formats/services/fiscal-invoice-pdf-render.service';
import { mapFiscalDocumentToPrintData } from '../print-formats/providers/fiscal-document-print.mapper';
import { RequestContextService } from '../../../common/context/request-context.service';
import { buildOrder, buildOrderItem } from '../../../testing/money-fixtures';

/**
 * Revisión pre-release #1900 · P0-1.
 *
 * Como comprador sin cuenta en la tienda en línea, quiero pedir la factura a
 * nombre de mi empresa y recibirla con ese NIT, aunque mi correo ya sea el de
 * un cliente de la tienda.
 *
 * Pasos: Ana ya es cliente (CC 1020304050); compra sin sesión con su correo y
 * en «Agregar datos de facturación» escribe NIT 900123456 y «ACME SAS». La
 * factura se valida, se envía a la DIAN, se imprime y se entrega a ACME SAS.
 *
 * The invoice row is the REAL output of `createFromOrder` /
 * `refreshDraftAcquirer`, and the live customer is loaded by `customer_id`, as
 * Prisma does: the defect lives between the draft and the emission.
 */
const CTX = { user_id: 7, organization_id: 1, store_id: 105, is_super_admin: false, is_owner: true };
const ORDER_ID = 9002;
const money = (value: number | string) => new Prisma.Decimal(value);

const ANA = {
  id: 5,
  first_name: 'Ana',
  last_name: 'Pérez',
  legal_name: null as string | null,
  email: 'ana@correo.co',
  phone: '3000000000',
  document_type: 'CC' as string | null,
  document_number: '1020304050' as string | null,
  verification_digit: null,
  tax_regime: null,
  person_type: 'NATURAL',
  fiscal_responsibilities: ['R-99-PN'],
  ciiu_code: null,
  is_withholding_agent: false,
  addresses: [{ address_line1: 'Casa de Ana 1', city: 'Cali', municipality_code: '76001', country_code: 'CO' }],
};
const ACME_REQUEST = {
  status: 'completed',
  document_type: 'NIT',
  document_number: '900123456',
  legal_name: 'ACME SAS',
  first_name: 'Ana',
  last_name: null,
  email: 'compras@acme.co',
  phone: '3001234567',
};
const RESOLUTION = {
  id: 7001,
  resolution_number: '18760000001',
  prefix: 'FV',
  range_from: 1,
  range_to: 999999999,
  valid_from: new Date('2020-01-01T00:00:00Z'),
  valid_to: new Date('2035-01-01T00:00:00Z'),
  is_active: true,
};

function build(customer: typeof ANA, order_extra: Record<string, unknown> = {}) {
  let row: any = null;
  const order = {
    ...buildOrder({
      order_items: [
        buildOrderItem({
          quantity: 1,
          unit_price: money('1000'),
          total_price: money('1000'),
          tax_rate: money('0'),
          tax_amount_item: money('0'),
          order_item_taxes: [],
        }),
      ],
      users: customer,
      customer_id: customer.id,
      is_guest_checkout: true,
      invoice_data_requests: [ACME_REQUEST],
      ...order_extra,
    }),
    payment_form: '1',
    // Paid: the emission gate has nothing pending.
    grand_total: 0,
  };
  const loaded = () => row && { ...row, customer: row.customer_id === customer.id ? customer : null };
  const prisma: any = {
    orders: { findFirst: jest.fn(async () => order) },
    invoices: {
      findFirst: jest.fn(async ({ where }: any) => (where?.id ? loaded() : null)),
      create: jest.fn(async ({ data }: any) => {
        const { invoice_items, invoice_taxes: _taxes, ...rest } = data;
        row = {
          ...rest,
          id: 7001,
          invoice_items: invoice_items.create.map((i: any, n: number) => ({ id: 500 + n, ...i, unit_code: 'EA' })),
          invoice_taxes: [],
          resolution: RESOLUTION,
          withholding_amount: money(0),
          supplier: null,
          supplier_id: null,
          related_invoice: null,
          financial_account_id: null,
          created_at: new Date(),
        };
        return loaded();
      }),
      update: jest.fn(async ({ data }: any) => {
        row = { ...row, ...data };
        return loaded();
      }),
      updateMany: jest.fn(async ({ data }: any) => {
        // As Prisma: `undefined` does not touch the column, `DbNull` clears it.
        for (const [key, value] of Object.entries(data)) {
          if (value !== undefined) row = { ...row, [key]: value === Prisma.DbNull ? null : value };
        }
        return { count: 1 };
      }),
    },
    invoice_items: { findMany: jest.fn().mockResolvedValue([{ id: 500 }]) },
    invoice_taxes: { createMany: jest.fn() },
    accounts_receivable: { findFirst: jest.fn().mockResolvedValue(null) },
    order_installments: { findFirst: jest.fn().mockResolvedValue(null) },
    fiscal_close_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
    fiscal_periods: { findFirst: jest.fn().mockResolvedValue(null) },
    store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    products: { findMany: jest.fn().mockResolvedValue([]) },
    withoutScope: () => ({ dian_configurations: { findFirst: jest.fn().mockResolvedValue({ id: 900 }) } }),
  };
  const invoicing = new InvoicingService(
    prisma,
    {} as any,
    { emit: jest.fn() } as any,
    { resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 3 }) } as any,
    {} as any,
    {} as any,
    { assertAreaActive: jest.fn().mockResolvedValue(undefined) } as any,
    {} as any,
    new InvoiceCalculatorService(),
    {} as any,
    {} as any,
  );
  const provider = {
    sendInvoice: jest.fn().mockResolvedValue({
      success: true,
      tracking_id: 't-1',
      cufe: 'a'.repeat(96),
      qr_code: 'qr',
      xml_document: '<xml/>',
      provider_data: {},
    }),
  };
  const none = { lines: [], uvt_value_used: 0, counterparty_type: null };
  const emitter = { emit: jest.fn() };
  const withholdingFlow = {
    resolveSufferedByOperation: jest.fn().mockResolvedValue(none),
    resolveSelf: jest.fn().mockResolvedValue(none),
    persistWithholdingLines: jest.fn(),
  };
  const flow = new InvoiceFlowService(
    prisma,
    { resolve: jest.fn().mockResolvedValue(provider) } as any,
    emitter as any,
    { enqueue: jest.fn() } as any,
    {
      ensureInvoiceTransmission: jest.fn().mockResolvedValue({ id: 800 }),
      markSubmitted: jest.fn(),
      claimSubmission: jest.fn(),
      markAccepted: jest.fn(),
      markRejected: jest.fn(),
      markError: jest.fn(),
      findAcceptedInvoiceTransmission: jest.fn(),
    } as any,
    {
      isAreaEnabled: jest.fn().mockResolvedValue(true),
      isSubflowEnabled: jest.fn().mockResolvedValue(true),
    } as any,
    withholdingFlow as any,
    // The real identity gate.
    new CustomerFiscalIdentityValidator(),
    {
      validate: jest.fn().mockReturnValue({
        emittable: true, blockers: [], warnings: [], document_type: 'factura_venta', computed: {},
      }),
      zeroValueLineFindings: jest.fn().mockReturnValue([]),
    } as any,
    { reveal: jest.fn().mockReturnValue(null) } as any,
    {
      generateNextNumber: jest.fn().mockResolvedValue({ invoice_number: 'FV-1', resolution_id: 7001 }),
    } as any,
    {
      assertNoteBeforeNumbering: jest.fn(),
      reserveValidation: jest.fn(async () => ({ ...loaded(), status: 'validated' })),
      ensureForSend: jest.fn(),
      transition: jest.fn(async (_id: number, data: any) => {
        row = { ...row, ...data };
        return loaded();
      }),
    } as any,
  );
  const run = <T>(fn: () => Promise<T>) => RequestContextService.run(CTX as any, fn);
  const emit = async () => {
    await run(() => flow.validate(7001));
    row = { ...row, status: 'validated', invoice_number: 'FV-1', resolution: RESOLUTION };
    await run(() => flow.send(7001));
    return provider.sendInvoice.mock.calls[0][0];
  };
  return {
    invoicing, emit, run, emitter, withholdingFlow,
    invoice: loaded,
    setRow: (data: any) => { row = { ...row, ...data }; },
  };
}

const ACME_ON_THE_WIRE = {
  customer_name: 'ACME SAS',
  customer_tax_id: '900123456',
  customer_document_type: 'NIT',
  customer_person_type: 'JURIDICA',
  customer_email: 'compras@acme.co',
  customer_phone: '3001234567',
};

describe('Factura del invitado que pide NIT: se emite con lo que escribió (release 1900, P0-1)', () => {
  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  const expectNothingOfAna = (value: unknown) => {
    const text = JSON.stringify(value);
    for (const leak of ['1020304050', 'ana@correo.co', '3000000000', 'Casa de Ana']) {
      expect(text).not.toContain(leak);
    }
  };

  it('ficha vinculada con OTRO documento: validar y enviar usan el NIT y la razón social del comprador', async () => {
    const t = build(ANA);
    await t.run(() => t.invoicing.createFromOrder(ORDER_ID));
    const payload = await t.emit();
    expect(payload).toMatchObject(ACME_ON_THE_WIRE);
    expectNothingOfAna(payload);
  });

  it('ficha vinculada SIN documento: no mezcla su nombre con el NIT del comprador', async () => {
    const t = build({ ...ANA, document_type: null, document_number: null });
    await t.run(() => t.invoicing.createFromOrder(ORDER_ID));
    const payload = await t.emit();
    expect(payload).toMatchObject(ACME_ON_THE_WIRE);
    expectNothingOfAna(payload);
  });

  it('borrador ya vinculado a la ficha: al refrescarlo se desvincula y se emite al comprador', async () => {
    const t = build(ANA);
    await t.run(() => t.invoicing.createFromOrder(ORDER_ID));
    // A draft born before the fix: right snapshot, wrong live customer.
    t.setRow({ customer_id: ANA.id });
    await expect(t.run(() => t.invoicing.refreshDraftAcquirer(7001, ORDER_ID))).resolves.toBe(true);
    expect(t.invoice().customer_id).toBeNull();
    const payload = await t.emit();
    expect(payload).toMatchObject(ACME_ON_THE_WIRE);
    expectNothingOfAna(payload);
    await expect(t.run(() => t.invoicing.refreshDraftAcquirer(7001, ORDER_ID))).resolves.toBe(false);
  });

  it('borrador de la ficha que pasa a los datos del invitado: no conserva sus responsabilidades ni su tipo de persona', async () => {
    // Natural person typed by the guest: nothing in the request declares either field.
    const t = build(ANA, {
      invoice_data_requests: [
        { ...ACME_REQUEST, document_type: 'CC', document_number: '79555444', legal_name: null, first_name: 'Luis', last_name: 'Rojas', email: 'luis@correo.co' },
      ],
    });
    await t.run(() => t.invoicing.createFromOrder(ORDER_ID));
    // The draft was born from Ana's record.
    t.setRow({
      customer_id: ANA.id, customer_name: 'Ana Pérez', customer_tax_id: '1020304050',
      customer_fiscal_responsibilities: ['O-13'], customer_person_type: 'JURIDICA',
    });
    await expect(t.run(() => t.invoicing.refreshDraftAcquirer(7001, ORDER_ID))).resolves.toBe(true);
    expect(t.invoice()).toMatchObject({
      customer_id: null, customer_name: 'Luis Rojas', customer_tax_id: '79555444',
      customer_fiscal_responsibilities: null, customer_person_type: null,
    });
    const payload = await t.emit();
    expect(payload.customer_tax_id).toBe('79555444');
    expect(JSON.stringify(payload)).not.toContain('O-13');
    expect(payload.customer_person_type).not.toBe('JURIDICA');
  });

  it('PDF e impresión: titular, documento, correo y dirección del comprador', async () => {
    const t = build(ANA);
    await t.run(() => t.invoicing.createFromOrder(ORDER_ID));
    const invoice = t.invoice();
    const pdf = buildFiscalInvoicePdfData(invoice, { legal_name: 'Tienda SAS', nit_display: '1-1' } as any, {});
    expect(pdf).toMatchObject({
      customer_name: 'ACME SAS', customer_tax_id: '900123456', customer_document_type: 'NIT', customer_email: 'compras@acme.co',
    });
    const print = mapFiscalDocumentToPrintData({
      ...invoice,
      dian_status: 'not_applicable',
      organization: { name: 'Tienda', legal_name: 'Tienda SAS', tax_id: '900000001', fiscal_scope: 'ORGANIZATION' },
    });
    expect(print.customer).toMatchObject({ name: 'ACME SAS', tax_id: '900123456', email: 'compras@acme.co' });
    expectNothingOfAna(print.customer);
  });

  it('contabilidad y retenciones: el evento aceptado no lleva como tercero al otro cliente', async () => {
    const t = build(ANA);
    await t.run(() => t.invoicing.createFromOrder(ORDER_ID));
    await t.emit();
    const accepted = t.emitter.emit.mock.calls.find(([name]: any[]) => name === 'invoice.accepted')?.[1];
    expect(accepted).toBeDefined();
    expect(accepted.customer).toBeUndefined();
    expect(t.withholdingFlow.resolveSufferedByOperation).toHaveBeenCalledWith(
      expect.objectContaining({ customer_id: null }),
    );
  });

  it('el documento escrito ES el de la ficha: la factura conserva el vínculo con el cliente', async () => {
    const t = build(ANA, {
      invoice_data_requests: [{ ...ACME_REQUEST, document_type: 'CC', document_number: '1020304050', legal_name: null, last_name: 'Pérez' }],
    });
    await t.run(() => t.invoicing.createFromOrder(ORDER_ID));
    expect(t.invoice().customer_id).toBe(ANA.id);
    expect(await t.emit()).toMatchObject({ customer_tax_id: '1020304050', customer_name: 'Ana Pérez' });
  });
});
