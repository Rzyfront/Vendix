import { NOTIFICATION_FLOWS } from './flows/notification-flow-catalog';
import { type EffectiveNotificationFlow, liveSoundPayload } from './flows/notification-flow-policy.service';

/**
 * Events the per-store SSE subject multiplexes that are NOT staff bell
 * notices. The per-store subject is shared: the ambient gym access, the order
 * telemetry and the diner echoes of the QR tables all travel through it.
 *
 * QUI-1196 (S1.4, S1.5): these diner echoes carry `id`, `title` and `body`
 * for the guest's own stream, and their staff side is already a governed
 * notice that goes to the whole store (`table_payment_pending`,
 * `table_payment_confirmed`), so the echo never reaches the bell.
 *
 * `bill.requested` is not here: before the module every connected staff
 * member saw and heard it, while `table_request_bill` only reaches the
 * assigned waiters. It keeps reaching the bell, governed by that flow: see
 * {@link BELL_ECHO_FLOW_BY_STREAM_TYPE}.
 *
 * `item_added`, `guest_count_changed` and `service_session.progress` are
 * live signals governed by their own `live` flow: see
 * {@link gateLiveBellEvent}.
 */
export const DINER_TABLE_ECHO_TYPES: ReadonlySet<string> = new Set([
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
  // QUI-1465: spoken payment signal. It shares the staff stream but the panel
  // sends it to the voice, never to the bell.
  if (type === 'order.payment_voice') return true;
  // CP-853-fix (paso 3): `order.*` is order telemetry, not a person notice.
  if (type.startsWith('order.')) return false;
  // KDS lifecycle (`ticket.created`, `ticket.ready`…): the kitchen boards and
  // the orders list read it from their own streams; it has no flow because it
  // is not a notice (no id, title nor body), so it never reaches the bell.
  if (type.startsWith('ticket.')) return false;
  // QUI-1484: a store setting that changed. It shares the staff stream so every
  // open panel applies it; without `id` the panel never treats it as a notice.
  if (type === 'settings.updated') return true;
  return !DINER_TABLE_ECHO_TYPES.has(type);
}

/**
 * Store-wide echoes whose staff side is a targeted notice: the echo keeps
 * reaching every connected staff member as before the module, but only while
 * that flow is on with its bell on, and it rings with the flow sound.
 */
export const BELL_ECHO_FLOW_BY_STREAM_TYPE: ReadonlyMap<string, string> = new Map([
  ['bill.requested', 'table_request_bill'],
]);

/** Live store-stream signal type → its `live` flow, plus the governed echoes. */
const LIVE_FLOW_BY_STREAM_TYPE = new Map<string, string>([
  ...NOTIFICATION_FLOWS.flatMap((flow) => (flow.stream_types ?? []).map((type) => [type, flow.key] as [string, string])),
  ...BELL_ECHO_FLOW_BY_STREAM_TYPE,
]);

/** Flow key that governs a live store-stream signal, `null` for any other event. */
export function liveBellFlowKey(payload: unknown): string | null {
  const type = (payload as { type?: unknown } | null)?.type;
  return typeof type === 'string' ? (LIVE_FLOW_BY_STREAM_TYPE.get(type) ?? null) : null;
}

/**
 * What the staff bell does with a live signal (QR table items, guest count,
 * service session progress) or a governed echo (`bill.requested`): with its flow on and its bell on, it
 * shows and rings with the flow sound; otherwise it is dropped from the bell
 * only. The tables plan, the diner and the service screens read the same
 * signal from their own streams, so they keep updating. Any other event
 * passes untouched. If the flow cannot be read, the signal reaches the bell
 * as before the module.
 */
export async function gateLiveBellEvent<T extends object>(
  payload: T,
  resolveFlow: (flow_key: string) => Promise<EffectiveNotificationFlow>,
): Promise<T | (T & { sound?: { id: string | null } }) | null> {
  const flow_key = liveBellFlowKey(payload);
  if (!flow_key) return payload;
  let flow: EffectiveNotificationFlow;
  try {
    flow = await resolveFlow(flow_key);
  } catch {
    return payload;
  }
  return flow.in_app ? { ...payload, ...liveSoundPayload(flow.sound_id) } : null;
}

/** How long a live signal reuses the flow read for another open panel (ms). */
export const LIVE_FLOW_MEMO_MS = 2_000;

/**
 * Shares one flow read among every staff panel connected to the store: a
 * live signal goes to N open panels and each would read the same flow. The
 * read is reused for `ttl_ms`; a failed read is not reused.
 */
export function memoizeLiveFlows(
  resolve: (store_id: number, flow_key: string) => Promise<EffectiveNotificationFlow>,
  ttl_ms = LIVE_FLOW_MEMO_MS,
  now: () => number = Date.now,
): (store_id: number, flow_key: string) => Promise<EffectiveNotificationFlow> {
  const reads = new Map<string, { at: number; flow: Promise<EffectiveNotificationFlow> }>();
  return (store_id, flow_key) => {
    const id = `${store_id}|${flow_key}`;
    const at = now();
    const hit = reads.get(id);
    if (hit && at - hit.at < ttl_ms) return hit.flow;
    for (const [key, read] of reads) if (at - read.at >= ttl_ms) reads.delete(key);
    const flow = resolve(store_id, flow_key);
    flow.catch(() => {
      if (reads.get(id)?.flow === flow) reads.delete(id);
    });
    reads.set(id, { at, flow });
    return flow;
  };
}
