import { Prisma } from '@prisma/client';
import { create } from 'xmlbuilder2';
import { InvoicingService } from './invoicing.service';
import { InvoiceCalculatorService } from './services/invoice-calculator.service';
import {
  UblCommonBuilder,
  UblDocumentLine,
} from './providers/dian-direct/xml/ubl-common.builder';
import { DianTotalsValidator } from './providers/dian-direct/xml/dian-totals.validator';
import { UBL_NAMESPACES } from './providers/dian-direct/xml/xml-namespaces';
import { ProviderInvoiceTax } from './providers/invoice-provider.interface';
import { ErrorCodes } from 'src/common/errors';
import {
  createPrismaMock,
  mockRequestContext,
  type PrismaMock,
} from '../../../testing/prisma-mock';
import { buildOrder, buildOrderItem } from '../../../testing/money-fixtures';

/**
 * QUI-1161 — línea en $0 en la factura electrónica.
 *
 * Kava 11: la atención de estación deja en la orden la línea del servicio
 * («Cava») en $0 y sin impuesto. La factura la llevaba al XML con
 * `LineExtensionAmount` 0 y sin precio de referencia, la DIAN la rechazaba
 * (FAW01) y la venta quedaba cobrada sin factura válida.
 *
 * Regla: la línea en $0 sin impuesto NO entra a la factura (sigue en la orden,
 * el ticket y el detalle). La cabecera no cambia porque aportaba cero. Una
 * orden sin nada que facturar no crea documento.
 *
 * Orden (importes a mano):
 * · Cava     1 × 0         sin impuesto           =       0
 * · Vino     2 × 50.000 + IVA 19 %                = 119.000
 * · Agua     1 × 5.000  exenta                    =   5.000
 * ⇒ subtotal 105.000, IVA 19.000, total 124.000
 */
