import { NOTIFICATION_FLOWS } from './flows/notification-flow-catalog';
import type { EffectiveNotificationFlow } from './flows/notification-flow-policy.service';

/**
 * Events the per-store SSE subject multiplexes that are NOT staff bell
 * notices. The per-store subject is shared: the ambient gym access, the order
 * telemetry and the diner echoes of the QR tables all travel through it.
 *
 * QUI-1196 (S1.4, S1.5): these diner echoes carry `id`, `title` and `body`
 * for the guest's own stream, and their staff side is already a governed
 * notice (`table_request_bill`, `table_payment_pending`,
 * `table_payment_confirmed`), so the echo never reaches the bell.
 *
 * `item_added`, `guest_count_changed` and `service_session.progress` are
 * live signals governed by their own `live` flow: see
 * {@link gateLiveBellEvent}.
 */
export const DINER_TABLE_ECHO_TYPES: ReadonlySet<string> = new Set([
  'bill.requested',
  'payment.pending',
  'payment.confirmed',
]);

/** Whether a per-store SSE payload belongs on the staff bell stream. */
export function isStaffBellEvent(payload: unknown): boolean {
  // Floor plan state of a notice whose flow skips the store bell.
  if ((payload as { floor_signal?: unknown } | null)?.floor_signal === true) return false;
  const type = (payload as { type?: unknown } | null)?.type;
  if (typeof type !== 'string') return true;
  if (type === 'membership-access') return false;
  // CP-853-fix (paso 3): `order.*` is order telemetry, not a person notice.
  if (type.startsWith('order.')) return false;
  return !DINER_TABLE_ECHO_TYPES.has(type);
}

/** Live store-stream signal type → its `live` flow. */
const LIVE_FLOW_BY_STREAM_TYPE = new Map<string, string>(
  NOTIFICATION_FLOWS.flatMap((flow) => (flow.stream_types ?? []).map((type) => [type, flow.key] as [string, string])),
);

/** Flow key that governs a live store-stream signal, `null` for any other event. */
export function liveBellFlowKey(payload: unknown): string | null {
  const type = (payload as { type?: unknown } | null)?.type;
  return typeof type === 'string' ? (LIVE_FLOW_BY_STREAM_TYPE.get(type) ?? null) : null;
}

/**
 * What the staff bell does with a live signal (QR table items, guest count,
 * service session progress): with its flow on and its bell on, it
 * shows and rings with the flow sound; otherwise it is dropped from the bell
 * only. The tables plan, the diner and the service screens read the same
 * signal from their own streams, so they keep updating. Any other event
 * passes untouched. If the flow cannot be read, the signal reaches the bell
 * as before the module.
 */
export async function gateLiveBellEvent<T extends object>(
  payload: T,
  resolveFlow: (flow_key: string) => Promise<EffectiveNotificationFlow>,
): Promise<T | (T & { sound: { id: string | null } }) | null> {
  const flow_key = liveBellFlowKey(payload);
  if (!flow_key) return payload;
  let flow: EffectiveNotificationFlow;
  try {
    flow = await resolveFlow(flow_key);
  } catch {
    return payload;
  }
  return flow.in_app ? { ...payload, sound: { id: flow.sound_id } } : null;
}
