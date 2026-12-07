import { DispatchNote } from '../interfaces/dispatch-note.interface';

/**
 * QUI-1127 fase 2 — a $0 replacement of a partial-delivery return. Annexed to
 * the original order (default destination) it is listed in that order's
 * detail for traceability only: it never changes the order totals, payments,
 * state or its dispatch ticket (courier, dispatch time).
 */
export function isReplacementNote(
  note: Pick<DispatchNote, 'reason' | 'related_dispatch_id'> | null | undefined,
): boolean {
  return note?.reason === 'replacement_shipment' && note.related_dispatch_id != null;
}

/** The order's own remisiones: annexed replacements left out. */
export function ownDispatchNotes<T extends Pick<DispatchNote, 'reason' | 'related_dispatch_id'>>(
  notes: readonly T[],
): T[] {
  return notes.filter((n) => !isReplacementNote(n));
}
