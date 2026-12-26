/**
 * Aviso cuando la orden conserva dinero de un abono devuelto en parte, o `null` si no.
 * El Punto de Venta cobra el total del carrito, así que pediría de más: lo que falta
 * se cobra desde el detalle. Mismo criterio que `POST /store/payments/pos`.
 */
export function partlyReturnedPaymentBlocker(
  order:
    | {
        id?: number | string;
        order_number?: string | null;
        payments?: ReadonlyArray<{ state?: string | null }> | null;
      }
    | null
    | undefined,
): string | null {
  if (!order?.payments?.some((payment) => payment.state === 'partially_refunded')) {
    return null;
  }
  return `La orden ${order.order_number ?? `#${order.id}`} tiene un abono devuelto en parte. Cobra lo que falta desde el detalle de la orden.`;
}
