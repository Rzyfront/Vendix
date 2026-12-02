import { signal } from '@angular/core';
import {
  applyAdoptedStationBooking,
  collectBookingBlocksToFire,
  rekeyBookingBlocks,
} from './station-booking-blocks.util';

const line = (id: string, productId: number, booking?: Record<string, any>) =>
  ({
    id,
    product: { id: String(productId), name: `Producto ${productId}` },
    quantity: 1,
    booking,
  }) as any;

const masaje = { date: '2026-12-03', start_time: '10:00', end_time: '11:00', provider_id: 8 };
const stationBooking = {
  booking_id: 41,
  date: '2026-12-02',
  start_time: '09:00',
  end_time: '09:30',
};
const orderPending = {
  id: 41,
  booking_number: 'BK41',
  product_id: 968,
  product_name: 'Cambio de aceite',
  customer_id: 99,
  date: '2026-12-02',
  start_time: '09:00',
  end_time: '09:30',
};

describe('collectBookingBlocksToFire (QUI-649)', () => {
  // P1-1: cobro de una orden adoptada con servicio con estación.
  it('no reenvía la reserva que ya pertenece a la orden cobrada, aunque la línea no traiga estación', () => {
    const state = {
      linkedOrderId: 700,
      items: [line('1', 968, stationBooking)],
      pendingBookings: [orderPending],
    };
    expect(collectBookingBlocksToFire(new Map(), state, 700)).toEqual([]);
  });

  it('mantiene el reagendamiento de una reserva de la orden (otro horario)', () => {
    const state = {
      linkedOrderId: 700,
      items: [line('1', 968, { ...stationBooking, start_time: '11:00' })],
      pendingBookings: [orderPending],
    };
    const blocks = collectBookingBlocksToFire(null, state, 700);
    expect(blocks.map((b) => [b.booking_id, b.start_time])).toEqual([[41, '11:00']]);
  });

  it('sigue sin reenviar reservas con estación ya guardadas', () => {
    const state = {
      linkedOrderId: null,
      items: [line('1', 968, { ...stationBooking, station_id: 3 })],
      pendingBookings: [],
    };
    expect(collectBookingBlocksToFire(null, state, 900)).toEqual([]);
  });

  // P1-2: mapa con el id viejo + línea nueva con la misma agenda.
  it('no duplica la reserva de un servicio sin estación cuyo bloque quedó con el id de línea viejo', () => {
    const state = {
      linkedOrderId: 700,
      items: [line('1', 968, stationBooking), line('2', 5, masaje)],
      pendingBookings: [orderPending],
    };
    const blocks = new Map([['old-svc', { ...masaje, product_id: 5, cart_item_id: 'old-svc' }]]);
    const fired = collectBookingBlocksToFire(blocks, state, 700);
    expect(fired.length).toBe(1);
    expect(fired[0].product_id).toBe(5);
    expect(fired[0].date).toBe('2026-12-03');
  });

  it('dos líneas del mismo servicio al mismo horario siguen siendo dos reservas', () => {
    const state = {
      linkedOrderId: null,
      items: [line('a', 5, masaje), line('b', 5, masaje)],
      pendingBookings: [],
    };
    const blocks = new Map([['a', { ...masaje, product_id: 5, cart_item_id: 'a' }]]);
    expect(collectBookingBlocksToFire(blocks, state, 900).length).toBe(2);
  });
});

describe('rekeyBookingBlocks (QUI-649 P1-2)', () => {
  it('mueve el bloque a la línea nueva con la misma agenda y descarta los que ya no tienen línea', () => {
    const blocks = new Map<string, any>([
      ['old-svc', { ...masaje, product_id: 5, cart_item_id: 'cart-old-svc' }],
      ['gone', { date: '2026-12-09', start_time: '08:00', product_id: 7 }],
    ]);
    const next = rekeyBookingBlocks(blocks, [line('1', 968, stationBooking), line('2', 5, masaje)]);
    expect([...next.keys()]).toEqual(['2']);
    expect(next.get('2')?.['cart_item_id']).toBe('cart-2');
  });

  it('deja intactos los bloques cuya línea sigue en el carrito', () => {
    const block = { ...masaje, product_id: 5 };
    const next = rekeyBookingBlocks(new Map([['a', block]]), [line('a', 5, masaje)]);
    expect(next.get('a')).toBe(block);
  });
});

describe('applyAdoptedStationBooking (QUI-649 P3-3)', () => {
  it('quita la línea agendada, rearma el mapa, lo emite y avisa al cajero', () => {
    const blocks = signal(
      new Map<string, any>([
        ['svc', { ...stationBooking, product_id: 968 }],
        ['old-masaje', { ...masaje, product_id: 5 }],
      ]),
    );
    const emit = jasmine.createSpy('emit');
    const toast = { warning: jasmine.createSpy('warning') };
    applyAdoptedStationBooking({
      adopted: { items: [line('1', 968, stationBooking), line('2', 5, masaje)] },
      warnings: ['La nota del carrito no pasó a la orden #ORD700.'],
      replacedItemId: 'svc',
      blocks,
      emit,
      toast,
    });
    expect([...blocks().keys()]).toEqual(['2']);
    expect(emit).toHaveBeenCalledOnceWith(blocks());
    expect(toast.warning).toHaveBeenCalledOnceWith(
      'La nota del carrito no pasó a la orden #ORD700.',
      'Revisa antes de cobrar',
      12000,
    );
  });

  it('sin avisos no muestra toast', () => {
    const toast = { warning: jasmine.createSpy('warning') };
    applyAdoptedStationBooking({
      adopted: { items: [] },
      warnings: [],
      replacedItemId: 'svc',
      blocks: signal(new Map()),
      emit: () => undefined,
      toast,
    });
    expect(toast.warning).not.toHaveBeenCalled();
  });
});
