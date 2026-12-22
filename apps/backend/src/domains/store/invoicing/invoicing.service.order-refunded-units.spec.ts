import { Prisma } from '@prisma/client';
import { create } from 'xmlbuilder2';
import {
  createPrismaMock,
  mockRequestContext,
  type PrismaMock,
} from '../../../testing/prisma-mock';
import { buildOrder, buildOrderItem, buildPayment } from '../../../testing/money-fixtures';
import { RefundCalculationService } from '../orders/order-flow/services/refund-calculation.service';
import { computeOrderUnpaidBalance } from './invoice-flow/invoice-flow.service';
import { InvoicingService } from './invoicing.service';
import { UblCommonBuilder, UblDocumentLine } from './providers/dian-direct/xml/ubl-common.builder';
import { DianTotalsValidator } from './providers/dian-direct/xml/dian-totals.validator';
import { UBL_NAMESPACES } from './providers/dian-direct/xml/xml-namespaces';
import { ProviderInvoiceTax } from './providers/invoice-provider.interface';
import { InvoiceCalculatorService } from './services/invoice-calculator.service';
import { deriveRefundNoteSelection } from './credit-notes/refund-note-source.util';
import { assertDraftLinesStillSold } from './utils/order-refunded-lines.util';
import { keepUnrefundedOrderUnits } from './utils/order-kept-lines.util';
import { FiscalDocumentValidator } from './validators/fiscal-document.validator';

/**
 * QUI-1261 (P1-1) — como cajero, después de reembolsar una parte de un pedido
 * ya entregado, quiero facturar desde la orden y que la factura traiga solo lo
 * que el cliente conserva, por la plata que no le devolvimos.
 *
 * Los reembolsos los calcula `RefundCalculationService` (el de verdad) sobre la
 * misma orden: la factura tiene que sumar `grand_total − devuelto`, al centavo.
 */
