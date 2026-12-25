import type { RefundRecord } from '../interfaces/order.interface';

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
  return Math.round(owed * 100) / 100;
}

/**
 * Lo que vale la venta hoy: total menos lo devuelto (`completed`). Nunca
 * negativo. Reembolsar antes de entregar cancela la línea y ya baja
 * `grand_total`, y dejar la devolución como descuento también (QUI-1397): esa parte
 * no se resta otra vez; la que el cliente sigue debiendo tampoco. El envío devuelto no
 * va en `refund_items` y sí se resta. Mismo criterio que
 * `refundedOnCancelledLines` del backend.
 */
export function orderNetTotal(
  grandTotal: number,
  refunds: ReadonlyArray<Pick<RefundRecord, 'state' | 'amount' | 'refund_items' | 'order_discount_amount' | 'order_effect'>>,
  orderState?: string | null,
): number {
  let net = grandTotal + refundedStillOwed(refunds, orderState);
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
