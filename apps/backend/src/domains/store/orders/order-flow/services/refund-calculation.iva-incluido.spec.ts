import { Prisma } from '@prisma/client';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { buildOrder, buildOrderItem } from 'src/testing/money-fixtures';
import { RefundCalculationService } from './refund-calculation.service';
import { projectOrderInvoiceLines } from '../../../invoicing/utils/order-invoice-lines.util';
import { InvoiceCalculatorService } from '../../../invoicing/services/invoice-calculator.service';
import { deriveRefundNoteSelection } from '../../../invoicing/credit-notes/refund-note-source.util';

/**
 * Hotfix — devolución total de una orden POS con IVA 19 % INCLUIDO en el
 * precio (orden 31171 de prod). La orden guardó el impuesto redondeado por
 * unidad × cantidad, que queda por debajo de `trunc(base de la línea × 0,19)`:
 * el reembolso recalculaba 13.050,02 (cobrado 13.050,00) y 24.119,99 (cobrado
 * 24.119,94), la devolución total sumaba 54.700,01 > 54.699,94 y el paso
 * «Confirmar» mostraba «No se pudo calcular el resumen».
 */
const d = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
const tax = (rate: number, amount: number, is_inclusive: boolean, id = 1) => ({
  id,
  tax_rate_id: rate > 0 ? 1 : 2,
  tax_name: rate > 0 ? 'IVA 19%' : 'IVA 0%',
  tax_type: 'iva',
  tax_rate: d(rate),
  tax_amount: d(amount),
  is_inclusive,
  is_compound: false,
});

