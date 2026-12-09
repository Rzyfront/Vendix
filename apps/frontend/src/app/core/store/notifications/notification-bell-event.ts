/**
 * Diner echoes of the QR tables (QUI-1196): they share the store SSE hub but
 * belong to the guest's own stream. Their staff side is a governed notice of
 * its own that goes to the whole store (`table_payment_pending`,
 * `table_payment_confirmed`), so the bell never shows nor plays them.
 * `bill.requested` keeps reaching the bell as before the module: the backend
 * gates it with the `table_request_bill` flow and its sound. `item_added` and
 * `guest_count_changed` keep reaching the bell, gated by their live flow.
 */
export const DINER_TABLE_ECHO_TYPES: ReadonlySet<string> = new Set([
  'payment.pending',
  'payment.confirmed',
]);

/**
 * Whether a message of the store SSE hub is a staff bell notice. The hub also
 * multiplexes events of other domains ('membership-access' of the gym ambient
 * access, `order.*` telemetry, the diner table echoes): those never reach the
 * bell, its unread badge nor its sound. Defense in depth: the backend already
 * filters them out of the staff stream.
 */
export function isBellNotificationEvent(data: unknown): boolean {
  const event = data as { id?: unknown; type?: unknown; floor_signal?: unknown } | null | undefined;
  if (!event?.id) return false;
  // Floor plan state of a notice whose flow skips the store bell.
  if (event.floor_signal === true) return false;
  const type = event.type;
  if (typeof type !== 'string') return true;
  if (type === 'membership-access' || type.startsWith('order.')) return false;
  return !DINER_TABLE_ECHO_TYPES.has(type);
}
