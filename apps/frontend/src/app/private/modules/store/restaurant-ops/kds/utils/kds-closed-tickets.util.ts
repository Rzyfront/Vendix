import type { KdsClosedTicketRef, KitchenTicket } from '../interfaces';

/** Entregados y cancelados que se guardan completos, por estación y estado. */
export const KDS_CLOSED_RECENT = 20;
/** Cuántos trae cada «Ver más». */
export const KDS_CLOSED_PAGE = 20;

type ClosedStatus = KdsClosedTicketRef['status'];

export function isClosed(
  ticket: KitchenTicket,
): ticket is KitchenTicket & { status: ClosedStatus } {
  return ticket.status === 'delivered' || ticket.status === 'cancelled';
}

export function toTime(value: string | Date | null | undefined): number {
  return value == null ? NaN : new Date(value).getTime();
}

export function closedKey(ref: { kds_id?: number; status: string }): string {
  return `${ref.kds_id ?? 0}:${ref.status}`;
}

export function toClosedRef(ticket: KitchenTicket & { status: ClosedStatus }): KdsClosedTicketRef {
  const items = ticket.items ?? [];
  return {
    id: ticket.id,
    kds_id: ticket.kds_id,
    status: ticket.status,
    business_date: ticket.business_date,
    updated_at: ticket.updated_at,
    has_dishes: items.some((it) => !it.is_delivery_only),
    has_deliveries: items.some((it) => it.is_delivery_only === true),
  };
}

/** Del más reciente al más viejo: el orden en que se ven y se sueltan. */
export function newestFirst(
  a: Pick<KitchenTicket, 'id' | 'updated_at'>,
  b: Pick<KitchenTicket, 'id' | 'updated_at'>,
): number {
  return (toTime(b.updated_at) || 0) - (toTime(a.updated_at) || 0) || b.id - a.id;
}

/**
 * Suelta de memoria los entregados y cancelados que pasan del límite de su
 * estación. Un ticket pendiente, en preparación o listo NUNCA sale. Queda en
 * orden de llegada (id): las cuentas de mesa leen «la última fila manda».
 */
export function pruneClosed(
  tickets: readonly KitchenTicket[],
  limits: ReadonlyMap<string, number>,
): KitchenTicket[] {
  const seen = new Map<string, number>();
  const dropped = new Set<number>();
  for (const ticket of tickets.filter(isClosed).sort(newestFirst)) {
    const key = closedKey(ticket);
    const position = seen.get(key) ?? 0;
    seen.set(key, position + 1);
    if (position >= (limits.get(key) ?? KDS_CLOSED_RECENT)) dropped.add(ticket.id);
  }
  return tickets.filter((t) => !dropped.has(t.id)).sort((a, b) => a.id - b.id);
}
