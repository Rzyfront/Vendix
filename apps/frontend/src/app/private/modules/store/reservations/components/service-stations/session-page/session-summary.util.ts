/**
 * QUI-1170 — pure helpers of the station session screen (same layout as the
 * table session): which catalog rows the station can sell and the payments
 * summary of the side panel.
 */

/** Minimal shape of a catalog row the filter reads. */
export interface StationCatalogRow {
  id: number;
  product_type?: string | null;
  is_sellable?: boolean | null;
  is_ingredient?: boolean | null;
}

/**
 * Same rule the old catalog selector applied: ingredients and non-sellable rows
 * never; a service only when the station has no linked services or it is one
 * of them; products always.
 */
export function isStationCatalogRow(row: StationCatalogRow, linkedServiceIds: readonly number[]): boolean {
  if (row.is_ingredient === true || row.is_sellable === false) return false;
  if (row.product_type === 'service' && linkedServiceIds.length) return linkedServiceIds.includes(row.id);
  return true;
}

/** Payment row of the session order as `GET /store/service-sessions/:id` returns it. */
export interface SessionOrderPayment {
  id: number;
  amount: number | string;
  state: string;
  created_at?: string | null;
  store_payment_method?: {
    display_name?: string | null;
    system_payment_method?: { display_name?: string | null } | null;
  } | null;
  /** Destination account of a transfer (deposits and payments received by transfer). */
  bank_account?: { name?: string | null; bank_name?: string | null; account_number?: string | null } | null;
}

export interface SessionPaymentLine {
  id: number;
  method: string;
  amount: number;
  /** Bank account the transfer went to, when the payment carries one. */
  bankAccount: string | null;
  /** Gateway has not settled it yet. */
  inFlight: boolean;
}

function bankAccountLabel(account: SessionOrderPayment['bank_account']): string | null {
  if (!account) return null;
  const number = typeof account.account_number === 'string' ? account.account_number.trim() : '';
  // Only the last 4 digits travel to the screen: the full number is not shown on a receipt-like summary.
  const masked = number ? `****${number.slice(-4)}` : '';
  const parts = [account.bank_name, masked, account.name]
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

const SETTLED_STATES = ['succeeded', 'captured', 'partially_refunded'];
const IN_FLIGHT_STATES = ['pending', 'authorized'];

/** Settled and in-flight payments, oldest first; failed, cancelled and refunded rows are left out. */
export function sessionPaymentLines(payments: readonly SessionOrderPayment[] | null | undefined): SessionPaymentLine[] {
  return (payments ?? [])
    .filter((payment) => SETTLED_STATES.includes(payment.state) || IN_FLIGHT_STATES.includes(payment.state))
    .map((payment) => ({
      id: payment.id,
      method:
        payment.store_payment_method?.display_name?.trim() ||
        payment.store_payment_method?.system_payment_method?.display_name?.trim() ||
        'Otro método',
      amount: Math.round(Number(payment.amount ?? 0) * 100) / 100,
      bankAccount: bankAccountLabel(payment.bank_account),
      inFlight: IN_FLIGHT_STATES.includes(payment.state),
    }));
}
