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
  bank_account?: { name?: string | null; bank_name?: string | null; account_last4?: string | null } | null;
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
  const last4 = typeof account.account_last4 === 'string' ? account.account_last4.trim() : '';
  // The backend only sends the last 4 digits: the full number never reaches the screen.
  const masked = last4 ? `****${last4.slice(-4)}` : '';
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

/** Minimal shape of an account line the served guard reads (`StationServiceLine` satisfies it). */
export interface ServedLineCandidate {
  product_name: string;
  service_line_kind?: string | null;
  cancelled_at?: string | null;
  delivered_at?: string | null;
  inventory_consumed_at_fire?: boolean | null;
  kitchen_ticket_items?: readonly unknown[] | null;
}

/**
 * D9 (Rafael, 2026-12-08): the station cannot cancel an attention that already served something; that is
 * cancelled from the order. Same predicate as the backend guard (`assertNothingServedBeforeVoid`): a live
 * product line delivered or sent to the kitchen. Returns the message to show, or null when nothing was served.
 */
export function stationServedBlockMessage(items: readonly ServedLineCandidate[] | null | undefined): string | null {
  const served = (items ?? []).find(
    (item) =>
      !item.cancelled_at &&
      !item.service_line_kind &&
      (!!item.delivered_at || !!item.inventory_consumed_at_fire || (item.kitchen_ticket_items?.length ?? 0) > 0),
  );
  if (!served) return null;
  return `${served.product_name} ya se ${served.delivered_at ? 'entregó al cliente' : 'envió a cocina'}: cobra la cuenta y finaliza la atención, o cancela lo servido desde la orden.`;
}
