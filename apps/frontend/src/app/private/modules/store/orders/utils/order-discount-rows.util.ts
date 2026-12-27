/** Montos guardados de la orden, sin envío ni propina. */
export interface OrderDiscountTotals {
  subtotal: number;
  /** Descuento guardado: sin impuesto (o con él en órdenes antiguas). */
  discount: number;
  tax: number;
}

export interface OrderDiscountRows {
  promotions: number[];
  coupons: number[];
  /** Descuento que no viene de promociones ni cupones; 0 si no hay. */
  other: number;
}

/** Lo que dice si el código escrito en la orden es de un cupón o de una promoción. */
export interface OrderCodeSource {
  coupon_id?: number | null;
  coupon_code?: string | null;
  coupon_uses?: ReadonlyArray<unknown> | null;
  order_promotions?: ReadonlyArray<{ promotions?: { code?: string | null } | null }> | null;
}

/**
 * `true` si el código de la orden es el de una de sus promociones: ya sale en la
 * fila de la promoción y no es un cupón.
 */
export function isPromotionCodeOrder(order: OrderCodeSource): boolean {
  const normalized = (code?: string | null) => (code ?? '').trim().toUpperCase();
  const code = normalized(order.coupon_code);
  return (
    !!code &&
    order.coupon_id == null &&
    !order.coupon_uses?.length &&
    (order.order_promotions ?? []).some((row) => normalized(row.promotions?.code) === code)
  );
}

const round2 = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;
const sum = (values: ReadonlyArray<number>): number => values.reduce((a, b) => a + b, 0);

/** Reparte `total` en proporción a `weights`; la última fila absorbe el redondeo. */
function share(total: number, weights: ReadonlyArray<number>): number[] {
  const weightTotal = sum(weights);
  let left = round2(total);
  return weights.map((weight, i) => {
    const value =
      i === weights.length - 1 ? left : round2(weightTotal > 0 ? (total * weight) / weightTotal : 0);
    left = round2(left - value);
    return value;
  });
}

/**
 * Cuánto mostrar en cada fila de descuento para que las filas sumen el descuento
 * guardado y cuadren con el total. Promociones y cupones se guardan CON impuesto
 * y la orden guarda el descuento SIN impuesto: mostrar los dos hacía ver el mismo
 * cupón como dos descuentos. No recalcula ni cambia la orden.
 *
 * `withTax`: el resumen no muestra subtotal ni impuesto aparte, así que los
 * valores van con impuesto, como los productos.
 */
export function orderDiscountRows(
  totals: OrderDiscountTotals,
  promotions: ReadonlyArray<number>,
  coupons: ReadonlyArray<number>,
  withTax = false,
): OrderDiscountRows {
  const discount = round2(Math.max(0, totals.discount));
  const promotionTotal = sum(promotions);
  const couponTotal = sum(coupons);
  const asSaved = { promotions: [...promotions], coupons: [...coupons], other: 0 };
  if (promotionTotal + couponTotal <= 0) return { ...asSaved, other: discount };
  // Orden antigua o sin impuesto: las filas ya suman el descuento guardado.
  if (Math.abs(promotionTotal + couponTotal - discount) <= 1) return asSaved;

  // El cupón se reparte sobre lo que queda de cada línea: su parte sin impuesto
  // guarda la misma proporción que la venta ya descontada.
  const net = totals.subtotal - totals.discount;
  const netWithTax = net + totals.tax;
  const ratio =
    net > 0 && netWithTax > 0 ? net / netWithTax : discount / (promotionTotal + couponTotal);
  const couponBase = Math.min(discount, couponTotal * ratio);
  const rest = discount - couponBase;
  const promotionBase = Math.min(rest, promotionTotal);
  // Menos de un peso es redondeo, no otro descuento.
  const other = rest - promotionBase > 1 ? round2(rest - promotionBase) : 0;
  if (withTax) return { ...asSaved, other: round2(other / ratio) };

  const named = round2(discount - other);
  const couponRows = promotionTotal > 0 ? round2(couponBase) : named;
  return {
    promotions: share(named - couponRows, promotions),
    coupons: share(couponRows, coupons),
    other,
  };
}
