import { bookingMarkersOf, stripBookingMarker } from '@common/utils/booking-note-marker.util';

/**
 * Hotfix G — "todas las notas por ítem llegan al KDS".
 *
 * `PUT /orders/:id/items` and `PUT /orders/:id/editor` delete every line and
 * recreate it. They used to recreate the lines without `notes`, so saving an
 * order (or adopting it in the POS) silently erased each item's kitchen note
 * and the KDS, the comanda and production never saw it again.
 *
 * Each incoming line is paired with its previous row: the row matched as
 * unchanged (`keptByIndex`) or else the first unused row of the same
 * product + variant, in order. Then:
 * - the request sends `notes` (string, even empty) → that text wins (trimmed;
 *   blank clears the note the person wrote);
 * - the request omits `notes` (older clients) → the line keeps the previous
 *   row's note, so an edit that only changes quantities never loses it.
 * In both cases the internal `[BOOKING:{...}]` schedule markers are kept (the
 * request's own, or else the previous row's), the same rule as editing a note
 * at the table (QUI-1152).
 */
export interface ItemNoteCarryOverLine {
  product_id?: number | null;
  product_variant_id?: number | null;
  notes?: string | null;
}

export interface ItemNotePreviousRow {
  product_id: number | null;
  product_variant_id: number | null;
  notes?: string | null;
  /** A cancelled line never lends its note to a new one. */
  cancelled_at?: Date | string | null;
}

export function carryOverItemNotes(
  incoming: readonly ItemNoteCarryOverLine[],
  previous: readonly ItemNotePreviousRow[],
  /** Index → previous row the line was matched to as "unchanged", if any. */
  keptByIndex?: ReadonlyMap<number, unknown>,
): Array<string | null> {
  const used = new Set<ItemNotePreviousRow>();
  const keyOf = (productId?: number | null, variantId?: number | null) =>
    `${productId ?? 'null'}:${variantId ?? 'null'}`;

  // Kept rows are claimed first so a later line of the same product does not
  // take them.
  const keptRow = (index: number): ItemNotePreviousRow | undefined => {
    const kept = keptByIndex?.get(index) as ItemNotePreviousRow | undefined;
    return kept && previous.includes(kept) ? kept : undefined;
  };
  for (let i = 0; i < incoming.length; i++) {
    const kept = keptRow(i);
    if (kept) used.add(kept);
  }

  const sourceRow = (line: ItemNoteCarryOverLine, index: number) => {
    const kept = keptRow(index);
    if (kept) return kept;
    const key = keyOf(line.product_id, line.product_variant_id);
    const match = previous.find(
      (row) =>
        !used.has(row) &&
        row.cancelled_at == null &&
        keyOf(row.product_id, row.product_variant_id) === key,
    );
    if (match) used.add(match);
    return match;
  };

  return incoming.map((line, index) => {
    const source = sourceRow(line, index);
    if (line.notes === undefined || line.notes === null) {
      return source?.notes ?? null;
    }
    const raw = String(line.notes);
    const text = stripBookingMarker(raw) ?? '';
    // A client that already sends its marker keeps it; otherwise the
    // previous row's schedule marker survives the edit.
    const ownMarkers = bookingMarkersOf(raw);
    const markers = ownMarkers.length > 0 ? ownMarkers : bookingMarkersOf(source?.notes);
    return [text, ...markers].filter(Boolean).join(' ') || null;
  });
}
