/** Addi drops a request nobody finished after two hours. */
export const ADDI_REQUEST_LIFE_MS = 2 * 60 * 60_000;

/** `payment_links.wompi_link_id` of the Addi attempts of a payment page. */
export const ADDI_LINK_PREFIX = 'addi_';

/** What a customer who tries to pay again an approved page reads. */
export const ADDI_LINK_APPROVED_MESSAGE = 'Addi ya aprobó tu compra y la estamos registrando. No pagues de nuevo.';

/** QUI-1406 · What is kept of a request to Addi, under the key `addi`. */
export interface AddiAttempt {
  /** `orderId` in Addi: ties the notice and the refund to this payment. */
  reference: string;
  /** Account it was asked to (`AddiAccount.id`). */
  account: string;
  /** Last call to open it; while it is recent and there is no page, it is in progress. */
  starting_at: string;
  requested_at: string;
  expires_at: string;
  checkout_url?: string;
  closed_as?: string;
  message?: string | null;
  /** Addi approved something else than what was asked. */
  review?: boolean;
  notice?: {
    application_id: string | null;
    status: string;
    approved_amount: string | null;
    received_at: string;
  };
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** Reads it from `gateway_response`; a late approval is kept inside `gateway_event`. */
export function readAddiAttempt(response: unknown): AddiAttempt | null {
  const saved = record(response);
  const attempt = record(record(saved?.gateway_event)?.addi) ?? record(saved?.addi);
  return typeof attempt?.reference === 'string' ? (attempt as unknown as AddiAttempt) : null;
}

/** Why the attempt closed, in words for the customer; also of one that never reached Addi. */
export function readAddiMessage(response: unknown): string | null {
  const message = record(record(response)?.addi)?.message;
  return typeof message === 'string' && message ? message : null;
}

export function isAddiAttemptAlive(attempt: AddiAttempt, now = Date.now()): boolean {
  return !attempt.closed_as && !attempt.review && Date.parse(attempt.expires_at) > now;
}

/** What was done with money Addi approved for something already closed. */
export interface AddiLateReturn {
  /** `kept`: the order was open again, so the store decides. */
  status: 'asking' | 'returned' | 'rejected' | 'unconfirmed' | 'kept';
  at: string;
  message: string;
}

export function readAddiLateReturn(response: unknown): AddiLateReturn | null {
  const saved = record(record(response)?.late_return);
  return typeof saved?.status === 'string' ? (saved as unknown as AddiLateReturn) : null;
}

/** Addi is being asked to cancel one of these payments: until it answers, nobody counts on it. */
export function isAddiReturnAsking(
  payments: ReadonlyArray<{ gateway_response?: unknown }> | null | undefined,
): boolean {
  return (payments ?? []).some(
    ({ gateway_response }) => readAddiLateReturn(gateway_response)?.status === 'asking',
  );
}

/** Whether nobody has taken care of it yet; an answer that never came is asked again. */
export function isLateReturnDue(response: unknown, now = Date.now()): boolean {
  const saved = readAddiLateReturn(response);
  return !saved || (saved.status === 'asking' && now - Date.parse(saved.at) > 10 * 60_000);
}

/** Money of a gateway that a person of the store has to know about. */
export const ONLINE_MONEY_ATTENTION_EVENT = 'payment.online_money_attention';

export interface OnlineMoneyAttentionEvent {
  store_id: number;
  title: string;
  body: string;
  amount: number;
  reason: string;
  order_id?: number | null;
  payment_id?: number | null;
  payment_request_id?: number | null;
}

/** Whether a payment link belongs to Addi; the rest are of Wompi. */
export function isAddiLink(link: { wompi_link_id?: string | null } | null | undefined): boolean {
  return link?.wompi_link_id?.startsWith(ADDI_LINK_PREFIX) === true;
}

/**
 * Whether an order that waited for Addi was left with nothing: it may be cancelled by
 * itself. Not once the store voided a payment, sold it on credit, or has any other one
 * that is received, returned or still to be collected.
 */
export function isLeftUnpaidByAddi(order: {
  payment_form?: string | null;
  payments?: ReadonlyArray<{ state: string; gateway_response?: unknown }> | null;
}): boolean {
  return (
    order.payment_form !== '2' &&
    (order.payments ?? []).every(
      ({ state, gateway_response }) =>
        ['failed', 'cancelled'].includes(state) && !record(gateway_response)?.cancelled_by,
    )
  );
}
