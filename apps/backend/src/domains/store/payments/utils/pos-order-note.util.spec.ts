import {
  mergeOrderNote,
  ORDER_NOTE_MAX_LENGTH,
  resolvePosOrderNote,
} from './pos-order-note.util';

/**
 * Hotfix G — the POS cart note must reach `orders.notes` (KDS, comanda,
 * production) even when the payload only sends it as `internal_notes`.
 */
describe('resolvePosOrderNote (hotfix G)', () => {
  it('uses `notes` when present', () => {
    expect(resolvePosOrderNote({ notes: ' Mesa junto a la ventana ', internal_notes: 'x' })).toBe(
      'Mesa junto a la ventana',
    );
  });

  it('falls back to the cart note sent as `internal_notes`', () => {
    expect(resolvePosOrderNote({ internal_notes: 'Sin cebolla\nTodo para llevar' })).toBe(
      'Sin cebolla\nTodo para llevar',
    );
    expect(resolvePosOrderNote({ notes: '   ', internal_notes: 'cart' })).toBe('cart');
  });

  it('returns undefined without any note so the column is left alone', () => {
    expect(resolvePosOrderNote({})).toBeUndefined();
    expect(resolvePosOrderNote({ notes: '', internal_notes: '  ' })).toBeUndefined();
  });
});

describe('mergeOrderNote (hotfix G)', () => {
  it('sets the note on an order without one', () => {
    expect(mergeOrderNote(null, ' Alergia al maní ')).toBe('Alergia al maní');
  });

  it('appends a different note without erasing the existing one', () => {
    expect(mergeOrderNote('Cumpleaños', 'Sin picante')).toBe('Cumpleaños\n\nSin picante');
  });

  it('does not duplicate a note already contained', () => {
    expect(mergeOrderNote('Cumpleaños\n\nSin picante', 'Sin picante')).toBeUndefined();
    expect(mergeOrderNote('Sin picante', 'Sin picante y sin sal')).toBe('Sin picante y sin sal');
  });

  it('leaves the order untouched when there is no new note', () => {
    expect(mergeOrderNote('Cumpleaños', '  ')).toBeUndefined();
    expect(mergeOrderNote('Cumpleaños', undefined)).toBeUndefined();
  });

  it('never exceeds the column length and keeps the new note whole', () => {
    const merged = mergeOrderNote('a'.repeat(480), 'Sin picante, alergia al maní, traer servilletas extra');
    expect(merged!.length).toBeLessThanOrEqual(ORDER_NOTE_MAX_LENGTH);
    expect(merged!.endsWith('\n\nSin picante, alergia al maní, traer servilletas extra')).toBe(true);
    expect(merged!.startsWith('aaaa')).toBe(true);
    expect(merged).toContain('…');
  });

  it('a new note of the full column length replaces the old one', () => {
    const next = 'b'.repeat(ORDER_NOTE_MAX_LENGTH);
    expect(mergeOrderNote('a'.repeat(100), next)).toBe(next);
  });
});
