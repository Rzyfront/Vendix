import {
  OrderLineBookingsService,
  matchLineBookingsToOrderItems,
} from './order-line-bookings.service';
import { VendixHttpException, ErrorCodes } from '../../../common/errors';

/**
 * QUI-1089 — the POS schedules in the cart and the bookings are born with the
 * order, inside its transaction. These specs use an in-memory store whose
 * `$transaction` only commits when the callback resolves, like Prisma.
 */
type Row = Record<string, any>;

function memoryDb(products: Row[], bookings: Row[] = []) {
  const state = { orders: [] as Row[], bookings: [...bookings], allocations: [] as Row[] };
  let nextId = 100;
  const clientFor = (s: typeof state) => ({
    orders: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: nextId++, ...data };
        s.orders.push(row);
        return row;
      }),
    },
    products: {
      findFirst: jest.fn(async ({ where }: any) =>
        products.find((p) => p.id === where.id && p.store_id === where.store_id) ?? null,
      ),
    },
    bookings: {
      findFirst: jest.fn(async ({ where }: any) => {
        if (where.booking_number) {
          const rows = s.bookings
            .filter((b) => b.store_id === where.store_id && String(b.booking_number).startsWith(where.booking_number.startsWith))
            .sort((a, b) => String(b.booking_number).localeCompare(String(a.booking_number)));
          return rows[0] ?? null;
        }
        return (
          s.bookings.find(
            (b) =>
              b.store_id === where.store_id &&
              b.provider_id === where.provider_id &&
              new Date(b.date).getTime() === where.date.getTime() &&
              where.status.in.includes(b.status) &&
              b.start_time < where.start_time.lt &&
              b.end_time > where.end_time.gt,
          ) ?? null
        );
      }),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: nextId++, ...data };
        s.bookings.push(row);
        return { id: row.id };
      }),
    },
  });
  const db = {
    state,
    async $transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const draft = {
        orders: [...state.orders],
        bookings: [...state.bookings],
        allocations: [...state.allocations],
      };
      const result = await fn(clientFor(draft));
      Object.assign(state, draft);
      return result;
    },
  };
  return db;
}

const STORE = 3;
const products = [
  { id: 10, store_id: STORE, requires_station: true },
  { id: 20, store_id: STORE, requires_station: false },
];

function build(allocate?: jest.Mock) {
  const coordinator = {
    allocateBooking: allocate ?? jest.fn().mockResolvedValue({ id: 1 }),
  };
  const service = new OrderLineBookingsService(coordinator as any);
  return { service, coordinator };
}

const stationLine = {
  orderItemId: 1,
  productId: 10,
  productVariantId: null,
  booking: { station_id: 7, provider_id: 4, date: '2030-01-10', start_time: '10:00', end_time: '11:00' },
};
const plainLine = {
  orderItemId: 2,
  productId: 20,
  productVariantId: null,
  booking: { provider_id: 5, date: '2030-01-10', start_time: '12:00', end_time: '13:00' },
};

