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
}

export interface SessionPaymentLine {
  id: number;
  method: string;
  amount: number;
  /** Gateway has not settled it yet. */
  inFlight: boolean;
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
      inFlight: IN_FLIGHT_STATES.includes(payment.state),
    }));
}
