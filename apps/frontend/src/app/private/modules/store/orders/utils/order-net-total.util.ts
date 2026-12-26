import type { RefundRecord } from '../interfaces/order.interface';

type Refunds = ReadonlyArray<
  Pick<RefundRecord, 'state' | 'amount' | 'refund_items' | 'order_discount_amount' | 'order_effect'>
>;

const round2 = (value: number) => Math.round(value * 100) / 100;

/**
 * QUI-1397 — dinero devuelto que el cliente sigue debiendo: la venta vale lo mismo, así
 * que no baja el neto. Espejo de `staysOwed` del backend.
 */
export function refundedStillOwed(
  refunds: ReadonlyArray<Pick<RefundRecord, 'state' | 'amount' | 'order_effect'>>,
  orderState: string | null | undefined,
): number {
  if (['cancelled', 'refunded'].includes(orderState ?? '')) return 0;
  const owed = refunds
    .filter((refund) => refund.state === 'completed' && refund.order_effect === 'owed')
    .reduce((sum, refund) => sum + (Number(refund.amount) || 0), 0);
  return round2(owed);
}

/**
 * Lo devuelto (`completed`) que ya salió del total guardado: reembolsar antes de
 * entregar cancela la línea y baja `grand_total`, y dejar la devolución como
 * descuento también (QUI-1397). Mismo criterio que `refundedOnCancelledLines`
 * del backend. El envío devuelto no va en `refund_items` y sigue en el total.
 */
export function refundedOutOfTotal(refunds: Refunds): number {
  let out = 0;
  for (const refund of refunds) {
    if (refund.state !== 'completed') continue;
    out += Number(refund.order_discount_amount) || 0;
    for (const item of refund.refund_items ?? []) {
      if (item.order_items?.cancelled_at) out += Number(item.refund_amount) || 0;
    }
  }
  return round2(out);
}

/**
 * Lo que vale hoy un crédito. El descuento de una devolución baja `grand_total`, pero no el
 * total financiado. Si fue antes de pasar la venta a crédito (de nacer sus cuotas) ya viene
 * restado y no se resta otra vez; tampoco baja de `grandTotal`. Lo usan el detalle y el
 * tiquete; espejo de `creditTotalToday` del backend.
 */
export function creditTotalToday(
  financed: number,
  grandTotal: number,
  refunds: ReadonlyArray<Pick<RefundRecord, 'state' | 'order_discount_amount' | 'order_effect_at'>>,
  creditSince: string | null | undefined,
): number {
  const since = Date.parse(creditSince ?? '');
  const discounted = refunds
    // Sin alguna de las dos fechas la comparación es falsa: el descuento sí se resta.
    .filter(
      (refund) =>
        refund.state === 'completed' && !(Date.parse(refund.order_effect_at ?? '') < since),
    )
    .reduce((sum, refund) => sum + (Number(refund.order_discount_amount) || 0), 0);
  return discounted ? Math.max(round2(financed - discounted), grandTotal) : financed;
}

/** El total antes de devolver: con él, Total − Reembolsado = Neto siempre suma. */
export function orderSoldTotal(grandTotal: number, refunds: Refunds): number {
  return round2(grandTotal + refundedOutOfTotal(refunds));
}

/**
 * Lo que vale la venta hoy: lo vendido menos lo devuelto que el cliente ya no debe.
 * Nunca negativo.
 */
export function orderNetTotal(
  grandTotal: number,
  refunds: Refunds,
  orderState?: string | null,
): number {
  const refunded = refunds
    .filter((refund) => refund.state === 'completed')
    .reduce((sum, refund) => sum + (Number(refund.amount) || 0), 0);
  return Math.max(
    round2(orderSoldTotal(grandTotal, refunds) + refundedStillOwed(refunds, orderState) - refunded),
    0,
  );
}
