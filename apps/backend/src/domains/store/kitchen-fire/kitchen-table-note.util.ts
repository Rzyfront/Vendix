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
  select: { informal_notes: true },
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
    order?: { table_sessions?: Array<{ informal_notes?: string | null }>; table_note?: string | null } | null;
  }>;
  for (const ticket of tickets) {
    const order = ticket.order;
    if (!order || !('table_sessions' in order)) continue;
    order.table_note = tableNoteFrom(order.table_sessions);
    delete order.table_sessions;
  }
}
