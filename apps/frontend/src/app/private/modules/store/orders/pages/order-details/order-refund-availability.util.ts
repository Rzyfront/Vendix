import type { Order } from '../../interfaces/order.interface';

/** Mirror of the backend `PRE_DELIVERY_REFUNDABLE_ORDER_STATES` (QUI-1210). */
export const PRE_DELIVERY_REFUND_STATES: ReadonlyArray<string> = [
  'created',
  'pending_payment',
  'processing',
  'shipped',
  'pending_delivery',
];

type RefundAvailabilityInput = Pick<Order, 'state' | 'available_actions'> | null | undefined;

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
    return 'La orden todavía no está pagada por completo: cancela el ítem o cobra el saldo y luego reembólsalo.';
  }
  return 'Esta orden no se puede reembolsar en su estado actual.';
}
