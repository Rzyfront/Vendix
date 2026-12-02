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
}
