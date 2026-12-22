import type { KitchenTicket } from '../interfaces';
import { closedTimes, formatDuration, isCounting, secondsBetween } from './kds-ticket-times.util';

/** QUI-1329 — el conteo se detiene y los tiempos salen de las horas del servidor. */
describe('kds-ticket-times', () => {
  const ticket = (over: Partial<KitchenTicket>): KitchenTicket => ({
    id: 1,
    store_id: 10,
    order_id: 2,
    status: 'ready',
    fired_at: '2026-12-22T13:00:00Z',
    items: [],
    ...over,
  });
  const summary = (t: KitchenTicket) => closedTimes(t).map((x) => [x.key, formatDuration(x.seconds)]);
  const ready_at = '2026-12-22T13:12:30Z';

  it('solo cuenta mientras se cocina', () => {
    expect((['pending', 'in_preparation'] as const).every(isCounting)).toBeTrue();
    expect((['ready', 'delivered', 'cancelled'] as const).some(isCounting)).toBeFalse();
    expect(closedTimes(ticket({ status: 'pending' }))).toEqual([]);
  });

  it('listo guarda la preparación; entregado suma la entrega', () => {
    expect(summary(ticket({ ready_at }))).toEqual([['preparation', '12:30']]);
    expect(
      summary(ticket({ status: 'delivered', ready_at, delivered_at: '2026-12-22T13:16:35Z' })),
    ).toEqual([['preparation', '12:30'], ['delivery', '04:05']]);
  });

  it('un ticket viejo sin horas muestra «—», no un tiempo inventado', () => {
    expect(summary(ticket({ status: 'delivered' }))).toEqual([['preparation', '—'], ['delivery', '—']]);
    expect(summary(ticket({ status: 'cancelled' }))).toEqual([['cancelled', '—']]);
  });

  it('cancelado muestra cuánto duró y, si alcanzó a estar listo, su preparación', () => {
    const cancelled_at = '2026-12-22T13:20:00Z';
    expect(summary(ticket({ status: 'cancelled', cancelled_at }))).toEqual([['cancelled', '20:00']]);
    expect(summary(ticket({ status: 'cancelled', cancelled_at, ready_at }))).toEqual([
      ['preparation', '12:30'],
      ['cancelled', '20:00'],
    ]);
  });

  it('un ticket de solo «Por entregar» no muestra preparación', () => {
    const items = [
      { id: 1, kitchen_ticket_id: 1, order_item_id: 1, product_id: 1, quantity: 1, status: 'ready', is_delivery_only: true },
    ] as KitchenTicket['items'];
    expect(summary(ticket({ status: 'delivered', ready_at, delivered_at: ready_at, items }))).toEqual([
      ['delivery', '00:00'],
    ]);
  });

  it('horas al revés o ilegibles son «sin dato»', () => {
    expect(secondsBetween(ready_at, '2026-12-22T13:00:00Z')).toBeNull();
    expect(secondsBetween('x', ready_at)).toBeNull();
  });
});
