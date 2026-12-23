import { Prisma } from '@prisma/client';
import { RefundCalculationService } from '../order-flow/services/refund-calculation.service';
import {
  linesInCreditSale,
  pendingRefundConcepts,
  splitRefundByPending,
  totalsAfterRefund,
  type RefundConcepts,
} from './cancellation-refund-split.util';

/**
 * QUI-1311 — como dueño, quiero que lo que devuelvo al cancelar salga de lo que
 * de verdad falta por devolver (productos, impuesto, envío, propina), para que
 * los libros no reversen dos veces lo mismo.
 */
const D = (n: number) => new Prisma.Decimal(n);
const nums = (c: RefundConcepts) => [c.goods, c.tax, c.shipping, c.tip].map(Number);
const line = (id: number, total: number, tax = 0, over: Record<string, unknown> = {}) => ({
  id,
  cancelled_at: new Date(),
  total_price: D(total),
  quantity: 1,
  order_item_taxes: [{ tax_amount: D(tax) }],
  ...over,
});
const item = (order_item_id: number, net: number, tax = 0, quantity = 1) => ({
  order_item_id,
  quantity,
  refund_amount: D(net).plus(tax),
  tax_amount: D(tax),
});
/** Reembolso por productos; lo que `amount` pase del desglose es propina. */
const byItems = (items: ReturnType<typeof item>[], extra: { shipping?: number; tip?: number } = {}) => {
  const tax = items.reduce((sum, i) => sum + Number(i.tax_amount), 0);
  const total = items.reduce((sum, i) => sum + Number(i.refund_amount), 0);
  return {
    amount: D(total + (extra.shipping ?? 0) + (extra.tip ?? 0)).toDecimalPlaces(2),
    subtotal_refund: D(total - tax).toDecimalPlaces(2),
    tax_refund: D(tax),
    shipping_refund: D(extra.shipping ?? 0),
    refund_items: items,
  };
};
const tipOnly = (amount: number) => ({
  amount: D(amount), subtotal_refund: D(0), tax_refund: D(0), shipping_refund: D(0), refund_items: [],
});
const ORDER = { discount_amount: D(0), shipping_cost: D(20), tip_amount: D(10) };

describe('pendingRefundConcepts', () => {
  it.each<[string, any, any[], any[], number[]]>([
    ['sin devoluciones: toda la venta', ORDER, [line(1, 100, 19)], [], [100, 19, 20, 10]],
    ['productos y propina devueltos: queda el envío', ORDER, [line(1, 100, 19)], [byItems([item(1, 100, 19)], { tip: 10 })], [0, 0, 20, 0]],
    ['solo la propina', ORDER, [line(1, 100, 19)], [tipOnly(10)], [100, 19, 20, 0]],
    ['propina en dos partes', ORDER, [line(1, 100, 19)], [tipOnly(4), byItems([item(1, 100, 19)], { tip: 3 })], [0, 0, 20, 3]],
    ['productos y envío devueltos: queda la propina', ORDER, [line(1, 100)], [byItems([item(1, 100)], { shipping: 20 })], [0, 0, 0, 10]],
    [
      'varias devoluciones y una línea cancelada sin devolver', ORDER,
      [line(1, 100, 19, { quantity: 2 }), line(2, 50, 9.5), line(3, 30, 5.7)],
      [byItems([item(1, 50, 9.5)], { shipping: 5 }), byItems([item(1, 50, 9.5)]), byItems([item(2, 50, 9.5)], { shipping: 5 })],
      [30, 5.7, 10, 10],
    ],
    [
      'cantidad devuelta en parte', ORDER,
      [line(1, 100, 19, { quantity: 4 })], [byItems([item(1, 25, 4.75)])], [75, 14.25, 20, 10],
    ],
    [
      'impuesto incluido que se devolvió con un centavo menos: la línea completa no deja residuo', ORDER,
      [line(1, 84.03, 15.97)], [byItems([item(1, 84.03, 15.96)])], [0, 0, 20, 10],
    ],
    [
      'descuento por línea: solo el de la que falta', { ...ORDER, discount_amount: D(10) },
      [line(1, 100, 17.1, { discount_amount: D(10), cancelled_at: null }), line(2, 50, 9.5, { discount_amount: D(0) })],
      [byItems([item(1, 90, 17.1)])], [50, 9.5, 20, 10],
    ],
    [
      'descuento de la orden: el reembolso antes de entregar ya se llevó su parte', { ...ORDER, discount_amount: D(10) },
      [line(1, 100), line(2, 100)], [byItems([item(1, 90)])], [90, 0, 20, 10],
    ],
    [
      'descuento de la orden: devuelto después de entregar, el encabezado aún lo trae', { ...ORDER, discount_amount: D(20) },
      [line(1, 100, 0, { cancelled_at: null }), line(2, 100)], [byItems([item(1, 90)])], [90, 0, 20, 10],
    ],
    [
      'reembolso sin ningún desglose: cuenta como productos', ORDER,
      [line(1, 100)], [{ ...tipOnly(60) }], [40, 0, 20, 10],
    ],
  ])('%s', (_name, order, lines, returned, expected) => {
    expect(nums(pendingRefundConcepts(order, lines, returned))).toEqual(expected);
  });
});