describe('RefundCalculationService — IVA incluido redondeado por unidad (orden 31171)', () => {
  const prisma = {
    orders: { findFirst: jest.fn() },
    accounts_receivable: { findMany: jest.fn() },
  };
  const service = new RefundCalculationService(prisma as unknown as StorePrismaService);
  const calculator = new InvoiceCalculatorService();

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.accounts_receivable.findMany.mockResolvedValue([]);
  });

  const paidOrder = (over: Record<string, unknown>) => {
    const grand = (over.grand_total as Prisma.Decimal) ?? d(0);
    return buildOrder({
      state: 'finished',
      payments: [{ id: 1, amount: grand }],
      refunds: [],
      ...over,
    });
  };

  /**
   * Factura que sale de la orden (mismo armado que `invoicing.service`: línea
   * en BASE, `is_inclusive=false`, descuento = proyectado) para probar que la
   * NC que nace del reembolso la reproduce sin descuadre.
   */
  const invoiceOf = (order: any) => {
    const projection = projectOrderInvoiceLines(order.order_items, order.discount_amount);
    expect(projection.error).toBeUndefined();
    const items = order.order_items.map((item: any, i: number) => {
      const line = projection.lines[i];
      return {
        id: 700 + i,
        invoice_id: 90,
        product_id: item.product_id,
        product_variant_id: null,
        description: item.product_name,
        quantity: d(item.quantity),
        unit_price: d(item.unit_price),
        discount_amount: line.discount,
        tax_amount: line.tax_total,
        total_amount: line.base.plus(line.tax_total),
        is_inclusive: false,
        price_unit_quantity: 1,
        unit_code: 'EA',
        account_code: '413595',
        stock_units_consumed: null,
        serial_numbers_snapshot: null,
        aiu_component: null,
        financial_source_line_id: null,
        financial_source_line: { source_order_item_id: item.id, kind: 'product' },
      };
    });
    const taxes = order.order_items.flatMap((item: any, i: number) =>
      (item.order_item_taxes ?? []).map((row: any, k: number) => ({
        invoice_item_id: 700 + i,
        tax_rate_id: row.tax_rate_id,
        tax_name: row.tax_name,
        tax_type: row.tax_type,
        tax_rate: d(row.tax_rate).times(100),
        taxable_amount: projection.lines[i].base,
        tax_amount: projection.lines[i].tax_amounts[k],
        is_inclusive: false,
      })),
    );
    const sum = (f: (x: any) => Prisma.Decimal) =>
      items.reduce((s: Prisma.Decimal, x: any) => s.plus(f(x)), d(0));
    return {
      id: 90,
      organization_id: 2,
      store_id: 3,
      accounting_entity_id: 4,
      invoice_items: items,
      invoice_taxes: taxes,
      subtotal_amount: sum((x) => x.total_amount.minus(x.tax_amount)),
      discount_amount: d(0),
      tax_amount: sum((x) => x.tax_amount),
      total_amount: sum((x) => x.total_amount),
    } as any;
  };

  /** Arma la NC desde el reembolso calculado; lanza si no cuadra. */
  const creditNoteOf = (order: any, calc: any) =>
    deriveRefundNoteSelection(
      calculator,
      invoiceOf(order),
      {
        id: 300,
        order_id: order.id,
        shipping_refund: 0,
        refund_items: calc.items.map((it: any, k: number) => ({
          id: 301 + k,
          order_item_id: it.order_item_id,
          quantity: d(it.quantity),
          discount_amount: d(it.discount_amount),
          tax_amount: d(it.tax_amount),
          refund_amount: d(it.refund_amount),
        })),
      },
      order.order_items.map((it: any) => ({
        id: it.id,
        product_id: it.product_id,
        product_variant_id: null,
        product_name: it.product_name,
        quantity: d(it.quantity),
      })),
    );

  /** Datos reales de la orden 31171 (POS, contado, sin descuento ni envío). */
  const order31171 = (line_discount: Prisma.Decimal | null = d(0)) =>
    paidOrder({
      id: 31171,
      channel: 'pos',
      subtotal_amount: d('48765.31'),
      tax_amount: d('5934.63'),
      discount_amount: d(0),
      shipping_cost: d(0),
      grand_total: d('54699.94'),
      order_items: [
        buildOrderItem({
          id: 81771,
          product_id: 1,
          product_name: 'Exento',
          quantity: 1,
          unit_price: d('4810.00'),
          total_price: d('4810.00'),
          discount_amount: line_discount,
          tax_rate: d(0),
          tax_amount_item: d(0),
          order_item_taxes: [tax(0, 0, false)],
        }),
        buildOrderItem({
          id: 81772,
          product_id: 2,
          product_name: 'Exento incluido',
          quantity: 3,
          unit_price: d('4240.00'),
          total_price: d('12720.00'),
          discount_amount: line_discount,
          tax_rate: d(0),
          tax_amount_item: d(0),
          order_item_taxes: [tax(0, 0, true)],
        }),
        buildOrderItem({
          id: 81773,
          product_id: 3,
          product_name: 'Tampico',
          quantity: 3,
          unit_price: d('3655.47'),
          total_price: d('10966.41'),
          discount_amount: line_discount,
          tax_rate: d(0.19),
          tax_amount_item: d('694.53'),
          order_item_taxes: [tax(0.19, 2083.59, true)],
        }),
        buildOrderItem({
          id: 81774,
          product_id: 4,
          product_name: 'Chorizo',
          quantity: 6,
          unit_price: d('3378.15'),
          total_price: d('20268.90'),
          discount_amount: line_discount,
          tax_rate: d(0.19),
          tax_amount_item: d('641.84'),
          order_item_taxes: [tax(0.19, 3851.04, true)],
        }),
      ],
    });

  const all = (o: any) =>
    o.order_items.map((it: any) => ({
      order_item_id: it.id,
      quantity: it.quantity,
      inventory_action: 'no_return' as const,
    }));
  const lineOf = (r: any, id: number) =>
    r.items.find((it: any) => it.order_item_id === id);
  const withPrior = (o: any, prior: any) => ({
    ...o,
    refunds: [
      {
        amount: d(prior.total_refund),
        state: 'completed',
        refund_items: prior.items.map((it: any) => ({
          order_item_id: it.order_item_id,
          quantity: it.quantity,
          refund_amount: d(it.refund_amount),
        })),
      },
    ],
  });

  // Contrato legado: la proyección de factura ya re-despeja la línea (P2-1,
  // base 10.966,39): la total cuadra desde antes y la parcial 1 + 2 queda un
  // centavo DEBAJO (13.049,99, comportamiento previo, nunca de más).
  describe.each([
    ['contrato nuevo (POS, descuento de línea 0)', d(0), 1305000],
    ['contrato legado (descuento de línea NULL)', null, 1304999],
  ])('%s', (_label, line_discount, tampico_cents) => {
    it('devolución total = 54.699,94 (lo cobrado), sin excepción', async () => {
      const o = order31171(line_discount);
      prisma.orders.findFirst.mockResolvedValue(o);
      const r = await service.calculate({
        order_id: 31171,
        items: all(o),
        include_shipping: false,
      });
      expect(r.total_refund).toBeCloseTo(54699.94, 2);
      expect(Math.round(r.total_refund * 100)).toBe(5469994);
      expect(r.is_full_refund).toBe(true);
      expect(lineOf(r, 81773).refund_amount).toBe(13050);
      expect(lineOf(r, 81774).refund_amount).toBe(24119.94);
      // Se baja el NETO, no el impuesto: el impuesto sigue siendo
      // trunc(neto × 0,19), el mismo que recalcula la nota crédito.
      expect(lineOf(r, 81773)).toMatchObject({ net_amount: 10966.39, tax_amount: 2083.61 });
      expect(lineOf(r, 81774)).toMatchObject({ net_amount: 20268.86, tax_amount: 3851.08 });
      // Exentas: intactas.
      expect(lineOf(r, 81771)).toMatchObject({ net_amount: 4810, tax_amount: 0, refund_amount: 4810 });
      expect(lineOf(r, 81772)).toMatchObject({ net_amount: 12720, tax_amount: 0, refund_amount: 12720 });
      // Cada línea: lo devuelto = neto + impuesto, y nunca más de lo cobrado.
      for (const it of r.items) {
        expect(Math.round((it.net_amount + it.tax_amount) * 100)).toBe(
          Math.round(it.refund_amount * 100),
        );
      }
    });

    it('la NC de la devolución total cuadra contra la factura de la orden', async () => {
      const o = order31171(line_discount);
      prisma.orders.findFirst.mockResolvedValue(o);
      const r = await service.calculate({
        order_id: 31171,
        items: all(o),
        include_shipping: false,
      });
      const nc = creditNoteOf(o, r);
      const covered = nc.bridge_rows.reduce(
        (s: Prisma.Decimal, row: any) => s.plus(row.covered_amount),
        d(0),
      );
      expect(covered).toEqual(d('54699.94'));
    });

    it('parcial: 1 Tampico y luego 2 Tampico suman exacto 13.050,00 y cada NC cuadra', async () => {
      const o = order31171(line_discount);
      prisma.orders.findFirst.mockResolvedValue(o);
      const first = await service.calculate({
        order_id: 31171,
        items: [{ order_item_id: 81773, quantity: 1, inventory_action: 'no_return' }],
        include_shipping: false,
      });
      expect(first.total_refund).toBeLessThanOrEqual(4350);
      expect(first.items[0].net_amount + first.items[0].tax_amount).toBeCloseTo(first.total_refund, 2);
      expect(() => creditNoteOf(o, first)).not.toThrow();

      prisma.orders.findFirst.mockResolvedValue(withPrior(o, first));
      const rest = await service.calculate({
        order_id: 31171,
        items: [{ order_item_id: 81773, quantity: 2, inventory_action: 'no_return' }],
        include_shipping: false,
      });
      expect(Math.round((first.total_refund + rest.total_refund) * 100)).toBe(tampico_cents);
      expect(rest.is_full_refund).toBe(false);
      expect(() => creditNoteOf(o, rest)).not.toThrow();
    });
  });

  it('cierre con remanente inalcanzable en orden facturada: la NC cuadra y nunca devuelve de más', async () => {
    // 7 × 840,65 con IVA 19 % incluido (cobrado 7.002,59). La parcial de 4 deja
    // un remanente de 3.001,11 que `n + trunc(n × 0,19)` no alcanza: el cierre
    // queda ≤ 1 ¢ debajo en vez de meter el centavo en el impuesto, porque la
    // NC recalcula trunc(neto × tarifa) y exige igualdad exacta.
    const o = paidOrder({
      id: 9002,
      channel: 'pos',
      subtotal_amount: d('5884.55'),
      tax_amount: d('1118.04'),
      discount_amount: d(0),
      shipping_cost: d(0),
      grand_total: d('7002.59'),
      order_items: [
        buildOrderItem({
          id: 5,
          product_id: 5,
          product_name: 'Incluido inalcanzable',
          quantity: 7,
          unit_price: d('840.65'),
          total_price: d('5884.55'),
          discount_amount: d(0),
          tax_rate: d(0.19),
          tax_amount_item: d('159.72'),
          order_item_taxes: [tax(0.19, 1118.04, true)],
        }),
      ],
    });
    prisma.orders.findFirst.mockResolvedValue(o);
    const first = await service.calculate({
      order_id: 9002,
      items: [{ order_item_id: 5, quantity: 4, inventory_action: 'no_return' }],
      include_shipping: false,
    });
    expect(() => creditNoteOf(o, first)).not.toThrow();

    prisma.orders.findFirst.mockResolvedValue(withPrior(o, first));
    const rest = await service.calculate({
      order_id: 9002,
      items: [{ order_item_id: 5, quantity: 3, inventory_action: 'no_return' }],
      include_shipping: false,
    });
    const line = rest.items[0];
    expect(Math.round(line.tax_amount * 100)).toBe(
      Math.floor(Math.round(line.net_amount * 100) * 0.19),
    );
    expect(() => creditNoteOf(o, rest)).not.toThrow();
    const total = Math.round((first.total_refund + rest.total_refund) * 100);
    expect(total).toBeLessThanOrEqual(700259);
    expect(total).toBeGreaterThanOrEqual(700258);
  });

  it('IVA NO incluido: la devolución sigue igual que antes (sin tope que la cambie)', async () => {
    // Base 100,05 × 2, IVA 19 % cobrado 38,02 (redondeado): Σ trunc da 38,01
    // y la devolución total devuelve 238,11, como antes del hotfix.
    const o = paidOrder({
      channel: 'pos',
      subtotal_amount: d('200.10'),
      tax_amount: d('38.02'),
      discount_amount: d(0),
      grand_total: d('238.12'),
      order_items: [
        buildOrderItem({
          id: 1,
          quantity: 2,
          unit_price: d('100.05'),
          total_price: d('200.10'),
          discount_amount: d(0),
          tax_rate: d(0.19),
          tax_amount_item: d('19.01'),
          order_item_taxes: [tax(0.19, 38.02, false)],
        }),
      ],
    });
    prisma.orders.findFirst.mockResolvedValue(o);
    const r = await service.calculate({
      order_id: 9001,
      items: [{ order_item_id: 1, quantity: 2, inventory_action: 'no_return' }],
      include_shipping: false,
    });
    expect(r.items[0]).toMatchObject({ net_amount: 200.1, tax_amount: 38.01 });
    expect(r.total_refund).toBe(238.11);
  });
});
