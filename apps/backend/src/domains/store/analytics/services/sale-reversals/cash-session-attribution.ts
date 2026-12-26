import type { ReversalRow } from './sale-reversals.types';

export interface SessionWindow {
  id: number;
  opened_by: number | null;
  closed_by?: number | null;
  opened_at: Date;
  closed_at: Date | null;
}

/** Money a cancellation took out of a cash session. */
export interface CancellationPayout {
  session_id: number;
  in_cash: boolean;
  /** When the cancellation it pays back happened; `null` = nothing says so. */
  cancelled_at: Date | null;
}

/** Cash sessions an order went through. */
export interface OrderSessions {
  origin: number | null;
  /** Oldest first. The cash can leave from a session that opened later. */
  paid_out: CancellationPayout[];
  collected_in: number[];
}

/** Cancelling writes the order and its refunds together, seconds apart at most. */
export const CANCELLATION_SPREAD_MS = 60_000;

/** An order can be cancelled, reactivated and cancelled again. */
export const sameCancellation = (a: Date, b: Date): boolean =>
  Math.abs(a.getTime() - b.getTime()) <= CANCELLATION_SPREAD_MS;

/**
 * QUI-1378 — cash session a cancellation belongs to; `null` = nothing says so.
 *
 * Only one, so the closings of a day never count the same cancellation twice.
 * The cash can leave in a later session, when nobody had one open to give it
 * back: the order goes there, next to its money. Otherwise it is always a
 * session open at that moment. In order: where the money went out, the one of
 * the person who cancelled, the one the order comes from, the only one open.
 * With several open and no link it is not guessed.
 */
export function sessionOfCancellation(
  row: Pick<ReversalRow, 'at' | 'order_id' | 'person' | 'tags' | 'whole_order'>,
  sessions: readonly SessionWindow[],
  orders: ReadonlyMap<number, OrderSessions>,
): number | null {
  const order = orders.get(row.order_id);
  // Newest first, without what an earlier cancellation of the order gave back.
  const paidOut = (row.whole_order ? (order?.paid_out ?? []) : [])
    .filter((p) => !p.cancelled_at || sameCancellation(p.cancelled_at, row.at))
    .reverse();
  const cash = paidOut.find((p) => p.in_cash);
  if (cash) return cash.session_id;

  const open = sessions.filter(
    (s) => s.opened_at <= row.at && (!s.closed_at || row.at <= s.closed_at),
  );
  const isOpen = (id: number | null) => id !== null && open.some((s) => s.id === id);

  const given = paidOut.find((p) => isOpen(p.session_id));
  if (given) return given.session_id;
  const linked = [order?.origin ?? null, ...(order?.collected_in ?? [])].filter(isOpen);
  if (row.person.id > 0) {
    const own = open.filter((s) => s.opened_by === row.person.id);
    if (own.length === 1) return own[0].id;
    const match = own.find((s) => linked.includes(s.id));
    if (match) return match.id;
  }
  if (linked.length) return linked[0];
  // Support clean-ups and automatic work are not part of anybody's shift.
  if (row.tags.includes('bulk') || row.tags.includes('automatic')) return null;
  return open.length === 1 ? open[0].id : null;
}

/**
 * QUI-1378 — cash session of a refund nobody tied to one; `null` = nothing says
 * so. Only one, however many the same person opened or closed. In order: the one
 * of the person who refunded, the one the order comes from, the first that person
 * closed, the only one open. Cash still to be handed out goes to the session it
 * leaves from, so it is never guessed by the order.
 */
export function sessionOfRefund(
  refund: Pick<ReversalRow, 'at' | 'order_id' | 'person' | 'tags' | 'refund_cash'>,
  sessions: readonly SessionWindow[],
  orders: ReadonlyMap<number, OrderSessions>,
): number | null {
  const { at, person } = refund;
  const open = sessions.filter((s) => s.opened_at <= at && (!s.closed_at || at <= s.closed_at));
  const order = orders.get(refund.order_id);
  const linked = [order?.origin ?? null, ...(order?.collected_in ?? [])].flatMap(
    (id) => open.find((s) => s.id === id) ?? [],
  );
  const known = person.id > 0;
  const own = known ? open.filter((s) => s.opened_by === person.id) : [];
  const mine = linked.find((s) => own.includes(s)) ?? own[0];
  if (mine) return mine.id;
  const pendingCash = refund.refund_cash > 0;
  if (linked.length && !pendingCash) return linked[0].id;
  // The first one closed: a later closing must not claim it again.
  const [closed] = open
    .filter((s) => known && s.closed_at && s.closed_by === person.id)
    .sort((a, b) => a.closed_at!.getTime() - b.closed_at!.getTime());
  if (closed) return closed.id;
  if (pendingCash || refund.tags.includes('bulk') || refund.tags.includes('automatic')) return null;
  return open.length === 1 ? open[0].id : null;
}
