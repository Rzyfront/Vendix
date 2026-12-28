import type { Order } from '../../interfaces/order.interface';

/** Mirror of the backend `PRE_DELIVERY_REFUNDABLE_ORDER_STATES` (QUI-1210). */
export const PRE_DELIVERY_REFUND_STATES: ReadonlyArray<string> = [
  'created',
  'pending_payment',
  'processing',
  'shipped',
  'pending_delivery',
];

type RefundAvailabilityInput =
  | Pick<Order, 'state' | 'available_actions' | 'written_off_amount' | 'lodging_folio'>
  | null
  | undefined;

/**
 * QUI-1210 S4.2 — a charged line is refunded from the order detail even when
 * the order is not delivered yet. Delivered/finished orders refund as before;
 * before delivery the backend's own `refund` action decides (it asks for a
 * fully paid order). UI is advisory, the API remains authoritative.
 */
export function isOrderRefundableNow(order: RefundAvailabilityInput): boolean {
  if (!order) return false;
  if (order.state === 'delivered' || order.state === 'finished') return true;
  if (!PRE_DELIVERY_REFUND_STATES.includes(order.state)) return false;
  return (order.available_actions ?? []).some(
    (action) => action.code === 'refund' && action.enabled !== false,
  );
}

/** What the person reads when the refund cannot open yet. */
export function refundUnavailableMessage(order: RefundAvailabilityInput): string {
  if (order && PRE_DELIVERY_REFUND_STATES.includes(order.state)) {
    const reason = (order.available_actions ?? []).find(
      (action) => action.code === 'refund',
    )?.reason;
    if (reason === 'ORD_INVOICED_LOCKED_001') {
      return 'La orden ya está facturada: corrígela con una nota crédito.';
    }
    if (reason === 'SPLIT_ACCOUNT_LOCKED') {
      return 'La orden tiene cuentas independientes: el reembolso antes de la entrega no aplica a sus ítems.';
    }
    // QUI-1440 — la ruta ya quitó del saldo lo no entregado: no hay nada que cobrar.
    if (Number(order.written_off_amount ?? 0) > 0) {
      return 'Este pedido se entregó en parte y su ruta sigue abierta: cuando la ruta se cierre podrás reembolsar el producto.';
    }
    return 'La orden todavía no está pagada por completo: cobra el saldo pendiente y luego reembolsa el ítem.';
  }
  if (order?.state === 'draft' && order.lodging_folio) {
    return 'Esta es la cuenta abierta de un huésped: sus consumos se corrigen desde la reserva en Hotelería.';
  }
  return 'Esta orden no se puede reembolsar en su estado actual.';
}