describe('InvoicingService.createFromOrder — orden entregada y reembolsada en parte', () => {
  const money = (value: number | string) => new Prisma.Decimal(value);
  let prisma: PrismaMock;
  let service: InvoicingService;

  beforeEach(() => {
    mockRequestContext({ store_id: 105, organization_id: 1, user_id: 7 });
    prisma = createPrismaMock({
      orders: ['findFirst'],
      accounts_receivable: ['findFirst', 'findMany'],
      order_installments: ['findFirst'],
      invoices: ['findFirst', 'create', 'update'],
      invoice_items: ['findMany', 'deleteMany'],
      invoice_taxes: ['createMany', 'deleteMany'],
    });
    prisma.accounts_receivable.findMany.mockResolvedValue([]);
    prisma.invoices.findFirst.mockResolvedValue(null);
    prisma.invoices.create.mockImplementation(async ({ data }: any) => {
      prisma.invoice_items.findMany.mockResolvedValue(
        data.invoice_items.create.map((_: unknown, index: number) => ({ id: 501 + index })),
      );
      return { ...data, id: 7001, invoice_number: null };
    });
    prisma.invoice_taxes.createMany.mockImplementation(async ({ data }: any) => ({
      count: data.length,
    }));
    service = new InvoicingService(
      prisma as any,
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
    for (const level of ['warn', 'log']) {
      jest.spyOn((service as any).logger, level).mockImplementation(() => undefined);
    }
  });
  afterEach(() => jest.restoreAllMocks());

  const taxRow = (id: number, name: string, rate: string, amount: string, type: string, inclusive = false) => ({
    tax_rate_id: id,
    tax_name: name,
    tax_rate: money(rate),
    tax_amount: money(amount),
    tax_type: type,
    is_inclusive: inclusive,
  });
  const line = (id: number, name: string, quantity: number, unit: string, rows: any[], extra = {}) =>
    buildOrderItem({
      id,
      product_id: 10 + id,
      product_variant_id: null,
      product_name: name,
      quantity,
      unit_price: money(unit),
      total_price: money(unit).times(quantity),
      tax_rate: money(0),
      tax_amount_item: money(0),
      order_item_taxes: rows,
      refund_items: [],
      ...extra,
    });

  /** Camisa ×3 con IVA 19 %, Licor ×2 con INC 8 % incluido, Libro exento. */
  const items = () => [
    line(1, 'Camisa', 3, '50000', [taxRow(1, 'IVA 19%', '0.19', '28500', 'iva')]),
    line(2, 'Licor', 2, '33333.33', [taxRow(68, 'INC', '0.08', '5333.32', 'inc', true)]),
    line(3, 'Libro', 1, '20000', []),
  ];
  const shipping = {
    shipping_cost: money(5000),
    shipping_tax_rate_id: 1,
    shipping_tax_name: 'IVA 19%',
    shipping_tax_type: 'iva',
    shipping_tax_rate: money('0.19'),
    shipping_tax_amount: money('798.31'),
  };
  const orderOf = (over: Record<string, any> = {}): any => {
    const order_items = over.order_items ?? items();
    const lines = order_items.filter((i: any) => i.cancelled_at == null);
    const subtotal = lines.reduce((a: any, i: any) => a.plus(i.total_price), money(0));
    const tax = lines
      .flatMap((i: any) => i.order_item_taxes)
      .reduce((a: any, r: any) => a.plus(r.tax_amount), money(0));
    const base = { discount_amount: money(0), shipping_cost: money(0), ...over };
    const grand_total = subtotal.plus(tax).minus(base.discount_amount).plus(base.shipping_cost);
    return buildOrder({
      state: 'finished',
      subtotal_amount: subtotal,
      tax_amount: tax,
      grand_total,
      refunds: [],
      payments: [cash(grand_total)],
      ...base,
      order_items,
    });
  };
  const cash = (amount: any, state = 'succeeded') =>
    buildPayment({
      amount,
      state,
      refunds: [],
      store_payment_method: {
        display_name: 'Efectivo',
        system_payment_method: { name: 'cash', display_name: 'Efectivo', dian_code: '10' },
      },
    });

  /** Reembolsa con el cálculo real y deja la orden como la deja el flujo. */
  const refund = async (
    order: any,
    units: Array<[id: number, quantity: number]>,
    opts: { shipping?: boolean; state?: string; serials?: string } = {},
  ) => {
    const calc = await new RefundCalculationService({
      orders: { findFirst: jest.fn().mockResolvedValue(order) },
      accounts_receivable: { findMany: jest.fn().mockResolvedValue([]) },
    } as any).calculate({
      order_id: order.id,
      items: units.map(([order_item_id, quantity]) => ({
        order_item_id,
        quantity,
        inventory_action: 'no_return' as const,
      })),
      include_shipping: opts.shipping ?? false,
    });
    const refund_items = calc.items.map((item) => ({
      order_item_id: item.order_item_id,
      quantity: item.quantity,
      refund_amount: money(item.refund_amount),
      tax_amount: money(item.tax_amount),
      discount_amount: money(item.discount_amount),
      serial_numbers_snapshot: opts.serials ?? null,
    }));
    order.refunds.push({
      id: order.refunds.length + 1,
      state: opts.state ?? 'completed',
      amount: money(calc.total_refund),
      shipping_refund: money(calc.shipping_refund),
      refund_items,
    });
    for (const row of refund_items) {
      order.order_items.find((i: any) => i.id === row.order_item_id).refund_items.push(row);
    }
    order.payments[0].state = calc.is_full_refund ? 'refunded' : 'partially_refunded';
    if (calc.is_full_refund) order.state = 'refunded';
    return calc;
  };
  const returned = (order: any) =>
    order.refunds.reduce((a: any, r: any) => a.plus(r.amount), money(0));

  const invoice = async (order: any) => {
    prisma.orders.findFirst.mockResolvedValue(order);
    prisma.invoices.create.mockClear();
    prisma.invoice_taxes.createMany.mockClear();
    await service.createFromOrder(order.id);
    const data = prisma.invoices.create.mock.calls[0][0].data;
    const taxes = (prisma.invoice_taxes.createMany.mock.calls[0]?.[0]?.data ??
      data.invoice_taxes?.create ??
      []) as any[];
    return { data, taxes, lines: data.invoice_items.create as any[] };
  };

  /** Aritmética de la DIAN sobre el XML + prevalidador de Vendix por tributo. */
  const expectFiscallyClean = ({ data, taxes, lines }: Awaited<ReturnType<typeof invoice>>) => {
    const asTax = (r: any) =>
      ({
        tax_name: r.tax_name,
        tax_type: r.tax_type,
        tax_rate: Number(r.tax_rate).toFixed(2),
        taxable_amount: Number(r.taxable_amount).toFixed(2),
        tax_amount: Number(r.tax_amount).toFixed(2),
      }) as ProviderInvoiceTax;
    const header = taxes.map(asTax);
    const ubl = lines.map(
      (l, index) =>
        ({
          description: l.description,
          quantity: String(Number(l.quantity)),
          unit_price: Number(l.unit_price).toFixed(2),
          discount_amount: Number(l.discount_amount).toFixed(2),
          tax_amount: Number(l.tax_amount).toFixed(2),
          total_amount: Number(l.total_amount).toFixed(2),
          taxes: taxes.filter((r) => r.invoice_item_id === 501 + index).map(asTax),
        }) as UblDocumentLine,
    );
    const doc = create({ version: '1.0', encoding: 'UTF-8' }).ele(UBL_NAMESPACES.INVOICE, 'Invoice', {
      'xmlns:cac': UBL_NAMESPACES.CAC,
      'xmlns:cbc': UBL_NAMESPACES.CBC,
      'xmlns:ext': UBL_NAMESPACES.EXT,
    });
    const discount_amount = Number(data.discount_amount).toFixed(2);
    UblCommonBuilder.buildDocumentAllowanceCharge(doc, { discount_amount, items: ubl }, 'COP');
    UblCommonBuilder.buildTaxTotals(doc, header, 'COP');
    UblCommonBuilder.buildLegalMonetaryTotal(
      doc,
      { tax_amount: Number(data.tax_amount).toFixed(2), items: ubl, taxes: header, discount_amount },
      'COP',
    );
    UblCommonBuilder.buildInvoiceLines(doc, ubl, header, 'COP');
    const xml = doc.end({ prettyPrint: false });
    expect(DianTotalsValidator.validate(xml).violations).toEqual([]);
    expect(xml).toContain(
      `<cbc:PayableAmount currencyID="COP">${Number(data.total_amount).toFixed(2)}</cbc:PayableAmount>`,
    );
    expect((new FiscalDocumentValidator() as any).checkTaxSubtotals(taxes)).toEqual([]);
  };

  const expectBillsWhatIsKept = async (order: any) => {
    const result = await invoice(order);
    expect(Number(result.data.total_amount).toFixed(2)).toBe(
      order.grand_total.minus(returned(order)).toFixed(2),
    );
    expectFiscallyClean(result);
    await expect(
      assertDraftLinesStillSold(
        { order_items: { findMany: async () => order.order_items } },
        { id: 1, order_id: order.id, invoice_items: result.lines },
      ),
    ).resolves.toBeUndefined();
    return result;
  };

  it('sin reembolsos: es la misma orden, y la factura es la de siempre', async () => {
    const order = orderOf({ ...shipping, discount_amount: money(10000) });
    expect(keepUnrefundedOrderUnits(order)).toBe(order);
    const { data, lines } = await invoice(order);
    expect(Number(data.total_amount)).toBe(Number(order.grand_total));
    expect(lines.map((l) => Number(l.quantity))).toEqual([3, 2, 1, 1]);
  });

  it('1 de 3 unidades devueltas: factura 2, por la plata que no se devolvió', async () => {
    const order = orderOf();
    await refund(order, [[1, 1]]);
    const { lines } = await expectBillsWhatIsKept(order);
    expect(lines.map((l) => [l.description, Number(l.quantity)])).toEqual([
      ['Camisa', 2],
      ['Licor', 2],
      ['Libro', 1],
    ]);
    expect(Number(lines[0].total_amount)).toBe(119000);
  });

  it('un producto devuelto completo no aparece', async () => {
    const order = orderOf();
    await refund(order, [[2, 2]]);
    const { lines } = await expectBillsWhatIsKept(order);
    expect(lines.map((l) => l.description)).toEqual(['Camisa', 'Libro']);
  });

  it('descuento de la orden: cada línea conserva su parte, no se reparte otra vez', async () => {
    const order = orderOf({ discount_amount: money(10000) });
    const before = await invoice(order);
    await refund(order, [[1, 2]]);
    const after = await expectBillsWhatIsKept(order);
    const book = (r: typeof before) => Number(r.lines.find((l) => l.description === 'Libro').total_amount);
    expect(book(after)).toBe(book(before));
    expect(Number(after.data.discount_amount)).toBeGreaterThan(0);
  });

  it('descuento por línea del POS: descuenta solo el de las unidades que quedan', async () => {
    const order = orderOf({
      discount_amount: money(15000),
      order_items: [
        line(1, 'Camisa', 3, '50000', [taxRow(1, 'IVA 19%', '0.19', '25650', 'iva')], {
          discount_amount: money(15000),
        }),
        line(3, 'Libro', 1, '20000', []),
      ],
    });
    await refund(order, [[1, 1]]);
    const { lines } = await expectBillsWhatIsKept(order);
    expect(Number(lines[0].discount_amount)).toBe(10000);
  });

  it('dos impuestos en la misma línea y dos reembolsos seguidos', async () => {
    const order = orderOf({
      order_items: [
        line(1, 'Cerveza', 7, '3571.43', [
          taxRow(1, 'IVA 19%', '0.19', '4750', 'iva'),
          taxRow(68, 'INC', '0.08', '2000', 'inc'),
        ]),
      ],
    });
    await refund(order, [[1, 2]]);
    await refund(order, [[1, 3]]);
    const { lines } = await expectBillsWhatIsKept(order);
    expect(Number(lines[0].quantity)).toBe(2);
  });

  it('envío devuelto en proporción: queda el resto, con su impuesto', async () => {
    const order = orderOf(shipping);
    const calc = await refund(order, [[1, 3]], { shipping: true });
    expect(calc.shipping_refund).toBeGreaterThan(0);
    const { data, lines } = await expectBillsWhatIsKept(order);
    expect(Number(lines.at(-1).total_amount)).toBeCloseTo(5000 - calc.shipping_refund, 2);
    expect(Number(lines.at(-1).tax_amount)).toBeCloseTo(798.31 - calc.shipping_tax_refund, 2);
    expect(Number(data.shipping_amount)).toBeLessThan(4201.69);
  });

  it('QUI-1311: la orden que se volvió a usar factura el envío que cobró otra vez', async () => {
    const order = orderOf(shipping);
    await refund(order, [[1, 3], [2, 2], [3, 1]], { shipping: true });
    const [previous] = order.refunds;
    expect(Number(previous.shipping_refund)).toBe(5000);
    // «Modificar»: cobro anterior cancelado, líneas viejas cerradas y una nueva.
    const reopened = orderOf({
      ...shipping,
      order_items: [line(9, 'Gorra', 1, '80000', [])],
      refunds: [previous],
    });
    prisma.orders.findFirst.mockImplementation(async (args: any) => {
      const { OR } = (args.include ?? args.select).refunds.where;
      const live = OR.some((o: any) => o.payments?.state?.not === 'cancelled');
      return { ...reopened, refunds: live ? [] : reopened.refunds };
    });
    await service.createFromOrder(reopened.id);
    const data = prisma.invoices.create.mock.calls[0][0].data;
    expect(Number(data.total_amount)).toBe(85000);
    expect(Number(data.invoice_items.create.at(-1).tax_amount)).toBeCloseTo(798.31, 2);
  });

  it('un reembolso fallido no resta', async () => {
    // La consulta ya excluye los reembolsos fallidos: la orden llega sin ellos.
    prisma.orders.findFirst.mockResolvedValue(orderOf());
    await service.createFromOrder(9001);
    const { include } = prisma.orders.findFirst.mock.calls[0][0];
    expect(include.order_items.include.refund_items.where.refunds.state).toEqual({
      notIn: ['failed', 'cancelled'],
    });
    expect(include.refunds.where.state).toEqual({ notIn: ['failed', 'cancelled'] });
  });

  it.each([true, false])('todo devuelto (envío incluido: %s)', async (with_shipping) => {
    const order = orderOf(shipping);
    await refund(order, [[1, 3], [2, 2], [3, 1]], { shipping: with_shipping });
    prisma.orders.findFirst.mockResolvedValue(order);
    expect(await service.orderHasBillableLines(order.id)).toBe(!with_shipping);
    if (with_shipping) {
      await expect(service.createFromOrder(order.id)).rejects.toMatchObject({
        errorCode: 'INVOICING_CREATE_004',
        message: expect.stringContaining('ya fue reembolsado'),
      });
      expect(prisma.invoices.create).not.toHaveBeenCalled();
    } else {
      const { lines } = await expectBillsWhatIsKept(order);
      expect(lines.map((l) => l.description)).toEqual(['Envio']);
    }
  });

  it('presentación, peso y seriales siguen a las unidades que quedan', () => {
    const kept = keepUnrefundedOrderUnits(
      orderOf({
        order_items: [
          line(1, 'Caja x12', 24, '12000', [], {
            price_unit_quantity: 12,
            total_price: money(24000),
            stock_units_consumed: 24,
            serial_numbers_snapshot: 'A1, A2, A3',
            refund_items: [
              { quantity: 12, refund_amount: money(12000), serial_numbers_snapshot: 'A2' },
            ],
          }),
        ],
      }),
    ).order_items![0] as any;
    expect(Number(kept.total_price)).toBe(12000);
    expect(kept).toMatchObject({
      quantity: 12,
      stock_units_consumed: 12,
      serial_numbers_snapshot: 'A1, A3',
    });
    expect(Number(kept.discount_amount)).toBe(0);
  });

  it('una venta de contado reembolsada en parte sigue siendo de contado y en efectivo', async () => {
    const order = orderOf();
    await refund(order, [[1, 1]]);
    const { data } = await invoice(order);
    expect(prisma.orders.findFirst.mock.calls.at(-1)![0].include.payments.where).toEqual({
      state: { in: ['succeeded', 'partially_refunded', 'refunded'] },
    });
    expect(data).toMatchObject({ payment_form: '1', payment_means_code: '10' });
  });

  describe('puerta de orden pagada', () => {
    const balance = (payments: any[]) =>
      computeOrderUnpaidBalance({ grand_total: 100, payments }).remaining.toNumber();

    it('un pago reembolsado por unidades cuenta como cobrado', () => {
      expect(balance([{ state: 'partially_refunded', amount: 100, refunds: [] }])).toBe(0);
    });
    it('lo devuelto sin decir qué unidades sigue siendo saldo', () => {
      expect(balance([{ state: 'partially_refunded', amount: 100, refunds: [{ amount: 30 }] }])).toBe(30);
    });
    it('un llamador que no cargó los reembolsos no abre la puerta', () => {
      expect(balance([{ state: 'partially_refunded', amount: 100 }])).toBe(100);
    });
  });

  /** Órdenes con precios, cantidades, tarifas y descuentos variados (semilla fija). */
  const randomOrders = (count: number, seed = 1261) => {
    const rand = (max: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % max;
    };
    return Array.from({ length: count }, () => {
      const order_items = [1, 2, 3].map((id) => {
        const quantity = 2 + rand(8);
        const unit = money(100 + rand(9000000)).dividedBy(100);
        const rate = ['0.19', '0.05', '0.08', '0'][rand(4)];
        const tax = unit.times(rate).toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN).times(quantity);
        const rows =
          rate === '0'
            ? []
            : [taxRow(id, rate, rate, tax.toFixed(2), rate === '0.08' ? 'inc' : 'iva', rand(2) === 0)];
        return line(id, `P${id}`, quantity, unit.toFixed(2), rows);
      });
      const gross = order_items.reduce((a, l: any) => a + Number(l.total_price), 0);
      const discount_amount = rand(2)
        ? money((gross * rand(40)) / 100).toDecimalPlaces(2)
        : money(0);
      const target: any = order_items[rand(3)];
      return {
        order: orderOf({ order_items, discount_amount }),
        target: target.id as number,
        units: 1 + rand(target.quantity - 1),
        quantity: target.quantity as number,
      };
    });
  };

  it('barrido: con cualquier precio, cantidad y descuento, orden − devuelto = factura', async () => {
    const failures: string[] = [];
    for (const [i, { order, target, units }] of randomOrders(300).entries()) {
      await refund(order, [[target, units]]);
      await expectBillsWhatIsKept(order).catch((error) =>
        failures.push(`#${i}: ${String(error.message).slice(0, 400)}`),
      );
    }
    expect(failures).toEqual([]);
  });

  it('barrido: lo que se devuelve DESPUÉS de esa factura se puede acreditar con nota crédito', async () => {
    const failures: string[] = [];
    for (const [i, { order, target, units, quantity }] of randomOrders(150, 77).entries()) {
      await refund(order, [[target, units]]);
      const { data, lines, taxes } = await invoice(order);
      const calc = await refund(order, [[target, quantity - units]]);
      const later = order.refunds.at(-1);
      try {
        const source = {
          id: 9,
          ...data,
          invoice_items: lines.map((l, index) => ({
            ...l,
            // `Decimal(12,2)`: la base redondea al guardar.
            ...Object.fromEntries(
              ['discount_amount', 'tax_amount', 'total_amount'].map((key) => [
                key,
                money(l[key]).toDecimalPlaces(2),
              ]),
            ),
            id: 501 + index,
            invoice_id: 9,
            unit_code: 'NIU',
          })),
          invoice_taxes: taxes.map((t, index) => ({ ...t, id: index + 1, invoice_id: 9 })),
        };
        const { bridge_rows } = deriveRefundNoteSelection(
          new InvoiceCalculatorService(),
          source as any,
          { ...later, order_id: order.id, refund_items: later.refund_items.map((r: any) => ({ ...r, id: 1 })) },
          order.order_items.map((l: any) => ({ ...l, product_name: l.product_name })),
        );
        expect(Number(bridge_rows[0].covered_amount)).toBe(calc.total_refund);
        const billed = source.invoice_items.find((l: any) => l.description === `P${target}`) as any;
        expect(Number(billed.total_amount)).toBe(calc.total_refund);
      } catch (error: any) {
        failures.push(`#${i}: ${error.message} ${JSON.stringify(error.response?.details ?? error.details ?? '')}`.slice(0, 300));
      }
    }
    expect(failures).toEqual([]);
  });
});
