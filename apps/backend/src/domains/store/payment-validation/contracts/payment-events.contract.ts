import type { ChargeTicketRef } from './payment-check.contract';

export const PAYMENT_CONFIRMED_EVENT = 'payment_validation.confirmed';
export const PAYMENT_ATTEMPT_BLOCKED_EVENT = 'payment_validation.attempt_blocked';

export interface PaymentConfirmedEvent {
  event_id: string;     // confirmed:<payment_ref>:<notice_id | manual>
  store_id: number; payment_ref: string; amount: number; currency: string;
  source: 'manual' | 'assistant'; notice_id: number | null;
  occurred_at: string;  // ISO UTC
  /** Solo si se cobró una orden sin nadie en pantalla (el asistente, WhatsApp): el equipo que la cobró saca su ticket. */
  ticket?: ChargeTicketRef;
}

/**
 * QUI-1492 — cambió la verificación de un cobro que ya estaba hecho: se marcó «No llegó»
 * o se revirtió su validación. El dinero no se mueve y el cobro no cambia de estado.
 */
export const PAYMENT_COLLECTED_CHANGED_EVENT = 'payment_validation.collected_changed';

export interface PaymentCollectedChangedEvent {
  store_id: number;
  payment_ref: string;
  status: 'not_arrived' | 'pending';
}

export type BlockedAttemptReason = 'already_used' | 'no_bank_notice' | 'amount_mismatch' | 'edit_signals';

export interface PaymentAttemptBlockedEvent {
  event_id: string;     // blocked:<attempt_id>
  attempt_id: number; store_id: number; payment_ref: string | null;
  reason: BlockedAttemptReason; occurred_at: string;
  /** Consulta que lo frenó: varios motivos de la misma suenan una sola vez. */
  check_id?: number | null;
}
