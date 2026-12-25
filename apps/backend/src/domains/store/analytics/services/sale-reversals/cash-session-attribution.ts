import type { ReversalRow } from './sale-reversals.types';

export interface SessionWindow {
  id: number;
  opened_by: number | null;
  opened_at: Date;
  closed_at: Date | null;
}

/** Cash sessions an order went through. */
export interface OrderSessions {
  origin: number | null;
  /** Session the cash of the cancellation left from, even if it opened later. */
  paid_out_in: number | null;
  /** Sessions that gave money back because of the cancellation. */
  cancelled_in: number[];
  collected_in: number[];
}

/**
 * QUI-1378 — cash session a cancellation belongs to; `null` = nothing says so.
 *
 * Only one, so the closings of a day never count the same cancellation twice.
 * The cash can leave in a later session, when nobody had one open to give it
 * back: the order goes there, next to its money. Otherwise it is always a
 * session open at that moment. In order: where the money went out, the one of
 * the person who cancelled, the one the order comes from, the only one open. With several open and no link it is not guessed.
 */
export function sessionOfCancellation(
  row: Pick<ReversalRow, 'at' | 'order_id' | 'person' | 'tags' | 'whole_order'>,
  sessions: readonly SessionWindow[],
  orders: ReadonlyMap<number, OrderSessions>,
): number | null {
  const order = orders.get(row.order_id);
  if (row.whole_order && order?.paid_out_in != null) return order.paid_out_in;

  const open = sessions.filter(
    (s) => s.opened_at <= row.at && (!s.closed_at || row.at <= s.closed_at),
  );
  const isOpen = (id: number | null) => id !== null && open.some((s) => s.id === id);

  if (row.whole_order) {
    const paidOut = order?.cancelled_in.find(isOpen);
    if (paidOut !== undefined) return paidOut;
  }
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
