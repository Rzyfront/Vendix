/**
 * Events the per-store SSE subject multiplexes that are NOT staff bell
 * notices. The per-store subject is shared: the ambient gym access, the order
 * telemetry and the diner echoes of the QR tables all travel through it.
 *
 * QUI-1196 (S1.4, S1.5): the diner echoes carry `id`, `title` and `body` for
 * the guest's own stream, so the staff bell used to show them and ring with
 * the store default sound even when the notice flow was off or silent. The
 * staff side of those events is already a governed notice
 * (`table_request_bill`, `table_payment_pending`, `table_payment_confirmed`)
 * or floor-plan telemetry, so the echoes never reach the bell.
 */
export const DINER_TABLE_ECHO_TYPES: ReadonlySet<string> = new Set([
  'item_added',
  'guest_count_changed',
  'bill.requested',
  'payment.pending',
  'payment.confirmed',
]);

/** Whether a per-store SSE payload belongs on the staff bell stream. */
export function isStaffBellEvent(payload: unknown): boolean {
  // Floor plan state of a notice whose flow skips the store bell (r2 H5).
  if ((payload as { floor_signal?: unknown } | null)?.floor_signal === true) return false;
  const type = (payload as { type?: unknown } | null)?.type;
  if (typeof type !== 'string') return true;
  if (type === 'membership-access') return false;
  // CP-853-fix (paso 3): `order.*` is order telemetry, not a person notice.
  if (type.startsWith('order.')) return false;
  return !DINER_TABLE_ECHO_TYPES.has(type);
}
