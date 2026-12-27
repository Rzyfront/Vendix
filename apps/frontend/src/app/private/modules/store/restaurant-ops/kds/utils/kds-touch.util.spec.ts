import type { KitchenTicket, KitchenTicketItem } from '../interfaces';
import { applyTouch, KdsTouch } from './kds-touch.util';

/** QUI-1396 — lo que se ve al tocar es lo mismo que el servidor va a responder. */
describe('applyTouch', () => {
  const AT = '2026-12-25T12:00:00.000Z';

  const line = (
    id: number,
    status: KitchenTicketItem['status'],
    is_delivery_only = false,
  ): KitchenTicketItem => ({
    id,
    kitchen_ticket_id: 1,
    order_item_id: id + 10,
    product_id: 300 + id,
    quantity: 1,
    status,
    is_delivery_only,
  });
  const ticket = (status: KitchenTicket['status'], items: KitchenTicketItem[]): KitchenTicket => ({
    id: 1,
    store_id: 10,
    order_id: 2,
    status,
    fired_at: AT,
    items,
  });
  const after = (current: KitchenTicket, touch: KdsTouch) => {
    const result = applyTouch(current, { ticketId: 1, touch, at: AT });
    return [result.status, ...(result.items ?? []).map((it) => it.status)];
  };
  const mark = (itemId: number, ready = true): KdsTouch => ({ kind: 'item', itemId, ready });

  it('«Iniciar» pone a preparar los platos y deja la bebida esperando su «Listo»', () => {
    const current = ticket('pending', [line(1, 'pending'), line(2, 'pending', true), line(3, 'cancelled')]);
    expect(after(current, { kind: 'start' })).toEqual([
      'in_preparation', 'in_preparation', 'pending', 'cancelled',
    ]);
  });

  it('«Listo» deja listo todo lo vivo, sin revivir lo cancelado ni lo entregado', () => {
    const current = ticket('in_preparation', [
      line(1, 'in_preparation'), line(2, 'pending', true), line(3, 'cancelled'), line(4, 'delivered'),
    ]);
    expect(after(current, { kind: 'ready' })).toEqual(['ready', 'ready', 'ready', 'cancelled', 'delivered']);
    expect(applyTouch(current, { ticketId: 1, touch: { kind: 'ready' }, at: AT }).ready_at).toBe(AT);
  });

  it('un plato: solo ese; el primero inicia el ticket y el último lo deja listo', () => {
    const pending = ticket('pending', [line(1, 'pending'), line(2, 'pending')]);
    expect(after(pending, mark(1))).toEqual(['in_preparation', 'ready', 'in_preparation']);
    const last = ticket('in_preparation', [line(1, 'ready'), line(2, 'in_preparation')]);
    expect(after(last, mark(2))).toEqual(['ready', 'ready', 'ready']);
  });

  it('una bebida no inicia el ticket', () => {
    const mixed = ticket('pending', [line(1, 'pending'), line(2, 'pending', true)]);
    expect(after(mixed, mark(2))).toEqual(['pending', 'pending', 'ready']);
  });

  it('desmarcar devuelve el plato a preparación y la bebida a pendiente', () => {
    const dishes = ticket('ready', [line(1, 'ready'), line(2, 'ready')]);
    expect(after(dishes, mark(1, false))).toEqual(['in_preparation', 'in_preparation', 'ready']);
    const bar = ticket('ready', [line(1, 'ready', true), line(2, 'ready', true)]);
    expect(after(bar, mark(1, false))).toEqual(['pending', 'pending', 'ready']);
  });

  it('sobre un ticket que ya cambió no hace nada, y nunca altera el confirmado', () => {
    for (const status of ['ready', 'delivered', 'cancelled'] as const) {
      const closed = ticket(status, [line(1, status)]);
      for (const touch of [{ kind: 'start' }, { kind: 'ready' }, mark(1)] as KdsTouch[]) {
        expect(applyTouch(closed, { ticketId: 1, touch, at: AT })).toBe(closed);
      }
    }
    const current = ticket('pending', [line(1, 'pending')]);
    applyTouch(current, { ticketId: 1, touch: { kind: 'ready' }, at: AT });
    expect(current).toEqual(ticket('pending', [line(1, 'pending')]));
  });
});
