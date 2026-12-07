/**
 * QUI-1012 — order states that can still be scheduled from the detail. Mirror
 * of the backend `SCHEDULABLE_ORDER_STATES` (scheduled-orders.service.ts): open
 * sales (created, awaiting payment — credit or deposit —, in kitchen /
 * production / delivery, or awaiting delivery). Drafts, shipped, delivered,
 * finished, cancelled and refunded orders are out.
 */
export const SCHEDULABLE_ORDER_STATES: readonly string[] = [
  'created',
  'pending_payment',
  'processing',
  'pending_delivery',
];

/**
 * Whether «Programar entrega» shows for an order: the store uses scheduled
 * orders, the user may create them, the order is open and not scheduled yet
 * (a scheduled one is moved with the existing reschedule).
 */
export function canScheduleExistingOrder(
  order: { state?: string | null; scheduled_fulfillment?: unknown } | null | undefined,
  ctx: { storeUsesScheduledOrders: boolean; canCreate: boolean },
): boolean {
  if (!order || order.scheduled_fulfillment) return false;
  return (
    ctx.storeUsesScheduledOrders &&
    ctx.canCreate &&
    SCHEDULABLE_ORDER_STATES.includes(String(order.state))
  );
}
