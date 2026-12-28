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

/**
 * What happened with a purchase Addi approved for something already closed.
 *  - `pending`: just arrived. `asking`: Addi is being asked to cancel it.
 *  - `held`: the order was open again with another charge in progress; it is decided
 *    when that one ends.
 *  - `rejected` / `unconfirmed`: Addi did not cancel it, or did not say: the store
 *    answers in the payment whether Addi cancelled it or paid it.
 *  - `returned`: Addi cancelled it. `kept`: Addi paid it.
 */
export interface AddiLateReturn {
  status: 'pending' | 'asking' | 'held' | 'rejected' | 'unconfirmed' | 'returned' | 'kept';
  at: string;
  message: string;
  /** Who answered, when it was the store. */
  answered_by_user_id?: number;
}

export function readAddiLateReturn(response: unknown): AddiLateReturn | null {
  const saved = record(record(response)?.late_return);
  return typeof saved?.status === 'string' ? (saved as unknown as AddiLateReturn) : null;
}

/**
 * The only rule of whether a late purchase counts as money received: Addi paid it and its
 * order is open. It is saved as the state of the payment, which is what the balance, the
 * charges, the reports and the books already read; none of them decides by itself.
 */
export function addiPaymentState(
  late: Pick<AddiLateReturn, 'status'>,
  orderOpen: boolean,
): 'succeeded' | 'cancelled' {
  return late.status === 'kept' && orderOpen ? 'succeeded' : 'cancelled';
}

/** `late_return` of a purchase that just arrived late. */
export const newAddiLateReturn = (): AddiLateReturn => ({
  status: 'pending',
  at: new Date().toISOString(),
  message: 'Addi aprobó esta compra cuando ya estaba cerrada. Todavía no cuenta como pago.',
});

/** Addi is being asked to cancel one of these payments: until it answers, nobody counts on it. */
export function isAddiReturnAsking(
  payments: ReadonlyArray<{ gateway_response?: unknown }> | null | undefined,
): boolean {
  return (payments ?? []).some(
    ({ gateway_response }) => readAddiLateReturn(gateway_response)?.status === 'asking',
  );
}

/** An answer of Addi that has not arrived in this time is asked again. */
const ASKING_MS = 10 * 60_000;

/** Whether Addi may be answering right now. */
function isAddiAnswering(late: AddiLateReturn, now = Date.now()): boolean {
  return late.status === 'asking' && now - Date.parse(late.at) <= ASKING_MS;
}

/** What `returnLateApprovals` still has to attend. */
export const DUE_LATE_STATUSES = ['pending', 'asking', 'held'] as const;

export function isLateReturnDue(response: unknown, now = Date.now()): boolean {
  const saved = readAddiLateReturn(response);
  return (
    !!saved &&
    (DUE_LATE_STATUSES as readonly string[]).includes(saved.status) &&
    !isAddiAnswering(saved, now)
  );
}

/** Whether the store has to say how it ended. */
export function needsLateAnswer(late: AddiLateReturn | null): boolean {
  return late?.status === 'rejected' || late?.status === 'unconfirmed';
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

/** Attempts of a payment page Addi approved when it was no longer needed. */
export const addiLateLinksOf = (storeId: number, requestId: number) => ({
  store_id: storeId,
  wompi_link_id: { startsWith: ADDI_LINK_PREFIX },
  AND: [
    { wompi_response: { path: ['payment_request_id'], equals: requestId } },
    { wompi_response: { path: ['unapplied'], equals: true } },
  ],
});

/** Whether a payment link belongs to Addi; the rest are of Wompi. */
export function isAddiLink(link: { wompi_link_id?: string | null } | null | undefined): boolean {
  return link?.wompi_link_id?.startsWith(ADDI_LINK_PREFIX) === true;
}

/**
 * Whether an order that waited for Addi was left with nothing: it may be cancelled by
 * itself. Not once the store voided a payment, sold it on credit, has any other one
 * that is received, returned or still to be collected, or Addi approved it late.
 */
export function isLeftUnpaidByAddi(order: {
  payment_form?: string | null;
  payments?: ReadonlyArray<{ state: string; gateway_response?: unknown }> | null;
}): boolean {
  return (
    order.payment_form !== '2' &&
    (order.payments ?? []).every(
      ({ state, gateway_response }) =>
        ['failed', 'cancelled'].includes(state) &&
        !record(gateway_response)?.cancelled_by &&
        !readAddiLateReturn(gateway_response),
    )
  );
}
