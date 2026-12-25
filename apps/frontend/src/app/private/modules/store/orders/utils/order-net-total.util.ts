import type { RefundRecord } from '../interfaces/order.interface';

/**
 * Lo que le quedó a la tienda: total menos lo devuelto (`completed`). Nunca
 * negativo. Reembolsar antes de entregar cancela la línea y ya baja
 * `grand_total`, y dejar la devolución como descuento también (QUI-1397): esa parte
 * no se resta otra vez. El envío devuelto no
 * va en `refund_items` y sí se resta. Mismo criterio que
 * `refundedOnCancelledLines` del backend.
 */
export function orderNetTotal(
  grandTotal: number,
  refunds: ReadonlyArray<Pick<RefundRecord, 'state' | 'amount' | 'refund_items' | 'order_discount_amount'>>,
): number {
  let net = grandTotal;
  for (const refund of refunds) {
    if (refund.state !== 'completed') continue;
    net -= Number(refund.amount) || 0;
    net += Number(refund.order_discount_amount) || 0;
    for (const item of refund.refund_items ?? []) {
      if (item.order_items?.cancelled_at) net += Number(item.refund_amount) || 0;
    }
  }
  return Math.max(Math.round(net * 100) / 100, 0);
}
