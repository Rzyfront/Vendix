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
  /** More than what the table owed: recorded, not booked, pending reconciliation. */
  overpaid: boolean;
}
