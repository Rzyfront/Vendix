/**
 * QUI-1343 — emitted by the payment webhook, after the commit, when an online
 * payment of a table check is approved. No imports: safe from both sides.
 */
export const GATEWAY_TABLE_PAYMENT_EVENT = 'table.gateway_payment_settled';

export interface GatewayTablePaymentEvent {
  store_id: number;
  order_id: number;
  order_number: string | null;
  table_session_id: number;
  payment_id: number;
  amount: number;
  /** More than what the table owed: only the owed part is booked. */
  overpaid: boolean;
  /** What exceeds the balance (0 when it fits). */
  overpaid_amount: number;
  /** What did not reach accounting and must be reconciled by hand. */
  unbooked_amount: number;
  /** QUI-1360 — late money of a credit check, already booked as customer balance. */
  customer_balance?: number;
  /**
   * The payment was approved after its charge was voided, or with the order
   * already cancelled/refunded. None of it is booked as a sale.
   */
  late?: 'charge_voided' | 'order_closed';
}
