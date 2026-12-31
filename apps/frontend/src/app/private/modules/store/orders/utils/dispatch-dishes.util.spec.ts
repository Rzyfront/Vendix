import { HttpErrorResponse } from '@angular/common/http';
import type { Order } from '../interfaces/order.interface';
import {
  deliverDishesPolicy,
  dispatchBlockFromError,
  dispatchBlockFromOrder,
  dispatchDishesNotice,
} from './dispatch-dishes.util';

describe('dispatch-dishes.util — platos al despachar', () => {
  const dish = (id: number, product_name: string, status: string | null, over: object = {}) => ({
    id,
    product_name,
    quantity: 1,
    products: { product_type: 'prepared' },
    kitchen_ticket_items: status ? [{ status }] : [],
    ...over,
  });
  const order = (...order_items: object[]): Order =>
    ({ id: 1, order_number: 'ORD-1', order_items }) as unknown as Order;
  const pending = (dishes: object[]) =>
    new HttpErrorResponse({
      status: 422,
      error: {
        success: false,
        error_code: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
        message: 'Falta que la cocina marque listo: Sopa.',
        details: { dishes },
      },
    });

  it('sin elección se enciende solo en cocina física; la elección manda', () => {
    expect(deliverDishesPolicy({ restaurant: { kitchen_mode: 'physical' } })).toBe('all');
    expect(deliverDishesPolicy({ restaurant: { kitchen_mode: 'virtual' } })).toBe('off');
    expect(deliverDishesPolicy(null)).toBe('off');
    const chosen = (deliver_dishes_on_dispatch: boolean, kitchen_mode: string) =>
      deliverDishesPolicy({ dispatch: { deliver_dishes_on_dispatch }, restaurant: { kitchen_mode } });
    expect(chosen(true, 'virtual')).toBe('ready');
    expect(chosen(true, 'hybrid')).toBe('ready');
    expect(chosen(true, 'physical')).toBe('all');
    expect(chosen(false, 'physical')).toBe('off');
  });

  it('avisa cuántos platos se entregarán y si sale el tiquete', () => {
    const dishes = order(
      dish(1, 'Arroz', 'ready', { quantity: 2 }),
      dish(2, 'Sopa', 'ready'),
      dish(3, 'Jugo', 'delivered'),
    );
    expect(dispatchDishesNotice(dishes, 'ready', true)).toBe(
      'Los 3 platos listos se marcarán como entregados y se imprimirá el tiquete.',
    );
    expect(dispatchDishesNotice(dishes, 'all', false)).toBe('Los platos quedarán como entregados.');
    expect(dispatchDishesNotice(dishes, 'off', true)).toBe('');
    expect(dispatchDishesNotice(order(dish(1, 'Sopa', 'pending')), 'ready', true)).toBe('');
  });

  it('no cuenta lo reembolsado', () => {
    const dishes = order(
      dish(1, 'Arroz', 'ready', { quantity: 2, refunded_qty: 1 }),
      dish(2, 'Sopa', 'ready'),
      dish(3, 'Jugo', 'ready', { refunded_qty: 1 }),
    );
    expect(dispatchDishesNotice(dishes, 'ready', false)).toBe(
      'Los 2 platos listos se marcarán como entregados.',
    );
    const refunded = order(dish(1, 'Jugo', 'ready', { refunded_qty: 1 }));
    expect(dispatchDishesNotice(refunded, 'ready', true)).toBe('');
    expect(dispatchDishesNotice(refunded, 'all', true)).toBe('');
  });

  it('el rechazo del servidor lista los platos listos y los que faltan', () => {
    const dishes = order(dish(1, 'Arroz', 'ready'), dish(2, 'Sopa', 'in_preparation'));
    const error = pending([{ order_item_id: 2, name: 'Sopa', status: 'in_preparation' }]);
    expect(dispatchBlockFromError(error, dishes, 'ready')).toEqual({
      orderNumber: 'ORD-1',
      dishes: [
        { label: '1 × Arroz', status: 'Listo', ready: true },
        { label: '1 × Sopa', status: 'En preparación', ready: false },
      ],
      message: 'Falta que la cocina marque listo: Sopa.',
    });
  });

  it('el mensaje sale de los platos, no del texto del servidor', () => {
    const error = pending([{ order_item_id: 3, name: 'Postre', status: 'not_sent' }]);
    expect(dispatchBlockFromError(error, null, 'ready')!.message).toBe(
      'Falta enviar a cocina: Postre.',
    );
  });

  it('con el ajuste apagado, sin platos o con otro error se avisa como siempre', () => {
    const error = pending([{ order_item_id: 2, name: 'Sopa', status: 'pending' }]);
    expect(dispatchBlockFromError(error, null, 'off')).toBeNull();
    expect(dispatchBlockFromError(pending([]), null, 'ready')).toBeNull();
    expect(dispatchBlockFromError(new Error('sin red'), null, 'ready')).toBeNull();
    expect(dispatchBlockFromError(error, null, 'ready')!.dishes).toEqual([
      { label: 'Sopa', status: 'Pendiente', ready: false },
    ]);
  });

  it('la orden cargada anticipa el mismo bloqueo', () => {
    const waiting = order(
      dish(1, 'Arroz', 'ready'),
      dish(2, 'Sopa', 'pending'),
      dish(3, 'Postre', null),
      dish(4, 'Gaseosa', null, { products: { product_type: 'physical' } }),
      dish(5, 'Anulado', 'pending', { cancelled_at: '2026-12-30' }),
    );
    expect(dispatchBlockFromOrder(waiting, 'ready', true)!.message).toBe(
      'Falta que la cocina marque listo: Sopa. Falta enviar a cocina: Postre.',
    );
    // Cocina física: lo enviado se entrega; lo que nunca fue a cocina, no.
    expect(dispatchBlockFromOrder(waiting, 'all', true)!.message).toBe(
      'Falta enviar a cocina: Postre.',
    );
    expect(dispatchBlockFromOrder(order(dish(1, 'Arroz', 'ready')), 'ready', true)).toBeNull();
    expect(dispatchBlockFromOrder(waiting, 'off', true)).toBeNull();
  });
});