describe('InvoicingService.createFromOrder — línea en $0 (QUI-1161)', () => {
  const money = (value: number | string) => new Prisma.Decimal(value);

  let prisma: PrismaMock;
  let service: InvoicingService;

  beforeEach(() => {
    mockRequestContext({ store_id: 105, organization_id: 1, user_id: 7 });
    prisma = createPrismaMock({
      orders: ['findFirst'],
      accounts_receivable: ['findFirst'],
      order_installments: ['findFirst'],
      invoices: ['findFirst', 'create', 'update'],
      invoice_items: ['findMany', 'deleteMany'],
      invoice_taxes: ['createMany', 'deleteMany'],
    });
    prisma.invoices.findFirst.mockResolvedValue(null);
    prisma.invoices.create.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => ({
        ...data,
        id: 7001,
        invoice_number: null,
      }),
    );
    prisma.invoice_taxes.createMany.mockImplementation(
      async ({ data }: { data: unknown[] }) => ({ count: data.length }),
    );
    service = new InvoicingService(
      prisma as any,
      {} as any,
      { emit: jest.fn() } as any,
      {
        resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 3 }),
      } as any,
      {} as any,
      {} as any,
      { assertAreaActive: jest.fn().mockResolvedValue(undefined) } as any,
      {} as any,
      new InvoiceCalculatorService(),
      {} as any,
      {} as any,
    );
    jest
      .spyOn((service as any).logger, 'warn')
      .mockImplementation(() => undefined);
    jest
      .spyOn((service as any).logger, 'log')
      .mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  // IVA incluido de origen, como lo guarda el POS (base en `unit_price`): es lo
  // que hace que las filas de impuesto se persistan ligadas a su línea.
  const row = (tax_amount: string) => ({
    tax_rate_id: 1,
    tax_name: 'IVA 19%',
    tax_rate: money('0.19'),
    tax_amount: money(tax_amount),
    tax_type: 'iva',
    is_inclusive: true,
  });

  /** Servicio de estación sin tarifa: $0, sin impuesto. */
  const cava = (overrides: Record<string, unknown> = {}) =>
    buildOrderItem({
      id: 1,
      product_id: 10,
      product_name: 'Cava',
      item_type: 'service',
      quantity: 1,
      unit_price: money('0'),
      total_price: money('0'),
      tax_rate: money('0'),
      tax_amount_item: money('0'),
      order_item_taxes: [],
      ...overrides,
    });
  const vino = () =>
    buildOrderItem({
      id: 2,
      product_id: 11,
      product_name: 'Vino',
      quantity: 2,
      unit_price: money('50000'),
      total_price: money('100000'),
      tax_rate: money('0.19'),
      tax_amount_item: money('9500'),
      order_item_taxes: [row('19000')],
    });
  const agua = () =>
    buildOrderItem({
      id: 3,
      product_id: 12,
      product_name: 'Agua',
      quantity: 1,
      unit_price: money('5000'),
      total_price: money('5000'),
      tax_rate: money('0'),
      tax_amount_item: money('0'),
      order_item_taxes: [],
    });
  const kavaOrder = (cavaLine = cava()) => ({
    subtotal_amount: money('105000'),
    tax_amount: money('19000'),
    discount_amount: money('0'),
    grand_total: money('124000'),
    order_items: [cavaLine, vino(), agua()],
  });

  const createDraft = async (order: Record<string, unknown>, billableLines: number) => {
    prisma.orders.findFirst.mockResolvedValue(buildOrder(order));
    prisma.invoice_items.findMany.mockResolvedValue(
      Array.from({ length: billableLines }, (_, index) => ({ id: 501 + index })),
    );
    await service.createFromOrder(9001);
    const data = prisma.invoices.create.mock.calls[0][0].data;
    const line_tax_rows = (prisma.invoice_taxes.createMany.mock.calls[0]?.[0]
      ?.data ?? []) as any[];
    return { data, line_tax_rows };
  };

  /** Lo que `send()` le pasa al builder UBL, desde la factura persistida. */
  const buildXml = (data: any, line_tax_rows: any[]) => {
    const asTax = (r: any): ProviderInvoiceTax =>
      ({
        tax_name: r.tax_name,
        tax_type: r.tax_type,
        tax_rate: Number(r.tax_rate).toFixed(2),
        taxable_amount: Number(r.taxable_amount).toFixed(2),
        tax_amount: Number(r.tax_amount).toFixed(2),
      }) as ProviderInvoiceTax;
    const header = line_tax_rows.map(asTax);
    const items = (data.invoice_items.create as any[]).map(
      (line, index) =>
        ({
          description: line.description,
          quantity: Number(line.quantity).toString(),
          unit_price: Number(line.unit_price).toFixed(2),
          discount_amount: Number(line.discount_amount).toFixed(2),
          tax_amount: Number(line.tax_amount).toFixed(2),
          total_amount: Number(line.total_amount).toFixed(2),
          taxes: line_tax_rows
            .filter((r) => r.invoice_item_id === 501 + index)
            .map(asTax),
        }) as UblDocumentLine,
    );
    const doc = create({ version: '1.0', encoding: 'UTF-8' }).ele(
      UBL_NAMESPACES.INVOICE,
      'Invoice',
      {
        'xmlns:cac': UBL_NAMESPACES.CAC,
        'xmlns:cbc': UBL_NAMESPACES.CBC,
        'xmlns:ext': UBL_NAMESPACES.EXT,
      },
    );
    const discount_amount = Number(data.discount_amount).toFixed(2);
    UblCommonBuilder.buildDocumentAllowanceCharge(
      doc,
      { discount_amount, items },
      'COP',
    );
    UblCommonBuilder.buildTaxTotals(doc, header, 'COP');
    UblCommonBuilder.buildLegalMonetaryTotal(
      doc,
      {
        tax_amount: Number(data.tax_amount).toFixed(2),
        items,
        taxes: header,
        discount_amount,
      },
      'COP',
    );
    UblCommonBuilder.buildInvoiceLines(doc, items, header, 'COP');
    return doc.end({ prettyPrint: false });
  };

  const lineExtensions = (xml: string) =>
    [
      ...xml.matchAll(
        /<cac:InvoiceLine>[\s\S]*?<cbc:LineExtensionAmount currencyID="COP">([^<]*)<\/cbc:LineExtensionAmount>/g,
      ),
    ].map((match) => match[1]);

  const monetaryTotal = (xml: string, element: string) =>
    xml
      .match(/<cac:LegalMonetaryTotal>([\s\S]*?)<\/cac:LegalMonetaryTotal>/)![1]
      .match(new RegExp(`<cbc:${element} currencyID="COP">([^<]*)<`))![1];

  it('cava $0 + bebidas: la factura lleva solo las bebidas y la cabecera no cambia', async () => {
    const { data, line_tax_rows } = await createDraft(kavaOrder(), 2);
    const lines = data.invoice_items.create as any[];

    expect(lines.map((line) => line.description)).toEqual(['Vino', 'Agua']);
    expect(data.subtotal_amount.toString()).toBe('105000');
    expect(data.tax_amount.toString()).toBe('19000');
    expect(data.total_amount.toString()).toBe('124000');
    // Las filas de impuesto quedan ligadas a la línea correcta (índice sin la cava).
    expect(line_tax_rows.map((r) => r.invoice_item_id)).toEqual([501]);
    expect(line_tax_rows[0].taxable_amount.toString()).toBe('100000');
  });

  it('XML: ninguna InvoiceLine en cero, totales coherentes y validador DIAN limpio', async () => {
    const { data, line_tax_rows } = await createDraft(kavaOrder(), 2);
    const xml = buildXml(data, line_tax_rows);

    expect(lineExtensions(xml)).toEqual(['100000.00', '5000.00']);
    expect(monetaryTotal(xml, 'LineExtensionAmount')).toBe('105000.00');
    expect(monetaryTotal(xml, 'TaxInclusiveAmount')).toBe('124000.00');
    expect(monetaryTotal(xml, 'PayableAmount')).toBe('124000.00');
    const result = DianTotalsValidator.validate(xml);
    expect(result.violations.map((v) => `${v.rule}: ${v.message}`)).toEqual([]);
  });

  it('la línea en $0 con fila de IVA en cero tampoco viaja ni deja fila de impuesto', async () => {
    const { data, line_tax_rows } = await createDraft(
      kavaOrder(cava({ tax_rate: money('0.19'), order_item_taxes: [row('0')] })),
      2,
    );

    expect((data.invoice_items.create as any[]).map((l) => l.description)).toEqual([
      'Vino',
      'Agua',
    ]);
    expect(line_tax_rows).toHaveLength(1);
    expect(line_tax_rows[0].tax_amount.toString()).toBe('19000');
  });

  it('línea con descuento del 100 % (neto cero): no viaja y la factura sigue cuadrando', async () => {
    const regalo = buildOrderItem({
      id: 4,
      product_id: 13,
      product_name: 'Copa de cortesía',
      quantity: 1,
      unit_price: money('20000'),
      total_price: money('20000'),
      discount_amount: money('20000'),
      tax_rate: money('0'),
      tax_amount_item: money('0'),
      order_item_taxes: [],
    });
    const { data, line_tax_rows } = await createDraft(
      {
        ...kavaOrder(),
        order_items: [regalo, vino(), { ...agua(), discount_amount: money('0') }],
      },
      2,
    );

    expect((data.invoice_items.create as any[]).map((l) => l.description)).toEqual([
      'Vino',
      'Agua',
    ]);
    expect(data.discount_amount.toString()).toBe('0');
    expect(data.total_amount.toString()).toBe('124000');
    const result = DianTotalsValidator.validate(buildXml(data, line_tax_rows));
    expect(result.violations).toEqual([]);
  });

  it('orden 100 % en $0: no crea la factura (no hay número que gastar) y lo dice', async () => {
    prisma.orders.findFirst.mockResolvedValue(
      buildOrder({
        subtotal_amount: money('0'),
        tax_amount: money('0'),
        grand_total: money('0'),
        order_items: [cava()],
      }),
    );

    const attempt = service.createFromOrder(9001);
    await expect(attempt).rejects.toMatchObject({
      response: expect.objectContaining({
        error_code: ErrorCodes.INVOICING_CREATE_004.code,
      }),
    });
    await expect(attempt).rejects.toThrow(/no tiene valor a facturar/);
    expect(prisma.invoices.create).not.toHaveBeenCalled();
  });

  it('QUI-1160: orden «Sin costo» (sin valor ni descuento): la guarda la rechaza antes de proyectar líneas', async () => {
    prisma.orders.findFirst.mockResolvedValue(
      buildOrder({
        subtotal_amount: money('0'),
        tax_amount: money('0'),
        discount_amount: money('0'),
        shipping_cost: money('0'),
        grand_total: money('0'),
        order_items: [cava()],
      }),
    );

    await expect(service.createFromOrder(9001)).rejects.toMatchObject({
      response: expect.objectContaining({
        error_code: ErrorCodes.INVOICING_CREATE_004.code,
        details: expect.objectContaining({ reason: 'valueless_order' }),
      }),
    });
    expect(prisma.invoices.create).not.toHaveBeenCalled();
  });

  it('orden sin líneas con valor pero con envío cobrado: factura solo el envío', async () => {
    const { data } = await createDraft(
      {
        subtotal_amount: money('0'),
        tax_amount: money('0'),
        shipping_cost: money('8000'),
        grand_total: money('8000'),
        order_items: [cava()],
      },
      1,
    );

    expect((data.invoice_items.create as any[]).map((l) => l.description)).toEqual([
      'Envio',
    ]);
    expect(data.total_amount.toString()).toBe('8000');
  });

  it('orden sin líneas en $0: la factura es la de siempre', async () => {
    const { data } = await createDraft(
      { ...kavaOrder(), order_items: [vino(), agua()] },
      2,
    );

    expect((data.invoice_items.create as any[]).map((l) => l.description)).toEqual([
      'Vino',
      'Agua',
    ]);
    expect(data.total_amount.toString()).toBe('124000');
  });

  // El POS pregunta esto antes de decir «Emitiendo…»: debe contestar igual que
  // `createFromOrder` decide, leyendo sólo las líneas no canceladas.
  describe('orderHasBillableLines', () => {
    const ask = async (order: Record<string, unknown>) => {
      prisma.orders.findFirst.mockResolvedValue(buildOrder(order));
      return service.orderHasBillableLines(9001);
    };

    it('orden 100 % en $0 ⇒ false, y lee sólo las líneas no canceladas', async () => {
      await expect(
        ask({ discount_amount: money('0'), shipping_cost: money('0'), order_items: [cava()] }),
      ).resolves.toBe(false);
      expect(prisma.orders.findFirst.mock.calls[0][0]).toMatchObject({
        where: { id: 9001 },
        select: { order_items: { where: { cancelled_at: null } } },
      });
    });

    it('cava $0 + bebidas ⇒ true', async () => {
      await expect(ask(kavaOrder())).resolves.toBe(true);
    });

    it('sólo $0 pero con envío cobrado ⇒ true', async () => {
      await expect(
        ask({ discount_amount: money('0'), shipping_cost: money('8000'), order_items: [cava()] }),
      ).resolves.toBe(true);
    });
  });
});
