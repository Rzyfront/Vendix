import { ACTIVE_SERVICE_SESSION_STATUSES } from '../service-sessions/utils/session-status.util';

/**
 * Informal table note (QUI-898, `table_sessions.informal_notes`) for the
 * kitchen. Decision 2026-12-04 (option A): the note reaches the kitchen like
 * every other note — KDS, production, Planta and the printed kitchen ticket.
 *
 * It is read from the order's latest table session, never copied into
 * `orders.notes`: that column prints on the customer's invoice and POS
 * receipt, and the informal note must stay off the bill (QUI-898).
 *
 * Prisma select for the nested relation `orders.table_sessions`: the latest
 * session wins (a table transfer opens a newer one for the same order).
 */
export const LATEST_TABLE_SESSION_NOTE_SELECT = {
  select: { informal_notes: true, closed_at: true },
  orderBy: { opened_at: 'desc' as const },
  take: 1,
};

/** Trimmed informal note of the latest session, or null when empty. */
export function tableNoteFrom(
  sessions: Array<{ informal_notes?: string | null }> | null | undefined,
): string | null {
  const note = sessions?.[0]?.informal_notes?.trim();
  return note ? note : null;
}

/**
 * Turns `order.table_sessions` (loaded with
 * {@link LATEST_TABLE_SESSION_NOTE_SELECT}) into `order.table_note` on every
 * ticket of the payload, in place. The raw relation is removed so the SSE
 * payload carries only the note.
 */
export function projectTicketTableNotes(root: unknown): void {
  const tickets = (Array.isArray(root) ? root : [root]).filter(Boolean) as Array<{
    order?: {
      table_sessions?: Array<{ informal_notes?: string | null; closed_at?: Date | string | null }>;
      service_session?: { status?: string | null } | null;
      table_note?: string | null;
      served_in_place?: boolean;
      fulfillment_schedule?: { status?: string | null } | null;
      is_scheduled?: boolean;
    } | null;
  }>;
  for (const ticket of tickets) {
    const order = ticket.order;
    if (!order || !('table_sessions' in order)) continue;
    order.table_note = tableNoteFrom(order.table_sessions);
    // QUI-1366 — con la mesa o la atención abierta entrega el mesero, no el KDS.
    order.served_in_place =
      order.table_sessions?.some((session) => session.closed_at == null) === true ||
      (ACTIVE_SERVICE_SESSION_STATUSES as readonly string[]).includes(
        order.service_session?.status ?? '',
      );
    delete order.table_sessions;
    // QUI-1505 — «Programados» decide si cocina lo entrega. Una agenda cancelada
    // deja un pedido corriente.
    if ('fulfillment_schedule' in order) {
      order.is_scheduled =
        order.fulfillment_schedule != null && order.fulfillment_schedule.status !== 'cancelled';
      delete order.fulfillment_schedule;
    }
  }
}
