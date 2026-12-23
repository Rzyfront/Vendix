import { Prisma } from '@prisma/client';
import { splitLineForPartialCancel } from '../order-flow/utils/partial-cancel.util';
import { repriceLineForQuantity } from '../utils/line-quantity-reprice.util';
import { RefundCalculationService } from '../order-flow/services/refund-calculation.service';
import {
  linesInCreditSale,
  partialUnitsInCreditSale,
  pendingRefundConcepts,
  splitRefundByPending,
  tipInCreditSale,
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

/**
 * Como dueño, quiero que cancelar unas unidades de un crédito cuente igual que
 * cancelar la línea entera, para que su impuesto no quede por pagar en libros.
 */
describe('unidades canceladas en parte después de vender a crédito', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 10, minute));
  const sale = [{ created_at: at(10) }];
  const row = (id: number, quantity: number, unit: number, rate: number, over: Record<string, unknown> = {}) => ({
    id, cancelled_at: null, quantity, unit_price: D(unit), total_price: D(unit).times(quantity),
    order_item_taxes: [{ id, tax_rate: D(rate), tax_amount: D(unit).times(quantity).times(rate).toDecimalPlaces(2) }],
    ...over,
  });
  /** Cancela `units` con la misma función del servicio y deja la línea reducida. */
  const cancelUnits = (line: any, units: number, minute: number, stored = true) => {
    const split = splitLineForPartialCancel(line, units);
    const tax = (rows: any[]) => rows.reduce((sum, t) => sum + Number(t.tax_amount), 0);
    const payload = {
      partial: true, quantity_before: line.quantity, quantity_cancelled: units, quantity_after: split.keepUnits,
      ...(stored
        ? {
            total_price_cancelled: D(line.total_price).minus(split.newTotalPrice).toDecimalPlaces(2).toNumber(),
            tax_cancelled: D(tax(line.order_item_taxes)).minus(tax(split.newTaxRows)).toDecimalPlaces(2).toNumber(),
          }
        : {}),
    };
    line.order_item_taxes = split.newTaxRows.map((t, i) => ({ ...line.order_item_taxes[i], ...t }));
    line.quantity = split.keepUnits;
    line.total_price = D(split.newTotalPrice);
    return { order_item_id: line.id, created_at: at(minute), payload };
  };
  const NOTHING = { discount_amount: D(0), shipping_cost: D(0), tip_amount: D(0) };
  const pendingOf = (order: any, lines: any[], events: any[], returned: any[] = []) => {
    const sold = [...linesInCreditSale(lines, sale), ...partialUnitsInCreditSale(lines, events, sale)];
    return nums(pendingRefundConcepts({ ...order, tip_amount: tipInCreditSale(order, sold, returned) }, sold, returned));
  };

  it.each([['con el valor guardado', true], ['evento anterior, sin valor', false]])(
    '2 unidades de $100.000 + 19 %%, se cancela 1 y se reembolsa la otra (%s): faltan $100.000 y $19.000',
    (_name, stored) => {
      const line = row(1, 2, 100_000, 0.19);
      const events = [cancelUnits(line, 1, 20, stored)];
      expect(pendingOf(NOTHING, [line], events, [byItems([item(1, 100_000, 19_000)])])).toEqual([100_000, 19_000, 0, 0]);
    },
  );

  it.each([true, false])('varias parciales de la misma línea y luego la línea completa (valor guardado: %s)', (stored) => {
    const line: any = row(1, 5, 10_000, 0.08);
    const events = [cancelUnits(line, 1, 20, stored), cancelUnits(line, 2, 21, stored)];
    line.cancelled_at = at(22);
    expect(pendingOf(NOTHING, [line], events)).toEqual([50_000, 4_000, 0, 0]);
  });

  it('parcial antes y después de vender: solo cuenta la de después', () => {
    const line = row(1, 4, 10_000, 0.19);
    const events = [cancelUnits(line, 1, 5), cancelUnits(line, 1, 20)];
    expect(pendingOf(NOTHING, [line], events)).toEqual([30_000, 5_700, 0, 0]);
  });

  describe('unidades cambiadas con «Modificar» (`item_updated`), que tampoco mueve la deuda', () => {
    /** Cambia la cantidad con la misma función del servicio y deja el evento del historial. */
    const modify = (line: any, quantity: number, minute: number) => {
      const from = line.quantity;
      const next = repriceLineForQuantity(line, quantity, quantity / from);
      line.order_item_taxes = next.newTaxRows.map((t: any, i: number) => ({ ...line.order_item_taxes[i], ...t }));
      line.quantity = quantity;
      line.total_price = D(next.newBase);
      return {
        order_item_id: line.id, created_at: at(minute),
        payload: { origin: 'order_item_changes', quantity, changes: [{ field: 'quantity', from, to: quantity }] },
      };
    };

    it('de 2 a 1 y se reembolsa la que queda: faltan $100.000 y $19.000', () => {
      const line = row(1, 2, 100_000, 0.19);
      const events = [modify(line, 1, 20)];
      expect(pendingOf(NOTHING, [line], events, [byItems([item(1, 100_000, 19_000)])])).toEqual([100_000, 19_000, 0, 0]);
    });

    it('bajada antes de vender: no cuenta', () => {
      const line = row(1, 2, 100_000, 0.19);
      const events = [modify(line, 1, 5)];
      expect(pendingOf(NOTHING, [line], events)).toEqual([100_000, 19_000, 0, 0]);
    });

    it('bajar y volver a subir: no inventa unidades', () => {
      const line = row(1, 2, 100_000, 0.19);
      const events = [modify(line, 1, 20), modify(line, 2, 21)];
      expect(pendingOf(NOTHING, [line], events)).toEqual([200_000, 38_000, 0, 0]);
    });

    it.each([true, false])('mezclado con cancelar unidades (valor guardado: %s): vuelve a sumar la venta', (stored) => {
      const line = row(1, 5, 10_000, 0.08);
      const events = [modify(line, 3, 20), cancelUnits(line, 1, 21, stored)];
      expect(pendingOf(NOTHING, [line], events)).toEqual([50_000, 4_000, 0, 0]);
      const back = row(2, 2, 10_000, 0.08);
      const mixed = [cancelUnits(back, 1, 20, stored), modify(back, 2, 21)];
      expect(pendingOf(NOTHING, [back], mixed)).toEqual([20_000, 1_600, 0, 0]);
    });

    it('la propina por porcentaje también vuelve a ser la que se vendió', () => {
      const line = row(1, 2, 100_000, 0.19);
      const events = [modify(line, 1, 20)];
      const order = { ...NOTHING, tip_type: 'percentage', tip_value: D(10), tip_amount: D(11_900) };
      expect(pendingOf(order, [line], events)).toEqual([200_000, 38_000, 0, 23_800]);
    });

    it('una edición que no cambia la cantidad no suma nada', () => {
      const line = row(1, 2, 100_000, 0);
      const events = [{ order_item_id: 1, created_at: at(20), payload: { changes: [{ field: 'notes', from: null, to: 'x' }] } }];
      expect(pendingOf(NOTHING, [line], events)).toEqual([200_000, 0, 0, 0]);
    });
  });

  it('una cancelación completa no se suma dos veces y las de otra línea no se mezclan', () => {
    const [a, b] = [row(1, 2, 10_000, 0), row(2, 3, 5_000, 0)];
    const events = [
      cancelUnits(b, 1, 20),
      { order_item_id: 1, created_at: at(21), payload: { reason: 'x' } },
      { order_item_id: null, created_at: at(21), payload: null },
    ];
    expect(pendingOf(NOTHING, [{ ...a, cancelled_at: at(21) }, b], events)).toEqual([35_000, 0, 0, 0]);
  });

  it('combo o plato con adiciones por unidad: el precio por unidad ya las trae', () => {
    // Combo de $25.000 + adición de $3.000, impuesto al consumo del 8 %.
    const line = row(1, 3, 28_000, 0.08);
    const events = [cancelUnits(line, 2, 20)];
    expect(pendingOf(NOTHING, [line], events, [byItems([item(1, 28_000, 2_240)])])).toEqual([56_000, 4_480, 0, 0]);
  });

  it('impuesto incluido con centavos: la suma vuelve a ser la venta', () => {
    // 7 de $10.000 con 19 % incluido: base $58.823,53 e impuesto $11.176,47.
    const line = row(1, 7, 8_403.36, 0.19, {
      total_price: D(58_823.53), order_item_taxes: [{ id: 1, tax_rate: D(0.19), tax_amount: D(11_176.47) }],
    });
    const events = [cancelUnits(line, 3, 20), cancelUnits(line, 3, 21)];
    expect(pendingOf(NOTHING, [line], events)).toEqual([58_823.53, 11_176.47, 0, 0]);
  });

  it('impuesto por unidad en la línea, sin desglose (venta libre del punto de venta)', () => {
    const line = {
      id: 1, cancelled_at: null, quantity: 1, unit_price: D(1_000), total_price: D(1_000),
      tax_rate: D(0.19), tax_amount_item: D(190), order_item_taxes: [],
    };
    const events = [{ order_item_id: 1, created_at: at(20), payload: { partial: true, quantity_cancelled: 2 } }];
    expect(pendingOf(NOTHING, [line], events)).toEqual([3_000, 570, 0, 0]);
  });

  it('descuento de la orden: la parte de las unidades canceladas también lo lleva', () => {
    const line = row(1, 2, 100, 0);
    const events = [cancelUnits(line, 1, 20)];
    expect(pendingOf({ ...NOTHING, discount_amount: D(20) }, [line], events)).toEqual([180, 0, 0, 0]);
  });

  describe('propina', () => {
    // 10 % de $238.000; al cancelar una unidad la orden la bajó a $11.900.
    const percent = { ...NOTHING, shipping_cost: D(5_000), tip_type: 'percentage', tip_value: D(10), tip_amount: D(11_900) };

    it('por porcentaje: vuelve a ser la que se vendió', () => {
      const line = row(1, 2, 100_000, 0.19);
      const events = [cancelUnits(line, 1, 20)];
      expect(pendingOf(percent, [line], events)).toEqual([200_000, 38_000, 5_000, 23_800]);
      // Reembolsada la otra unidad con sus $11.900 de propina, falta la mitad.
      const back = [byItems([item(1, 100_000, 19_000)], { tip: 11_900 })];
      expect(pendingOf(percent, [line], events, back)).toEqual([100_000, 19_000, 5_000, 11_900]);
    });

    it('por porcentaje, con las líneas canceladas completas: la orden quedó en 0 y la deuda no', () => {
      const line = row(1, 2, 100_000, 0.19, { cancelled_at: at(20) });
      expect(pendingOf({ ...percent, tip_amount: D(0) }, [line], [])).toEqual([200_000, 38_000, 5_000, 23_800]);
      // Lo quitado antes de vender no la sube.
      const before = row(2, 1, 50_000, 0, { cancelled_at: at(5) });
      expect(pendingOf({ ...percent, tip_amount: D(0) }, [line, before], [])[3]).toBe(23_800);
    });

    it('solo reembolsos: la propina no había bajado y vale la de la orden', () => {
      const line = row(1, 2, 100_000, 0.19, { cancelled_at: at(20) });
      const back = [byItems([item(1, 200_000, 38_000, 2)])];
      expect(pendingOf({ ...percent, tip_amount: D(23_000) }, [line], [], back)).toEqual([0, 0, 5_000, 23_000]);
    });

    it.each([[tipOnly(23_800), [200_000, 38_000, 5_000, 0]], [{ ...tipOnly(5_000), shipping_refund: D(5_000) }, [200_000, 38_000, 0, 23_800]]])(
      'solo propina o solo envío devueltos',
      (back, expected) => {
        const line = row(1, 2, 100_000, 0.19);
        const events = [cancelUnits(line, 1, 20)];
        expect(pendingOf(percent, [line], events, [back])).toEqual(expected);
      },
    );

    it('fija: no cambia al cancelar', () => {
      const line = row(1, 2, 100_000, 0.19);
      const events = [cancelUnits(line, 1, 20)];
      expect(pendingOf({ ...percent, tip_type: 'fixed', tip_value: D(8_000), tip_amount: D(8_000) }, [line], events)[3]).toBe(8_000);
    });
  });

  it('en 1.000 ventas al azar, cancelar por partes da lo mismo que se vendió, al centavo', () => {
    let seed = 2031;
    const next = (max: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % (max + 1);
    for (let n = 0; n < 1_000; n += 1) {
      const line: any = row(1, 2 + next(8), (1 + next(9_999_999)) / 100, [0, 0.05, 0.08, 0.19][next(3)]);
      const sold = [Number(line.total_price), Number(line.order_item_taxes[0].tax_amount)];
      const events: any[] = [];
      while (line.quantity > 1 && next(3)) events.push(cancelUnits(line, 1 + next(line.quantity - 2), 20 + events.length));
      expect(pendingOf(NOTHING, [line], events)).toEqual([...sold, 0, 0]);
    }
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
