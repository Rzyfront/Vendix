import { Prisma } from '@prisma/client';
import { InvoicingService } from './invoicing.service';
import { InvoiceCalculatorService } from './services/invoice-calculator.service';
import { InvoiceFlowService } from './invoice-flow/invoice-flow.service';
import { CustomerFiscalIdentityValidator } from './validators/customer-fiscal-identity.validator';
import { buildFiscalInvoicePdfData } from '../print-formats/services/fiscal-invoice-pdf-render.service';
import { mapFiscalDocumentToPrintData } from '../print-formats/providers/fiscal-document-print.mapper';
import { RequestContextService } from '../../../common/context/request-context.service';
import { DianDirectProvider } from './providers/dian-direct/dian-direct.provider';
import { UblCommonBuilder } from './providers/dian-direct/xml/ubl-common.builder';
import { UBL_NAMESPACES } from './providers/dian-direct/xml/xml-namespaces';
import { create } from 'xmlbuilder2';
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
    // QUI-1396: the invoice is born with the order row locked.
    $transaction: (fn: (tx: unknown) => unknown) => fn(prisma),
    $queryRaw: jest.fn().mockResolvedValue([]),
    withoutScope: () => ({
      dian_configurations: { findFirst: jest.fn().mockResolvedValue({ id: 900 }) },
      // QUI-1261: an order's invoice is validated with the order row locked.
      $transaction: (fn: (tx: unknown) => unknown) =>
        fn({
          $queryRaw: jest.fn().mockResolvedValue([]),
          order_items: { findMany: jest.fn().mockResolvedValue([]) },
          invoices: prisma.invoices,
        }),
    }),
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

/**
 * Selector «Persona natural / Persona jurídica» del checkout. Como comprador
 * sin cuenta, quiero que la factura salga a mi nombre aunque use NIT, o a la
 * empresa si elijo persona jurídica. Se sigue el dato hasta el XML de la DIAN.
 */
describe('Factura del invitado según el tipo de persona, hasta el XML de la DIAN', () => {
  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  /** Invoice data given at checkout: completed and never converted by the link. */
  const atCheckout = (over: Record<string, unknown> = {}) => ({
    ...ACME_REQUEST,
    new_invoice_id: null,
    first_name: 'Luis',
    last_name: 'Rojas',
    email: 'luis@correo.co',
    ...over,
  });
  const NATURAL_CC = atCheckout({ document_type: 'CC', document_number: '79555444', legal_name: null });
  const NATURAL_NIT = atCheckout({ document_number: '79555444', legal_name: null });
  const COMPANY = atCheckout({ last_name: null });
  const NO_DATA = atCheckout({ status: 'pending', document_type: null, document_number: null, legal_name: null });

  const customerXml = async (payload: any) => {
    const stub = {} as any;
    const provider = new DianDirectProvider(
      { withoutScope: () => ({ users: { findMany: async () => [] } }) } as any,
      stub, stub, stub, stub, stub, stub, stub,
    );
    const party = await (provider as any).buildCustomerData(payload, 'adquiriente');
    const root = create({ version: '1.0' })
      .ele(UBL_NAMESPACES.INVOICE, 'Invoice', {
        'xmlns:cac': UBL_NAMESPACES.CAC,
        'xmlns:cbc': UBL_NAMESPACES.CBC,
      });
    UblCommonBuilder.buildCustomerParty(root, party);
    return root.end();
  };

  const emitFor = async (request: any, customer: any = ANA) => {
    const t = build(customer, { invoice_data_requests: [request] });
    await t.run(() => t.invoicing.createFromOrder(ORDER_ID));
    const payload = await t.emit();
    return { payload, xml: await customerXml(payload), invoice: t.invoice() };
  };

  it.each([
    ['natural con CC', NATURAL_CC, { name: 'Luis Rojas', number: '79555444', type: 'CC', code: '13', person: 'NATURAL', account: '2' }],
    ['natural con NIT', NATURAL_NIT, { name: 'Luis Rojas', number: '79555444', type: 'NIT', code: '31', person: 'NATURAL', account: '2' }],
    ['jurídica con NIT', COMPANY, { name: 'ACME SAS', number: '900123456', type: 'NIT', code: '31', person: 'JURIDICA', account: '1' }],
    ['sin datos', NO_DATA, { name: 'Consumidor Final', number: '222222222222', type: 'CC', code: '13', person: 'NATURAL', account: '2' }],
  ])('%s: sale con lo que escribió, nunca con la ficha vinculada por correo', async (_label, request, want) => {
    const { payload, xml } = await emitFor(request);
    expect(payload).toMatchObject({
      customer_name: want.name,
      customer_tax_id: want.number,
      customer_document_type: want.type,
      customer_person_type: want.person,
    });
    expect(xml).toContain(`AdditionalAccountID>${want.account}<`);
    expect(xml).toContain(`schemeName="${want.code}"`);
    expect(xml).toContain(want.name);
    expect(xml.includes('PartyLegalEntity')).toBe(want.person === 'JURIDICA');
    // A Consumidor Final keeps its customer link, so the internal payload still
    // loads that address; the provider never writes it to the XML.
    const sent = want.name === 'Consumidor Final' ? { ...payload, customer_address: null } : payload;
    for (const leak of ['1020304050', 'ana@correo.co', '3000000000', 'Casa de Ana']) {
      expect(JSON.stringify(sent) + xml).not.toContain(leak);
    }
    // The personal name is only the order contact of a company.
    if (want.person === 'JURIDICA') expect(xml).not.toContain('Luis');
  });

  it('natural con NIT y cliente recién creado con ese NIT: conserva el vínculo y sale como persona natural', async () => {
    const { payload, xml, invoice } = await emitFor(NATURAL_NIT, {
      ...ANA, first_name: 'Luis', last_name: 'Rojas', document_type: 'NIT', document_number: '79555444', person_type: null,
    });
    expect(invoice.customer_id).toBe(ANA.id);
    expect(payload).toMatchObject({ customer_name: 'Luis Rojas', customer_person_type: 'NATURAL' });
    expect(xml).toContain('AdditionalAccountID>2<');
  });

  it.each([
    ['natural con NIT y ficha de empresa con ese número', NATURAL_NIT, { document_type: 'NIT', document_number: '79555444', legal_name: 'Otra SAS', person_type: 'JURIDICA' }, 'Luis Rojas', 'NATURAL'],
    ['natural con NIT y ficha con cédula del mismo número', NATURAL_NIT, { document_type: 'CC', document_number: '79555444' }, 'Luis Rojas', 'NATURAL'],
    ['jurídica y ficha sin razón social con ese NIT', COMPANY, { document_type: 'NIT', document_number: '900123456' }, 'ACME SAS', 'JURIDICA'],
  ])('%s: manda lo que eligió en el checkout', async (_label, request, ficha, name, person) => {
    const { payload, invoice } = await emitFor(request, { ...ANA, ...ficha });
    expect(invoice.customer_id).toBeNull();
    expect(payload).toMatchObject({
      customer_name: name, customer_document_type: 'NIT', customer_person_type: person,
    });
  });

  it('enlace «Datos de factura» (convertido, sin tipo explícito): un NIT se sigue deduciendo como hoy', async () => {
    const { payload } = await emitFor({ ...NATURAL_NIT, new_invoice_id: 88 });
    expect(payload.customer_person_type).toBe('JURIDICA');
  });
});
