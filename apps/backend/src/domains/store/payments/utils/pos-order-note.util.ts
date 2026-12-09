/**
 * Hotfix G — "todas las notas llegan al KDS".
 *
 * The KDS, the kitchen comanda and production read the order note from
 * `orders.notes`. Several POS payloads (direct sale, credit, table checkout)
 * only send the cart note as `internal_notes`, a column `order-flow.service.ts`
 * later rewrites as JSON metadata, so the kitchen never saw it.
 */

/** Max length of `orders.notes` (VarChar(500)). */
export const ORDER_NOTE_MAX_LENGTH = 500;

/**
 * The order note a POS payload carries: the explicit `notes` field, or the
 * cart note sent as `internal_notes` when `notes` is missing or blank.
 * Returns `undefined` when there is no note, so Prisma leaves the column as is.
 */
export function resolvePosOrderNote(dto: {
  notes?: string | null;
  internal_notes?: string | null;
}): string | undefined {
  const explicit = dto.notes?.trim();
  if (explicit) return explicit;
  const cart = dto.internal_notes?.trim();
  return cart || undefined;
}

/**
 * Note to store on an order that may already have one (a table's open order
 * paid at the POS). Never drops the existing note: the new one is appended
 * unless one already contains the other. Capped at the column length: the new
 * note is always kept whole; the older one is shortened if needed.
 */
export function mergeOrderNote(
  existing: string | null | undefined,
  incoming: string | null | undefined,
): string | undefined {
  const next = incoming?.trim();
  if (!next) return undefined;
  const current = existing?.trim();
  if (!current || next.includes(current)) {
    return next.slice(0, ORDER_NOTE_MAX_LENGTH);
  }
  if (current.includes(next)) return undefined;
  const separator = '\n\n';
  if (current.length + separator.length + next.length <= ORDER_NOTE_MAX_LENGTH) {
    return `${current}${separator}${next}`;
  }
  // Over the column: the new note (what the kitchen must do now) stays whole
  // and the older one is shortened, marked with an ellipsis.
  const room = ORDER_NOTE_MAX_LENGTH - separator.length - next.length - 1;
  if (room <= 0) return next.slice(0, ORDER_NOTE_MAX_LENGTH);
  return `${current.slice(0, room).trimEnd()}…${separator}${next}`;
}
