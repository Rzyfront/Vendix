/** Emitted when a customer uploads a transfer receipt on `/pagar/:token`; the admin must confirm it. */
export interface PaymentRequestReceiptSubmittedEvent {
  store_id: number;
  payment_request_id: number;
  amount: number;
  purpose: string;
  description: string | null;
}

/**
 * QUI-1063c (decision 8) — a hotel web hold's transfer receipt has been under
 * review for `days` × 24 h. Emitted once per day of review by
 * `BookingReviewReminderJob`; the store is notified until it resolves it.
 */
export interface PaymentRequestReviewReminderEvent {
  store_id: number;
  payment_request_id: number;
  purpose: string;
  description: string | null;
  amount: number;
  /** Whole days the receipt has been waiting (1 = 24 h, 2 = 48 h...). */
  days: number;
  /** When the receipt under review was sent (ISO): a resent receipt starts over. */
  submitted_at: string;
  /**
   * QUI-1063c (P3-7) — the reservation is still a `tentative` hold waiting for
   * this payment; false once the desk confirmed (or closed) it by hand.
   */
  hold_open: boolean;
}

/**
 * Payload of `payment_request.cancelled` (QUI-1063c, decision 10), emitted
 * with `emitAsync` after the request was cancelled: its consumer releases
 * what the request held (a hotel web hold frees its room) before the answer
 * returns.
 */
export interface PaymentRequestCancelledEvent {
  store_id: number;
  payment_request_id: number;
  purpose: string;
}

/**
 * Payload of `payment_request.rejected` (QUI-1063c, decision 7), emitted
 * after the store rejected a transfer receipt and committed: the request is
 * `pending` again until `expires_at`, so the customer can send another one.
 */
export interface PaymentRequestRejectedEvent {
  store_id: number;
  payment_request_id: number;
  purpose: string;
  rejection_reason: string;
  /** Deadline to send another receipt; null when the request never expires. */
  expires_at: Date | null;
}
