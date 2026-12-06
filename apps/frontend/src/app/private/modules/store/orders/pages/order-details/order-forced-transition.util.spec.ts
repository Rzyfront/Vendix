import { forcedTransitionTooltip } from './order-forced-transition.util';
import type { OrderForcedTransition } from '../../interfaces/order.interface';

describe('forcedTransitionTooltip (QUI-578)', () => {
  const label = (s: string) => ({ processing: 'Procesando', shipped: 'Enviada' })[s] ?? s;
  const date = (iso: string) => `D(${iso})`;
  const trace = (over: Partial<OrderForcedTransition> = {}): OrderForcedTransition => ({
    from: 'processing',
    to: 'shipped',
    forced: true,
    reason: 'Transición manual desde la gestión de órdenes',
    user_id: 42,
    user_name: 'Ana Lopez',
    at: '2026-07-30T10:00:00.000Z',
    ...over,
  });

  it('describe la forzada con estados, autor, fecha y motivo', () => {
    expect(forcedTransitionTooltip(trace(), label, date)).toBe(
      'Cambio manual de «Procesando» a «Enviada» fuera del flujo normal · Por: Ana Lopez · ' +
        'Fecha: D(2026-07-30T10:00:00.000Z) · Motivo: Transición manual desde la gestión de órdenes',
    );
  });

  it('no muestra nada sin traza ni para una transición legal (forced=false)', () => {
    expect(forcedTransitionTooltip(null, label, date)).toBeNull();
    expect(forcedTransitionTooltip(undefined, label, date)).toBeNull();
    expect(forcedTransitionTooltip(trace({ forced: false }), label, date)).toBeNull();
  });

  it('cae al id del usuario y omite fecha y motivo ausentes', () => {
    expect(
      forcedTransitionTooltip(trace({ user_name: null, reason: null, at: null }), label, date),
    ).toBe('Cambio manual de «Procesando» a «Enviada» fuera del flujo normal · Por: usuario #42');
  });
});
