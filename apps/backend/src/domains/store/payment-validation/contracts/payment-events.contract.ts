export const PAYMENT_CONFIRMED_EVENT = 'payment_validation.confirmed';
export const PAYMENT_ATTEMPT_BLOCKED_EVENT = 'payment_validation.attempt_blocked';

export interface PaymentConfirmedEvent {
  event_id: string;     // confirmed:<payment_ref>:<notice_id | manual>
  store_id: number; payment_ref: string; amount: number; currency: string;
  source: 'manual' | 'assistant'; notice_id: number | null;
  occurred_at: string;  // ISO UTC
}

export type BlockedAttemptReason = 'already_used' | 'no_bank_notice' | 'amount_mismatch' | 'edit_signals';

export interface PaymentAttemptBlockedEvent {
  event_id: string;     // blocked:<attempt_id>
  attempt_id: number; store_id: number; payment_ref: string | null;
  reason: BlockedAttemptReason; occurred_at: string;
  /** Consulta que lo frenó: varios motivos de la misma suenan una sola vez. */
  check_id?: number | null;
}