describe('OrderLineBookingsService (QUI-1089)', () => {
  it('crea las dos reservas (una con estación) ligadas a la orden y a sus líneas', async () => {
    const db = memoryDb(products);
    const { service, coordinator } = build();

    const ids = await db.$transaction(async (tx) => {
      const order = await tx.orders.create({ data: { store_id: STORE } });
      return service.createForOrder(tx, {
        storeId: STORE,
        orderId: order.id,
        customerId: 9,
        lines: [stationLine, plainLine],
      });
    });

    expect(ids).toHaveLength(2);
    expect(db.state.orders).toHaveLength(1);
    expect(db.state.bookings).toEqual([
      expect.objectContaining({ product_id: 10, order_id: db.state.orders[0].id, cart_item_id: 'oi-1', channel: 'pos', status: 'confirmed', booking_number: 'BKG-20300110-0001' }),
      expect.objectContaining({ product_id: 20, order_id: db.state.orders[0].id, cart_item_id: 'oi-2', booking_number: 'BKG-20300110-0002' }),
    ]);
    expect(coordinator.allocateBooking).toHaveBeenCalledTimes(1);
    expect(coordinator.allocateBooking).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ storeId: STORE, productId: 10, stationId: 7, date: '2030-01-10', startTime: '10:00', endTime: '11:00' }),
    );
  });

  it('todo o nada: si la estación se tomó, no queda la orden ni ninguna reserva', async () => {
    const db = memoryDb(products);
    const taken = jest.fn().mockRejectedValue(new VendixHttpException(ErrorCodes.STATION_008));
    const { service } = build(taken);

    await expect(
      db.$transaction(async (tx) => {
        const order = await tx.orders.create({ data: { store_id: STORE } });
        return service.createForOrder(tx, {
          storeId: STORE,
          orderId: order.id,
          customerId: 9,
          lines: [plainLine, stationLine],
        });
      }),
    ).rejects.toMatchObject({ errorCode: 'STATION_008' });

    expect(db.state.orders).toHaveLength(0);
    expect(db.state.bookings).toHaveLength(0);
  });

  it('rechaza con mensaje claro si el profesional ya tiene una cita en ese horario', async () => {
    const db = memoryDb(products, [
      { id: 1, store_id: STORE, provider_id: 5, date: new Date('2030-01-10'), start_time: '12:30', end_time: '13:30', status: 'confirmed', booking_number: 'BKG-20300110-0001' },
    ]);
    const { service } = build();

    await expect(
      db.$transaction((tx) =>
        service.createForOrder(tx, { storeId: STORE, orderId: 1, customerId: 9, lines: [plainLine] }),
      ),
    ).rejects.toMatchObject({ errorCode: 'POS_BOOKING_SLOT_TAKEN' });
    expect(db.state.bookings).toHaveLength(1);
  });

  it('un servicio con estación sin estación elegida no se agenda', async () => {
    const db = memoryDb(products);
    const { service } = build();
    await expect(
      db.$transaction((tx) =>
        service.createForOrder(tx, {
          storeId: STORE,
          orderId: 1,
          customerId: 9,
          lines: [{ ...stationLine, booking: { ...stationLine.booking, station_id: undefined } }],
        }),
      ),
    ).rejects.toMatchObject({ errorCode: 'STATION_012' });
  });

  it('agendar exige cliente y fecha/hora completas', async () => {
    const { service } = build();
    expect(() => service.assertCustomer(null, true)).toThrow(
      expect.objectContaining({ errorCode: 'POS_BOOKING_REQUIRES_CUSTOMER' }),
    );
    expect(() => service.assertCustomer(null, false)).not.toThrow();
    expect(() => service.assertBlock({ date: '2030-01-10', start_time: '10:00' }, 10)).toThrow(
      expect.objectContaining({ errorCode: 'POS_BOOKING_INVALID' }),
    );
  });

  it('empareja dos servicios iguales con dos líneas distintas de la orden', () => {
    const lines = [
      { product_id: 10, product_variant_id: null, booking: { date: '2030-01-10', start_time: '10:00', end_time: '11:00' } },
      { product_id: 30, product_variant_id: null },
      { product_id: 10, product_variant_id: null, booking: { date: '2030-01-10', start_time: '11:00', end_time: '12:00' } },
    ];
    const rows = [
      { id: 52, product_id: 10, product_variant_id: null },
      { id: 50, product_id: 10, product_variant_id: null },
      { id: 51, product_id: 30, product_variant_id: null },
    ];
    expect(matchLineBookingsToOrderItems(lines, rows).map((l) => [l.orderItemId, l.booking.start_time])).toEqual([
      [50, '10:00'],
      [52, '11:00'],
    ]);
  });

  it('una línea agendada sin fila en la orden se rechaza', () => {
    expect(() =>
      matchLineBookingsToOrderItems(
        [{ product_id: 10, booking: { date: '2030-01-10', start_time: '10:00', end_time: '11:00' } }],
        [],
      ),
    ).toThrow(expect.objectContaining({ errorCode: 'POS_BOOKING_INVALID' }));
  });
});
