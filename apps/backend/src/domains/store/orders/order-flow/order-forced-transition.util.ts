/**
 * QUI-578 — typed read of the audit trail `forceOrderState` writes into
 * `orders.internal_notes._flow_metadata.forced_transition`, so API consumers
 * never parse the JSON blob themselves.
 */
export interface OrderForcedTransition {
  from: string;
  to: string;
  /** True only when the transition skipped `VALID_TRANSITIONS`. */
  forced: boolean;
  reason: string | null;
  user_id: number | null;
  at: string | null;
}

/**
 * Returns the last forced transition recorded on the order, or null when the
 * notes are empty, plain text (legacy hand-written notes) or carry no trace.
 */
export function getOrderForcedTransition(
  internalNotes?: string | null,
): OrderForcedTransition | null {
  if (!internalNotes) return null;
  let raw: any;
  try {
    raw = JSON.parse(internalNotes)?._flow_metadata?.forced_transition;
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.from !== 'string' || typeof raw.to !== 'string') return null;

  const userId = Number(raw.user_id);
  return {
    from: raw.from,
    to: raw.to,
    forced: raw.forced === true,
    reason: typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason : null,
    user_id: raw.user_id != null && Number.isInteger(userId) ? userId : null,
    at: typeof raw.at === 'string' ? raw.at : null,
  };
}
