/**
 * QUI-1012 — order states that can still be scheduled from the detail. Mirror
 * of the backend `SCHEDULABLE_ORDER_STATES` (scheduled-orders.service.ts): open
 * sales (created, awaiting payment — credit or deposit —, in kitchen /
 * production / delivery, or awaiting delivery) and a closed sale (`finished`)
 * only when the backend flags it `closed_sale_schedulable` (a counter sale
 * closed at the till that never went through delivery), which the backend
 * reopens until delivery (Rafael's decision A). Drafts, shipped, delivered,
 * cancelled and refunded orders are out.
 */
export const SCHEDULABLE_ORDER_STATES: readonly string[] = [
  'created',
  'pending_payment',
  'processing',
  'pending_delivery',
  'finished',
];

/** Kitchen-ticket statuses that mean the dish is still being made now. */
const ACTIVE_KITCHEN_STATUSES = ['pending', 'in_preparation', 'ready'];

/**
 * Whether some dish of the order is already on the kitchen screen (KDS): it is
 * being prepared now, so scheduling it for later needs a heads-up.
 */
export function hasActiveKitchenItems(
  order:
    | {
        order_items?: Array<{
          cancelled_at?: unknown;
          kitchen_ticket_items?: Array<{ status: string }>;
        }>;
      }
    | null
    | undefined,
): boolean {
  return (order?.order_items ?? []).some(
    (item) =>
      !item.cancelled_at &&
      (item.kitchen_ticket_items ?? []).some((k) => ACTIVE_KITCHEN_STATUSES.includes(k.status)),
  );
}

/**
 * Whether «Programar entrega» shows for an order: the store has scheduled
 * orders ACTIVE (setting + industry; otherwise never, not even for a closed
 * cash sale), the user may create them, the order is open and not scheduled yet
 * (a scheduled one is moved with the existing reschedule).
 */
export function canScheduleExistingOrder(
  order:
    | { state?: string | null; scheduled_fulfillment?: unknown; closed_sale_schedulable?: boolean }
    | null
    | undefined,
  ctx: { storeUsesScheduledOrders: boolean; canCreate: boolean },
): boolean {
  if (!order || order.scheduled_fulfillment) return false;
  // A closed sale that was already delivered (delivered → finished, auto-close,
  // kitchen dishes handed out) is not scheduled again (QUI-1012 P1).
  if (order.state === 'finished' && order.closed_sale_schedulable !== true) return false;
  return (
    ctx.storeUsesScheduledOrders &&
    ctx.canCreate &&
    SCHEDULABLE_ORDER_STATES.includes(String(order.state))
  );
}
