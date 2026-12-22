import type { KitchenTicket, KitchenTicketStatus } from '../interfaces';
import { KDS_CLOSED_RECENT, pruneClosed } from './kds-closed-tickets.util';

/** QUI-1329 — qué se suelta de memoria y, sobre todo, qué nunca. */
describe('pruneClosed', () => {
  const ticket = (id: number, status: KitchenTicketStatus, kds_id = 1): KitchenTicket => ({
    id,
    kds_id,
    store_id: 10,
    order_id: id,
    status,
    fired_at: '2026-12-22T13:00:00Z',
    updated_at: new Date(Date.UTC(2026, 11, 22, 13, 0, id)).toISOString(),
    items: [],
  });
  const many = (from: number, n: number, status: KitchenTicketStatus, kds = 1) =>
    Array.from({ length: n }, (_, i) => ticket(from + i, status, kds));

  it('nunca suelta un pendiente, en preparación o listo, por muchos y viejos que sean', () => {
    const active = [
      ...many(1, 90, 'pending'),
      ...many(101, 90, 'in_preparation'),
      ...many(201, 90, 'ready'),
    ];
    const kept = pruneClosed([...active, ...many(1000, 200, 'delivered')], new Map());
    expect(kept.filter((t) => t.id < 1000)).toEqual(active);
    expect(kept.length).toBe(active.length + KDS_CLOSED_RECENT);
  });

  it('deja los cerrados más recientes de cada estación y estado', () => {
    const kept = pruneClosed(
      [...many(1, 30, 'delivered'), ...many(101, 5, 'delivered', 2), ...many(201, 25, 'cancelled')],
      new Map(),
    ).map((t) => t.id);
    expect(kept.filter((id) => id <= 30)).toEqual(Array.from({ length: 20 }, (_, i) => 11 + i));
    expect(kept.filter((id) => id > 100 && id < 200).length).toBe(5);
    expect(kept.filter((id) => id > 200).length).toBe(20);
  });

  it('«Ver más» amplía solo su columna', () => {
    const list = [...many(1, 60, 'delivered'), ...many(101, 60, 'cancelled')];
    const kept = pruneClosed(list, new Map([['1:delivered', 40]]));
    expect(kept.filter((t) => t.status === 'delivered').length).toBe(40);
    expect(kept.filter((t) => t.status === 'cancelled').length).toBe(20);
  });
});
