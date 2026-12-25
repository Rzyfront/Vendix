import type { RefundRecord } from '../interfaces/order.interface';

type Refunds = ReadonlyArray<
  Pick<RefundRecord, 'state' | 'amount' | 'refund_items' | 'order_discount_amount'>
>;

const round2 = (value: number) => Math.round(value * 100) / 100;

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

/** El total antes de devolver: con él, Total − Reembolsado = Neto siempre suma. */
export function orderSoldTotal(grandTotal: number, refunds: Refunds): number {
  return round2(grandTotal + refundedOutOfTotal(refunds));
}

/** Lo que le quedó a la tienda: lo vendido menos lo devuelto. Nunca negativo. */
export function orderNetTotal(grandTotal: number, refunds: Refunds): number {
  const refunded = refunds
    .filter((refund) => refund.state === 'completed')
    .reduce((sum, refund) => sum + (Number(refund.amount) || 0), 0);
  return Math.max(round2(orderSoldTotal(grandTotal, refunds) - refunded), 0);
}
