import { isReplacementNote, ownDispatchNotes } from './return-replacement.util';

describe('reposición anexada en el detalle de la orden (QUI-1127 fase 2)', () => {
  const sale = { id: 1, reason: 'sale' as const, related_dispatch_id: null, courier_name: 'Ana' };
  const replacement = {
    id: 2,
    reason: 'replacement_shipment' as const,
    related_dispatch_id: 20,
    courier_name: 'Luis',
  };

  it('reconoce la reposición de una devolución', () => {
    expect(isReplacementNote(replacement)).toBeTrue();
    expect(isReplacementNote(sale)).toBeFalse();
    expect(isReplacementNote({ ...replacement, related_dispatch_id: null })).toBeFalse();
    expect(isReplacementNote(null)).toBeFalse();
  });

  it('el tiquete de despacho de la orden solo mira sus propias remisiones', () => {
    expect(ownDispatchNotes([replacement, sale]).map((n) => n.courier_name)).toEqual(['Ana']);
  });
});
