import { carryOverItemNotes } from './carry-over-item-notes.util';

/**
 * Hotfix G — saving an order (`PUT /items`, `PUT /editor`) recreates every
 * line; the kitchen note of each line must survive unless a new one is sent.
 */
describe('carryOverItemNotes (hotfix G)', () => {
  const LONG = 'sin-espacios-' + 'x'.repeat(300);
  const prev = (product_id: number | null, notes: string | null, product_variant_id: number | null = null) => ({
    product_id,
    product_variant_id,
    notes,
  });

  it('a line without `notes` keeps the previous note of the same product', () => {
    const previous = [prev(1, 'Sin cebolla\nBien cocido'), prev(2, LONG)];
    expect(
      carryOverItemNotes([{ product_id: 2 }, { product_id: 1 }], previous),
    ).toEqual([LONG, 'Sin cebolla\nBien cocido']);
  });

  it('an explicit note wins and is trimmed; a blank one clears it', () => {
    const previous = [prev(1, 'vieja'), prev(2, 'otra')];
    expect(
      carryOverItemNotes(
        [
          { product_id: 1, notes: '  nueva\nlinea  ' },
          { product_id: 2, notes: '   ' },
        ],
        previous,
      ),
    ).toEqual(['nueva\nlinea', null]);
  });

  it('two lines of the same product take each previous note once, in order', () => {
    const previous = [prev(1, 'primera'), prev(1, 'segunda')];
    expect(
      carryOverItemNotes([{ product_id: 1 }, { product_id: 1 }, { product_id: 1 }], previous),
    ).toEqual(['primera', 'segunda', null]);
  });

  it('matches by variant too', () => {
    const previous = [prev(1, 'variante 7', 7), prev(1, 'base')];
    expect(
      carryOverItemNotes(
        [{ product_id: 1, product_variant_id: null }, { product_id: 1, product_variant_id: 7 }],
        previous,
      ),
    ).toEqual(['base', 'variante 7']);
  });

  it('a line matched as unchanged keeps exactly its own row note', () => {
    const a = prev(1, 'de la fila A');
    const b = prev(1, 'de la fila B');
    const kept = new Map<number, unknown>([[0, b]]);
    expect(
      carryOverItemNotes([{ product_id: 1 }, { product_id: 1 }], [a, b], kept),
    ).toEqual(['de la fila B', 'de la fila A']);
  });

  it('a cancelled previous line never lends its note', () => {
    expect(
      carryOverItemNotes(
        [{ product_id: 1 }],
        [{ product_id: 1, product_variant_id: null, notes: 'sin azúcar', cancelled_at: new Date() }],
      ),
    ).toEqual([null]);
  });

  it('a new product never inherits a note', () => {
    expect(carryOverItemNotes([{ product_id: 9 }], [prev(1, 'x')])).toEqual([null]);
  });

  describe('booking schedule markers (QUI-1152)', () => {
    const MARKER = '[BOOKING:{"booking_id":7,"notes":"a}]b"}]';

    it('clearing the note ("") keeps only the previous schedule marker', () => {
      expect(
        carryOverItemNotes([{ product_id: 1, notes: '' }], [prev(1, `Sin cebolla ${MARKER}`)]),
      ).toEqual([MARKER]);
    });

    it('editing the note keeps the previous schedule marker', () => {
      expect(
        carryOverItemNotes([{ product_id: 1, notes: 'Poca sal' }], [prev(1, `Sin sal ${MARKER}`)]),
      ).toEqual([`Poca sal ${MARKER}`]);
    });

    it('a marker the request already carries is kept as sent', () => {
      const own = '[BOOKING:{"booking_id":9}]';
      expect(
        carryOverItemNotes([{ product_id: 1, notes: `Hola ${own}` }], [prev(1, `x ${MARKER}`)]),
      ).toEqual([`Hola ${own}`]);
    });

    it('clearing a note without marker leaves null', () => {
      expect(carryOverItemNotes([{ product_id: 1, notes: '' }], [prev(1, 'Sin cebolla')])).toEqual([
        null,
      ]);
    });
  });
});
