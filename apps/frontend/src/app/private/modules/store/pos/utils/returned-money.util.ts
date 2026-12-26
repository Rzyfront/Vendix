/**
 * Aviso cuando a la orden le devolvieron dinero y el total del carrito ya no es lo que
 * debe, o `null` si no: conserva parte de un abono, o lo devuelto quedó como descuento.
 * El Punto de Venta cobra el total del carrito, así que pediría de más: lo que falta
 * se cobra desde el detalle. Mismo criterio que `POST /store/payments/pos`.
 */
export function returnedMoneyBlocker(
  order:
    | {
        id?: number | string;
        order_number?: string | null;
        payments?: ReadonlyArray<{ state?: string | null }> | null;
        refunds?: ReadonlyArray<{
          state?: string | null;
          order_effect?: string | null;
        }> | null;
      }
    | null
    | undefined,
): string | null {
  const reason = order?.payments?.some((payment) => payment.state === 'partially_refunded')
    ? 'un abono devuelto en parte'
    : order?.refunds?.some(
          (refund) => refund.state === 'completed' && refund.order_effect === 'discount',
        )
      ? 'un descuento por una devolución'
      : null;
  if (!reason) return null;
  return `La orden ${order?.order_number ?? `#${order?.id}`} tiene ${reason}. Cobra lo que falta desde el detalle de la orden.`;
}