describe('linesInCreditSale', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 10, minute));
  const lines = [
    { id: 1, cancelled_at: null },
    { id: 2, cancelled_at: at(5) },
    { id: 3, cancelled_at: at(15) },
  ];
  const ids = (receivables: { created_at?: Date }[]) =>
    linesInCreditSale(lines, receivables).map((l) => l.id);

  it('deja fuera lo quitado antes de la venta y conserva lo cancelado después', () => {
    expect(ids([{ created_at: at(10) }])).toEqual([1, 3]);
  });

  it('con varias cuentas por cobrar corta en la primera', () => {
    expect(ids([{ created_at: at(20) }, { created_at: at(10) }])).toEqual([1, 3]);
  });

  it('sin cuenta por cobrar cuentan todas', () => {
    expect(ids([])).toEqual([1, 2, 3]);
  });
});

describe('splitRefundByPending', () => {
  const pending = (goods: number, tax: number, shipping: number, tip: number) => ({
    goods: D(goods), tax: D(tax), shipping: D(shipping), tip: D(tip),
  });

  it('abono parcial: proporcional a lo pendiente', () => {
    expect(nums(splitRefundByPending(D(75), pending(100, 20, 20, 10)))).toEqual([50, 10, 10, 5]);
  });

  it('centavos: dos mitades iguales no suman uno de más', () => {
    expect(nums(splitRefundByPending(D(0.01), pending(0, 0, 0.01, 0.01)))).toEqual([0, 0, 0.01, 0]);
  });

  it('lo que pase de lo pendiente queda en productos', () => {
    expect(nums(splitRefundByPending(D(35), pending(0, 0, 20, 10)))).toEqual([5, 0, 20, 10]);
  });
});

describe('devolución en varios pagos', () => {
  const service = new RefundCalculationService({} as any);
  // Generador fijo: el mismo recorrido en cada corrida.
  let seed = 1311;
  const next = (max: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % (max + 1);
  };

  it('en 2.000 casos la suma es lo devuelto, nada queda negativo y cada concepto cierra al centavo', async () => {
    for (let n = 0; n < 2_000; n += 1) {
      const [tax, shipping, tip] = [next(3), next(3), next(3)].map((on) => (on ? next(99_999) : 0));
      const goods = next(1) ? next(999_999) : 0;
      const grand = goods + tax + shipping + tip;
      if (grand < 3) continue;
      const shippingTax = next(shipping);
      const unbooked = next(3) ? 0 : next(5_000);
      let totals: any = {
        grand_total: D(grand).div(100),
        tax_amount: D(tax).div(100),
        shipping_cost: D(shipping).div(100),
        shipping_tax_amount: D(shippingTax).div(100),
        shipping_tax_type: 'iva',
        tip_amount: D(tip).div(100),
        retained_remainder: D(grand + unbooked).div(100),
      };
      const first = 1 + next(grand - 3);
      const second = 1 + next(grand - first - 2);
      const legs = [first, second, grand - first - second];
      const sum = [0, 0, 0, 0, 0];
      for (const [i, cents] of legs.entries()) {
        const extra = i === 0 ? unbooked : 0;
        const amount = D(cents + extra).div(100);
        const b = await service.calculateCancellationRefund(
          1, amount, {} as any, totals, undefined, 0, D(extra).div(100),
        );
        const parts = [b.subtotal, b.tax, b.shipping, b.tip, b.shippingTax].map((v) =>
          v.times(100).toNumber(),
        );
        expect(Math.min(...parts)).toBeGreaterThanOrEqual(0);
        expect(parts[0]).toBeGreaterThanOrEqual(extra);
        expect(parts[4]).toBeLessThanOrEqual(parts[2]);
        expect(parts[0] + parts[1] + parts[2] + parts[3]).toBe(cents + extra);
        parts.forEach((part, k) => (sum[k] += part));
        totals = totalsAfterRefund(totals, b, D(extra).div(100));
      }
      expect(sum).toEqual([goods + unbooked, tax, shipping, tip, shippingTax]);
    }
  });

  it('una cancelación normal conserva sus totales entre pagos', () => {
    const totals: any = { grand_total: D(100), tax_amount: D(0), shipping_cost: D(0), shipping_tax_amount: D(0) };
    expect(totalsAfterRefund(totals, {} as any)).toBe(totals);
  });
});
