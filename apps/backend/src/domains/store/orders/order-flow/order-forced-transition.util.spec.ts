import { getOrderForcedTransition } from './order-forced-transition.util';

describe('getOrderForcedTransition (QUI-578)', () => {
  const notesWith = (forced_transition: unknown, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ notes: 'nota', _flow_metadata: { shipped_at: 'x', forced_transition, ...extra } });

  it('expone la traza tipada que escribe forceOrderState', () => {
    const notes = notesWith({
      from: 'processing',
      to: 'shipped',
      forced: true,
      reason: 'Transición manual desde la gestión de órdenes',
      user_id: 42,
      at: '2026-07-30T10:00:00.000Z',
    });

    expect(getOrderForcedTransition(notes)).toEqual({
      from: 'processing',
      to: 'shipped',
      forced: true,
      reason: 'Transición manual desde la gestión de órdenes',
      user_id: 42,
      at: '2026-07-30T10:00:00.000Z',
    });
  });

  it('conserva forced=false de una transición legal por el carril forzado', () => {
    const result = getOrderForcedTransition(
      notesWith({ from: 'created', to: 'processing', forced: false, reason: 'r', user_id: null, at: '2026-07-30T10:00:00.000Z' }),
    );
    expect(result).toEqual(expect.objectContaining({ forced: false, user_id: null }));
  });

  it.each([
    ['notas vacías', null],
    ['cadena vacía', ''],
    ['nota en texto plano', 'Cliente pidió factura a nombre de la empresa'],
    ['metadata sin forzada', JSON.stringify({ _flow_metadata: { delivered_at: 'x' } })],
    ['traza incompleta', notesWith({ forced: true })],
  ])('devuelve null con %s', (_label, notes) => {
    expect(getOrderForcedTransition(notes as string | null)).toBeNull();
  });

  it('normaliza motivo en blanco y user_id no numérico a null', () => {
    const result = getOrderForcedTransition(
      notesWith({ from: 'a', to: 'b', forced: 'yes', reason: '  ', user_id: 'abc' }),
    );
    expect(result).toEqual({ from: 'a', to: 'b', forced: false, reason: null, user_id: null, at: null });
  });
});
