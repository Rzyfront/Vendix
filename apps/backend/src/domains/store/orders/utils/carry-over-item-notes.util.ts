/**
 * Hotfix G — "todas las notas por ítem llegan al KDS".
 *
 * `PUT /orders/:id/items` and `PUT /orders/:id/editor` delete every line and
 * recreate it. They used to recreate the lines without `notes`, so saving an
 * order (or adopting it in the POS) silently erased each item's kitchen note
 * and the KDS, the comanda and production never saw it again.
 *
 * Rule per incoming line:
 * - the request sends `notes` (string, even empty) → that value wins
 *   (trimmed; blank clears the note);
 * - the request omits `notes` → the line keeps the note of the previous row
 *   of the same product + variant (first unused one, in order), so an edit
 *   that only changes quantities or prices never loses the note.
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
  // take their note.
  const keptRow = (index: number): ItemNotePreviousRow | undefined => {
    const kept = keptByIndex?.get(index) as ItemNotePreviousRow | undefined;
    return kept && previous.includes(kept) ? kept : undefined;
  };
  for (let i = 0; i < incoming.length; i++) {
    const kept = keptRow(i);
    if (kept) used.add(kept);
  }

  return incoming.map((line, index) => {
    if (line.notes !== undefined && line.notes !== null) {
      const explicit = String(line.notes).trim();
      return explicit.length > 0 ? explicit : null;
    }
    const kept = keptRow(index);
    if (kept) return kept.notes ?? null;
    const key = keyOf(line.product_id, line.product_variant_id);
    const match = previous.find(
      (row) => !used.has(row) && keyOf(row.product_id, row.product_variant_id) === key,
    );
    if (!match) return null;
    used.add(match);
    return match.notes ?? null;
  });
}
