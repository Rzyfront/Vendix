import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  OrderLineBookingsService,
  matchLineBookingsToOrderItems,
  pairLinesToOrderItems,
} from './order-line-bookings.service';
import { VendixHttpException, ErrorCodes } from '../../../common/errors';
import { planEndDate } from './service-plans/service-plan-pricing.util';
import { ReservationDepositsService } from './reservation-deposits.service';
import { ServiceDepositsService } from '../service-deposits/service-deposits.service';
import { RequestContextService } from '@common/context/request-context.service';

/**
 * QUI-1089 — the POS schedules in the cart and the bookings are born with the
 * order, inside its transaction. These specs use an in-memory store whose
 * `$transaction` only commits when the callback resolves, like Prisma.
 */
// The deposit services are loaded on demand by the service under test; only their tokens matter here.
jest.mock('./reservation-deposits.service', () => ({ ReservationDepositsService: class ReservationDepositsService {} }));
jest.mock('../service-deposits/service-deposits.service', () => ({ ServiceDepositsService: class ServiceDepositsService {} }));

type Row = Record<string, any>;

const dayOf = (value: Date | string) =>
  (typeof value === 'string' ? value : value.toISOString()).slice(0, 10);

function memoryDb(opts: {
  products: Row[];
  bookings?: Row[];
  providerServices?: Row[];
  variants?: Row[];
  allocations?: Row[];
  deposits?: Row[];
  departures?: Row[];
  /** QUI-1166: station charge rules, the order lines (rental gross) and the payments already on the order. */
  stations?: Row[];
  items?: Row[];
  payments?: Row[];
}) {
  const state = {
    orders: [] as Row[],
    departures: (opts.departures ?? []).map((d) => ({ ...d })),
    bookings: [...(opts.bookings ?? [])],
    allocations: [...(opts.allocations ?? [])],
    locks: [] as string[],
  };
  let nextId = 100;
  const clientFor = (s: typeof state) => ({
    orders: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: nextId++, ...data };
        s.orders.push(row);
        return row;
      }),
      findFirst: jest.fn(async () => ({ payments: opts.payments ?? [] })),
    },
    service_stations: {
      findFirst: jest.fn(async ({ where }: any) =>
        (opts.stations ?? []).find((st) => st.id === where.id && st.store_id === where.store_id) ?? null,
      ),
    },
    order_items: {
      findFirst: jest.fn(async ({ where }: any) => (opts.items ?? []).find((i) => i.id === where.id) ?? null),
    },
    products: {
      findFirst: jest.fn(async ({ where }: any) =>
        opts.products.find((p) => p.id === where.id && p.store_id === where.store_id) ?? null,
      ),
    },
    product_variants: {
      findFirst: jest.fn(async ({ where }: any) =>
        (opts.variants ?? []).find((v) => v.id === where.id && v.product_id === where.product_id) ?? null,
      ),
    },
    provider_services: {
      findFirst: jest.fn(async ({ where }: any) =>
        (opts.providerServices ?? []).find(
          (ps) =>
            ps.provider_id === where.provider_id &&
            ps.product_id === where.product_id &&
            ps.provider.store_id === where.provider.store_id,
        ) ?? null,
      ),
      findMany: jest.fn(async ({ where }: any) =>
        (opts.providerServices ?? []).filter(
          (ps) => ps.product_id === where.product_id && ps.provider.store_id === where.provider.store_id,
        ),
      ),
    },
    // QUI-1168: the professional's simultaneous-services setting (read from its assignments).
    service_providers: {
      findFirst: jest.fn(async ({ where }: any) =>
        (opts.providerServices ?? []).find(
          (ps) => ps.provider_id === where.id && ps.provider.store_id === where.store_id,
        )?.provider ?? null,
      ),
    },
    service_deposits: {
      findMany: jest.fn(async ({ where }: any) =>
        (opts.deposits ?? []).filter(
          (d) => d.store_id === where.store_id && where.booking_id.in.includes(d.booking_id),
        ),
      ),
    },
    workflow_definitions: { findFirst: jest.fn(async () => null) },
    workflow_outbox: { create: jest.fn() },
    $executeRawUnsafe: jest.fn(async (_sql: string, key: string) => {
      s.locks.push(key);
      return 1;
    }),
    // releasePlanSeatsForBookingInTx: UPDATE service_plan_departures SET seats_sold -= pax
    $executeRaw: jest.fn(async (_strings: TemplateStringsArray, pax: number, departureId: number, storeId: number) => {
      const dep = s.departures.find((d) => d.id === departureId && d.store_id === storeId);
      if (dep) dep.seats_sold = Math.max(dep.seats_sold - pax, 0);
      return dep ? 1 : 0;
    }),
    bookings: {
      findFirst: jest.fn(async ({ where }: any) => {
        if (where.id != null) return s.bookings.find((b) => b.id === where.id) ?? null;
        const rows = s.bookings
          .filter((b) => b.store_id === where.store_id && String(b.booking_number).startsWith(where.booking_number.startsWith))
          .sort((a, b) => String(b.booking_number).localeCompare(String(a.booking_number)));
        return rows[0] ?? null;
      }),
      findMany: jest.fn(async ({ where }: any) =>
        s.bookings.filter((b) => {
          if (b.store_id !== where.store_id) return false;
          if (where.order_id != null && b.order_id !== where.order_id) return false;
          if (where.provider_id != null && b.provider_id !== where.provider_id) return false;
          if (where.id?.not != null && b.id === where.id.not) return false;
          if (where.status?.in && !where.status.in.includes(b.status)) return false;
          // QUI-1151 BOOKING_ORDER_NOT_CANCELLED: no order, or an order that is not cancelled.
          for (const clause of where.AND ?? []) {
            const notState = clause.OR?.[1]?.order?.is?.state?.not;
            if (notState && b.order_id != null && b.order?.state === notState) return false;
          }
          if (where.OR) {
            const [inRange, running] = where.OR;
            const d = dayOf(b.date);
            const startsInRange = d >= dayOf(inRange.date.gte) && d <= dayOf(inRange.date.lte);
            const stillRunning = d < dayOf(running.date.lt) && !!b.end_date && dayOf(b.end_date) >= dayOf(running.end_date.gte);
            if (!startsInRange && !stillRunning) return false;
          }
          return true;
        }),
      ),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: nextId++, ...data };
        s.bookings.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = s.bookings.find((b) => b.id === where.id);
        Object.assign(row!, data);
        return row;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = s.bookings.filter(
          (b) =>
            b.id === where.id &&
            b.store_id === where.store_id &&
            (where.order_id == null || b.order_id === where.order_id) &&
            (!where.status?.in || where.status.in.includes(b.status)),
        );
        rows.forEach((row) => Object.assign(row, data));
        return { count: rows.length };
      }),
    },
  });
  const db = {
    state,
    async $transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const draft = {
        orders: [...state.orders],
        bookings: state.bookings.map((b) => ({ ...b })),
        departures: state.departures.map((d) => ({ ...d })),
        allocations: state.allocations.map((a) => ({ ...a })),
        locks: [] as string[],
      };
      const result = await fn(clientFor(draft));
      Object.assign(state, draft);
      return result;
    },
  };
  return db;
}

const STORE = 3;
const OTHER_STORE = 4;
const bookable = { requires_booking: true, usage_nature: 'sale', booking_mode: 'provider_required', name: 'Servicio' };
const products = [
  { id: 10, store_id: STORE, requires_station: true, ...bookable },
  { id: 20, store_id: STORE, requires_station: false, ...bookable },
];
const providerServices = [
  { provider_id: 4, product_id: 10, provider: { id: 4, is_active: true, store_id: STORE } },
  { provider_id: 5, product_id: 20, provider: { id: 5, is_active: true, store_id: STORE } },
  // Professional of ANOTHER store that also offers product 20.
  { provider_id: 66, product_id: 20, provider: { id: 66, is_active: true, store_id: OTHER_STORE } },
];

function build(opts: { allocate?: jest.Mock; available?: boolean; freeProviders?: Array<{ id: number }>; resolveBooking?: jest.Mock; startInTx?: jest.Mock } = {}) {
  const coordinator = {
    allocateBooking: opts.allocate ?? jest.fn().mockResolvedValue({ id: 1 }),
    releaseBooking: jest.fn().mockResolvedValue(undefined),
  };
  const availability = {
    isSlotAvailable: jest.fn().mockResolvedValue(opts.available ?? true),
    getAvailableProvidersForSlot: jest.fn().mockResolvedValue(opts.freeProviders ?? []),
    validateNoOverlapForCustomer: jest.fn().mockResolvedValue(undefined),
  };
  const emitter = { emit: jest.fn() };
  const servicePlans = {
    resolveBooking: opts.resolveBooking ?? jest.fn(),
    reserveSeatsInTx: jest.fn().mockResolvedValue(undefined),
  };
  const reservationDeposits = { startInTx: opts.startInTx ?? jest.fn().mockResolvedValue({ mode: 'desk', publicToken: null, event: { deposit_id: 1 } }) };
  const serviceDeposits = { announceReceived: jest.fn() };
  const moduleRef = { get: jest.fn((token: unknown) => (token === ReservationDepositsService ? reservationDeposits : token === ServiceDepositsService ? serviceDeposits : null)) };
  const service = new OrderLineBookingsService(coordinator as any, availability as any, emitter as any, servicePlans as any, moduleRef as any);
  return { service, coordinator, availability, emitter, servicePlans, reservationDeposits, serviceDeposits };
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
  describe('QUI-1166: anticipo de estación en el carrito del POS', () => {
    const rentalStation = { id: 7, store_id: STORE, deposit_policy: 'required', deposit_amount: 200000, booking_prepay_mode: 'none' };
    const rentalItem = { id: 1, final_unit_price: 400000, quantity: 1 };
    const sell = (db: ReturnType<typeof memoryDb>, service: any, paidNow?: 'full' | number) =>
      db.$transaction(async (tx) => {
        const order = await tx.orders.create({ data: { store_id: STORE } });
        return service.createForOrder(tx, { storeId: STORE, orderId: order.id, customerId: 9, lines: [stationLine], paidNow });
      });

    it('alquiler $400.000 + anticipo $200.000: una venta de contado agenda y congela el alquiler como cotización', async () => {
      const db = memoryDb({ products, providerServices, stations: [rentalStation], items: [rentalItem] });
      const { service } = build();
      await sell(db, service, 'full');
      expect(db.state.bookings).toHaveLength(1);
      expect(Number(db.state.bookings[0].quoted_amount)).toBe(400000);
    });

    it('a crédito con abono inicial de $200.000 (el mínimo) agenda; con $150.000 rechaza STATION_BOOKING_021 y no deja nada', async () => {
      const ok = memoryDb({ products, providerServices, stations: [rentalStation], items: [rentalItem] });
      await sell(ok, build().service, 20_000_000);
      expect(ok.state.bookings).toHaveLength(1);

      const short = memoryDb({ products, providerServices, stations: [rentalStation], items: [rentalItem] });
      await expect(sell(short, build().service, 15_000_000)).rejects.toMatchObject({ errorCode: 'STATION_BOOKING_021' });
      expect(short.state.bookings).toHaveLength(0);
      expect(short.state.orders).toHaveLength(0);
    });

    it('guardar la orden sin cobrar (borrador) no puede agendar una estación que exige anticipo', async () => {
      const db = memoryDb({ products, providerServices, stations: [rentalStation], items: [rentalItem] });
      await expect(sell(db, build().service, 0)).rejects.toMatchObject({ errorCode: 'STATION_BOOKING_021' });
    });

    it('editar los ítems de una orden ya creada cuenta lo que esa orden tiene pagado', async () => {
      const paid = memoryDb({ products, providerServices, stations: [rentalStation], items: [rentalItem], payments: [{ amount: 200000, withheld_amount: 0, state: 'succeeded' }] });
      await sell(paid, build().service);
      expect(paid.state.bookings).toHaveLength(1);
      const unpaid = memoryDb({ products, providerServices, stations: [rentalStation], items: [rentalItem] });
      await expect(sell(unpaid, build().service)).rejects.toMatchObject({ errorCode: 'STATION_BOOKING_021' });
    });

    describe('QUI-1193: servicio gratis + estación con anticipo consumible', () => {
      const freeSetup = () =>
        memoryDb({ products, providerServices, stations: [{ ...rentalStation, deposit_amount: 300000 }], items: [{ ...rentalItem, final_unit_price: 0 }] });
      const deposit = { amount: 300000, method: 'bank_transfer', store_payment_method_id: 5, bank_account_id: 8, request_id: 'pos-dep-0001' };
      const sellWith = (db: ReturnType<typeof memoryDb>, service: any, block: Record<string, unknown> | undefined, depositEvents: unknown[] = []) =>
        db.$transaction(async (tx) => {
          const order = await tx.orders.create({ data: { store_id: STORE } });
          return service.createForOrder(tx, {
            storeId: STORE,
            orderId: order.id,
            customerId: 9,
            lines: [{ ...stationLine, booking: { ...stationLine.booking, ...(block ? { deposit: block } : {}) } }],
            paidNow: 'full',
            depositEvents,
          });
        });
      beforeEach(() => jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(42));
      afterEach(() => jest.restoreAllMocks());

      it('S2.1: con el anticipo cobrado la reserva queda creada y el anticipo se recibe en su misma transacción', async () => {
        const db = freeSetup();
        const { service, reservationDeposits } = build();
        const events: unknown[] = [];

        const ids = await sellWith(db, service, deposit, events);

        expect(ids).toHaveLength(1);
        expect(db.state.bookings).toHaveLength(1);
        expect(db.state.bookings[0]).toMatchObject({ status: 'confirmed' });
        expect(reservationDeposits.startInTx).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            storeId: STORE,
            bookingId: ids[0],
            customerId: 9,
            stationId: 7,
            userId: 42,
            attachToOrder: false,
            deposit: expect.objectContaining({ mode: 'desk', amount: 300000, method: 'bank_transfer', store_payment_method_id: 5, bank_account_id: 8, request_id: 'pos-dep-0001' }),
          }),
        );
        expect(events).toEqual([{ deposit_id: 1 }]);
      });

      it('S2.5: sin anticipo rechaza con un mensaje que dice cuánto cobrar en el POS (STATION_BOOKING_023) y no deja nada', async () => {
        const db = freeSetup();
        const error = await sellWith(db, build().service, undefined).catch((e: any) => e);
        expect(error).toMatchObject({ errorCode: 'STATION_BOOKING_023' });
        expect(String(error.message)).toContain('Cobra el anticipo de la estación ($');
        expect(String(error.message)).toContain('en el POS antes de agendarla.');
        expect(db.state.bookings).toHaveLength(0);
        expect(db.state.orders).toHaveLength(0);
      });

      it('P2-2: fuera del POS (editor de órdenes, borradores) el mensaje manda a Reservas o Estaciones, no al POS', async () => {
        const db = freeSetup();
        const { service } = build();
        const error = await db.$transaction(async (tx) => {
          const order = await tx.orders.create({ data: { store_id: STORE } });
          return service.createForOrder(tx, { storeId: STORE, orderId: order.id, customerId: 9, lines: [stationLine], paidNow: 'full' });
        }).catch((e: any) => e);
        expect(error).toMatchObject({ errorCode: 'STATION_BOOKING_023' });
        expect(String(error.message)).toContain('agéndala desde Reservas o ábrela desde Estaciones');
        expect(String(error.message)).toContain('$');
        expect(String(error.message)).not.toContain('en el POS');
      });

      it('S2.5: un anticipo por debajo del mínimo dice cuánto falta y no agenda', async () => {
        const db = freeSetup();
        const { service, reservationDeposits } = build();
        const error = await sellWith(db, service, { ...deposit, amount: 100000 }).catch((e: any) => e);
        expect(error).toMatchObject({ errorCode: 'STATION_BOOKING_023' });
        expect(String(error.message)).toContain('Falta');
        expect(reservationDeposits.startInTx).not.toHaveBeenCalled();
        expect(db.state.bookings).toHaveLength(0);
      });

      it('S2.7: si el anticipo no se puede recibir la venta se revierte: ni orden ni reserva', async () => {
        const db = freeSetup();
        const failing = jest.fn().mockRejectedValue(new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_012));
        await expect(sellWith(db, build({ startInTx: failing }).service, deposit)).rejects.toMatchObject({ errorCode: 'SERVICE_DEPOSIT_012' });
        expect(db.state.bookings).toHaveLength(0);
        expect(db.state.orders).toHaveLength(0);
      });

      it('D3: un anticipo por pasarela, enlace o contra entrega no asienta el anticipo', async () => {
        for (const method of ['wompi', 'cash_on_delivery', 'wallet']) {
          const db = freeSetup();
          await expect(sellWith(db, build().service, { ...deposit, method })).rejects.toMatchObject({ errorCode: 'SERVICE_DEPOSIT_014' });
          expect(db.state.bookings).toHaveLength(0);
        }
      });

      it('una ruta que no recibe anticipos (sin depositEvents) ignora el bloque y mantiene la regla: pide cobrarlo en el POS', async () => {
        const db = freeSetup();
        const { service, reservationDeposits } = build();
        await expect(
          db.$transaction(async (tx) => {
            const order = await tx.orders.create({ data: { store_id: STORE } });
            return service.createForOrder(tx, {
              storeId: STORE,
              orderId: order.id,
              customerId: 9,
              lines: [{ ...stationLine, booking: { ...stationLine.booking, deposit } }],
              paidNow: 'full',
            });
          }),
        ).rejects.toMatchObject({ errorCode: 'STATION_BOOKING_023' });
        expect(reservationDeposits.startInTx).not.toHaveBeenCalled();
      });

      it('servicio con costo (D2): un anticipo aparte se rechaza, la regla de QUI-1166 sigue siendo el pago mínimo', async () => {
        const db = memoryDb({ products, providerServices, stations: [rentalStation], items: [rentalItem] });
        await expect(sellWith(db, build().service, deposit)).rejects.toMatchObject({ errorCode: 'STATION_BOOKING_022' });
      });

      it('announceDeposits emite service_deposit.received de cada anticipo recibido', async () => {
        const { service, serviceDeposits } = build();
        await service.announceDeposits([{ deposit_id: 1 } as any, { deposit_id: 2 } as any]);
        expect(serviceDeposits.announceReceived).toHaveBeenCalledTimes(2);
      });

      it('hotfix prod 9-dic: attachSaleDepositsInTx deja el anticipo de cada reserva como pago de la orden de la venta', async () => {
        const { service, serviceDeposits } = build();
        const moveToOrderInTx = jest.fn().mockResolvedValue(undefined);
        Object.assign(serviceDeposits, { moveToOrderInTx });
        const tx = { orders: { findFirst: jest.fn().mockResolvedValue({ grand_total: '0.00' }) } } as any;
        await service.attachSaleDepositsInTx(tx, {
          storeId: 1,
          orderId: 30603,
          events: [{ deposit_id: 64, booking_id: 273 } as any, { deposit_id: 65, booking_id: 273 } as any, { deposit_id: 66, booking_id: null } as any],
          userId: 9,
        });
        // One move per booking (it pays every peso still held), on the sale order, in the sale's transaction.
        expect(moveToOrderInTx).toHaveBeenCalledTimes(1);
        expect(moveToOrderInTx).toHaveBeenCalledWith(tx, { store_id: 1, booking_id: 273, order_id: 30603, user_id: 9 });
        expect(tx.orders.findFirst).toHaveBeenCalledWith({ where: { id: 30603, store_id: 1 }, select: { grand_total: true } });
      });

      it('hotfix r1 BLOCKER: una venta que además vende algo (crédito, abono o contado) no recibe el anticipo: su saldo y su CxC no cambian', async () => {
        const { service, serviceDeposits } = build();
        const moveToOrderInTx = jest.fn().mockResolvedValue(undefined);
        Object.assign(serviceDeposits, { moveToOrderInTx });
        const tx = { orders: { findFirst: jest.fn().mockResolvedValue({ grand_total: '1000000.00' }) } } as any;
        await service.attachSaleDepositsInTx(tx, { storeId: 1, orderId: 900, events: [{ deposit_id: 1, booking_id: 70 } as any], userId: 9 });
        // The deposit stays in the ledger (on_order) and moves to the attention account at «Iniciar».
        expect(moveToOrderInTx).not.toHaveBeenCalled();
      });

      it('hotfix: sin ServiceDepositsService resoluble attachSaleDepositsInTx lanza (la venta se revierte, nunca queda el anticipo fuera de la orden)', async () => {
        const { service } = build();
        (service as any).moduleRef = { get: jest.fn(() => null) };
        await expect(
          service.attachSaleDepositsInTx({ orders: { findFirst: jest.fn().mockResolvedValue({ grand_total: 0 }) } } as any, { storeId: 1, orderId: 1, events: [{ deposit_id: 1, booking_id: 2 } as any], userId: null }),
        ).rejects.toMatchObject({ errorCode: 'POS_BOOKING_INVALID' });
      });

      it('P3-1: sin ServiceDepositsService resoluble registra un error con los ids y no lanza', async () => {
        const { service } = build();
        (service as any).moduleRef = { get: jest.fn(() => null) };
        const error = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
        await expect(service.announceDeposits([{ deposit_id: 1 } as any, { deposit_id: 2 } as any])).resolves.toBeUndefined();
        expect(error).toHaveBeenCalledWith(expect.stringContaining('#1, #2'));
      });

      it('r10 P3-3: si ModuleRef lanza al no encontrar el servicio, también registra el error y no lanza', async () => {
        const { service } = build();
        (service as any).moduleRef = { get: jest.fn(() => { throw new Error('UnknownElementException'); }) };
        const error = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
        await expect(service.announceDeposits([{ deposit_id: 3 } as any])).resolves.toBeUndefined();
        expect(error).toHaveBeenCalledWith(expect.stringContaining('#3'));
      });
    });

    it('regresión: una estación sin anticipo agenda como siempre, aun sin pago, y sin cotización congelada', async () => {
      const db = memoryDb({ products, providerServices, stations: [{ ...rentalStation, deposit_policy: 'none' }], items: [rentalItem] });
      await sell(db, build().service, 0);
      expect(db.state.bookings).toHaveLength(1);
      expect(db.state.bookings[0]).not.toHaveProperty('quoted_amount');
    });
  });

  it('crea las dos reservas (una con estación) ligadas a la orden y a sus líneas', async () => {
    const db = memoryDb({ products, providerServices });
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
      expect.objectContaining({ product_id: 10, order_id: db.state.orders[0].id, cart_item_id: 'cart-1', channel: 'pos', status: 'confirmed', booking_number: 'BKG-20300110-0001' }),
      expect.objectContaining({ product_id: 20, order_id: db.state.orders[0].id, cart_item_id: 'cart-2', booking_number: 'BKG-20300110-0002' }),
    ]);
    expect(coordinator.allocateBooking).toHaveBeenCalledTimes(1);
    expect(coordinator.allocateBooking).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ storeId: STORE, productId: 10, stationId: 7, date: '2030-01-10', startTime: '10:00', endTime: '11:00' }),
    );
  });

  it('todo o nada: si la estación se tomó, no queda la orden ni ninguna reserva', async () => {
    const db = memoryDb({ products, providerServices });
    const taken = jest.fn().mockRejectedValue(new VendixHttpException(ErrorCodes.STATION_008));
    const { service } = build({ allocate: taken });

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
    const db = memoryDb({
      products,
      providerServices,
      bookings: [
        { id: 1, store_id: STORE, provider_id: 5, date: new Date('2030-01-10'), start_time: '12:30', end_time: '13:30', status: 'confirmed', booking_number: 'BKG-20300110-0001' },
      ],
    });
    const { service } = build();

    await expect(
      db.$transaction((tx) =>
        service.createForOrder(tx, { storeId: STORE, orderId: 1, customerId: 9, lines: [plainLine] }),
      ),
    ).rejects.toMatchObject({ errorCode: 'POS_BOOKING_SLOT_TAKEN' });
    expect(db.state.bookings).toHaveLength(1);
  });

  it('QUI-1168: un profesional con servicios simultáneos se agenda a la misma hora aunque ya tenga cita', async () => {
    const concurrentServices = providerServices.map((ps) =>
      ps.provider_id === 5 ? { ...ps, provider: { ...ps.provider, allows_concurrent_services: true } } : ps,
    );
    const db = memoryDb({
      products,
      providerServices: concurrentServices,
      bookings: [
        { id: 1, store_id: STORE, provider_id: 5, date: new Date('2030-01-10'), start_time: '12:30', end_time: '13:30', status: 'confirmed', booking_number: 'BKG-20300110-0001' },
      ],
    });

    await expect(
      db.$transaction((tx) =>
        build().service.createForOrder(tx, { storeId: STORE, orderId: 1, customerId: 9, lines: [plainLine] }),
      ),
    ).resolves.toBeDefined();
    expect(db.state.bookings).toHaveLength(2);
    // Same professional, overlapping times (12:00-13:00 over 12:30-13:30).
    expect(db.state.bookings.map((b) => [b.provider_id, b.start_time])).toEqual([[5, '12:30'], [5, '12:00']]);
  });

  it('QUI-1151: la cita de una orden cancelada no ocupa al profesional; la de una orden viva sí', async () => {
    const at1230 = { store_id: STORE, provider_id: 5, date: new Date('2030-01-10'), start_time: '12:30', end_time: '13:30', status: 'confirmed' };
    const freed = memoryDb({
      products,
      providerServices,
      bookings: [{ ...at1230, id: 1, booking_number: 'BKG-20300110-0001', order_id: 70, order: { state: 'cancelled' } }],
    });
    const busy = memoryDb({
      products,
      providerServices,
      bookings: [{ ...at1230, id: 1, booking_number: 'BKG-20300110-0001', order_id: 71, order: { state: 'processing' } }],
    });

    await expect(
      freed.$transaction((tx) =>
        build().service.createForOrder(tx, { storeId: STORE, orderId: 1, customerId: 9, lines: [plainLine] }),
      ),
    ).resolves.toBeDefined();
    expect(freed.state.bookings).toHaveLength(2);
    await expect(
      busy.$transaction((tx) =>
        build().service.createForOrder(tx, { storeId: STORE, orderId: 1, customerId: 9, lines: [plainLine] }),
      ),
    ).rejects.toMatchObject({ errorCode: 'POS_BOOKING_SLOT_TAKEN' });
  });

  it('un servicio con estación sin estación elegida no se agenda', async () => {
    const db = memoryDb({ products, providerServices });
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

  describe('reglas del dominio de reservas (P1-2)', () => {
    it('un profesional de otra tienda se rechaza y no se crea nada', async () => {
      const db = memoryDb({ products, providerServices });
      const { service } = build();
      await expect(
        db.$transaction(async (tx) => {
          const order = await tx.orders.create({ data: { store_id: STORE } });
          return service.createForOrder(tx, {
            storeId: STORE,
            orderId: order.id,
            customerId: 9,
            lines: [{ ...plainLine, booking: { ...plainLine.booking, provider_id: 66 } }],
          });
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(db.state.orders).toHaveLength(0);
      expect(db.state.bookings).toHaveLength(0);
    });

    it('un profesional inactivo se rechaza', async () => {
      const db = memoryDb({
        products,
        providerServices: [{ provider_id: 5, product_id: 20, provider: { id: 5, is_active: false, store_id: STORE } }],
      });
      const { service } = build();
      await expect(
        db.$transaction((tx) =>
          service.createForOrder(tx, { storeId: STORE, orderId: 1, customerId: 9, lines: [plainLine] }),
        ),
      ).rejects.toThrow('El proveedor especificado no ofrece este servicio o no esta activo');
    });

    it('horario no disponible (horario del negocio, capacidad o agenda): rechazo y nada se crea', async () => {
      const db = memoryDb({ products, providerServices });
      const { service, availability } = build({ available: false });
      await expect(
        db.$transaction(async (tx) => {
          const order = await tx.orders.create({ data: { store_id: STORE } });
          return service.createForOrder(tx, {
            storeId: STORE,
            orderId: order.id,
            customerId: 9,
            lines: [plainLine],
          });
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(availability.isSlotAvailable).toHaveBeenCalledWith(20, '2030-01-10', '12:00', '13:00', 5, undefined, null);
      expect(db.state.orders).toHaveLength(0);
      expect(db.state.bookings).toHaveLength(0);
    });

    it('provider_required sin profesional: asigna el primero libre', async () => {
      const db = memoryDb({ products, providerServices });
      const { service, availability } = build({ freeProviders: [{ id: 5 }] });
      await db.$transaction((tx) =>
        service.createForOrder(tx, {
          storeId: STORE,
          orderId: 1,
          customerId: 9,
          lines: [{ ...plainLine, booking: { ...plainLine.booking, provider_id: null } }],
        }),
      );
      expect(availability.getAvailableProvidersForSlot).toHaveBeenCalled();
      expect(db.state.bookings[0]).toMatchObject({ provider_id: 5 });
      // The auto-assigned professional is locked too before checking its agenda.
      expect(db.state.locks).toEqual(['booking_provider:3:5:2030-01-10']);
    });

    describe('modo Plan (S4/S5)', () => {
      const plan = {
        id: 30,
        store_id: STORE,
        requires_station: false,
        ...bookable,
        booking_mode: 'free_booking',
        service_pricing_type: 'package',
        plan_duration_days: 2,
        plan_min_pax: 2,
        plan_max_pax: 10,
        plan_price_mode: 'per_person',
        plan_departure_mode: 'fixed',
        base_price: 850000,
        service_duration_minutes: 2880,
        service_duration_unit: 'days',
        service_arrival_time: null,
      };
      const planLine = {
        orderItemId: 5,
        productId: 30,
        productVariantId: null,
        booking: { date: '2030-01-10', pax_adults: 3, pax_children: 1, departure_id: 8 },
      };
      // Ticket A: a package of 2 days ends on departure + 2 (the rule `resolveBooking` applies).
      const resolution = {
        date: '2030-01-10',
        endDate: planEndDate('2030-01-10', 2),
        departureId: 8,
        paxAdults: 3,
        paxChildren: 1,
        totalPax: 4,
        price: 3400000,
        unitPrice: 850000,
        priceMode: 'per_person',
        priceSource: 'base',
        departureTime: null,
      };

      it('una línea de plan crea la reserva con personas y salida, y toma los cupos', async () => {
        const db = memoryDb({ products: [plan], providerServices });
        const { service, servicePlans } = build({ resolveBooking: jest.fn().mockResolvedValue(resolution) });

        await db.$transaction((tx) =>
          service.createForOrder(tx, { storeId: STORE, orderId: 1, customerId: 9, lines: [planLine] }),
        );

        expect(servicePlans.resolveBooking).toHaveBeenCalledWith(
          expect.objectContaining({ id: 30 }),
          { date: '2030-01-10', departure_id: 8, pax_adults: 3, pax_children: 1, variant: null },
        );
        expect(db.state.bookings).toEqual([
          expect.objectContaining({
            product_id: 30,
            order_id: 1,
            channel: 'pos',
            date: new Date('2030-01-10'),
            end_date: new Date('2030-01-12'),
            start_time: '00:00',
            end_time: '00:00',
            departure_id: 8,
            pax_adults: 3,
            pax_children: 1,
          }),
        ]);
        expect(servicePlans.reserveSeatsInTx).toHaveBeenCalledWith(
          expect.anything(),
          { storeId: STORE, productId: 30, departureId: 8, pax: 4 },
        );
      });

      it('Ticket A: un paquete de 2 días vendido en el POS el 10 entra a la hora de llegada y termina el 12 a esa misma hora', async () => {
        const withArrival = { ...plan, service_arrival_time: '09:00' };
        const db = memoryDb({ products: [withArrival], providerServices });
        const { service } = build({ resolveBooking: jest.fn().mockResolvedValue(resolution) });

        await db.$transaction((tx) =>
          service.createForOrder(tx, {
            storeId: STORE,
            orderId: 1,
            customerId: 9,
            // The cart sends a same-day span; the server keeps the full N × 24 h.
            lines: [{ ...planLine, booking: { ...planLine.booking, start_time: '07:00', end_time: '23:59' } }],
          }),
        );

        expect(db.state.bookings[0]).toMatchObject({ start_time: '09:00', end_time: '09:00', date: new Date('2030-01-10') });
        expect(dayOf(db.state.bookings[0].end_date)).toBe('2030-01-12');
      });

      it('sin personas en el bloque usa el mínimo del plan y 0 niños', async () => {
        const db = memoryDb({ products: [plan], providerServices });
        const { service, servicePlans } = build({
          resolveBooking: jest.fn().mockResolvedValue({ ...resolution, departureId: null, paxAdults: 2, totalPax: 2 }),
        });

        await db.$transaction((tx) =>
          service.createForOrder(tx, {
            storeId: STORE,
            orderId: 1,
            customerId: 9,
            lines: [{ ...planLine, booking: { date: '2030-01-10', departure_id: 8 } }],
          }),
        );

        expect(servicePlans.resolveBooking).toHaveBeenCalledWith(expect.anything(), {
          date: '2030-01-10',
          departure_id: 8,
          pax_adults: 2,
          pax_children: null,
          variant: null,
        });
      });

      it('paquete con variante: la reserva resuelve el plan con el precio de la variante', async () => {
        const variant = { id: 71, product_id: 30, service_pricing_type: null, price_override: 1200000, is_on_sale: false, sale_price: null };
        const db = memoryDb({ products: [plan], providerServices, variants: [variant] });
        const { service, servicePlans } = build({ resolveBooking: jest.fn().mockResolvedValue(resolution) });

        await db.$transaction((tx) =>
          service.createForOrder(tx, {
            storeId: STORE,
            orderId: 1,
            customerId: 9,
            lines: [{ ...planLine, productVariantId: 71 }],
          }),
        );

        expect(servicePlans.resolveBooking).toHaveBeenCalledWith(
          expect.objectContaining({ id: 30 }),
          expect.objectContaining({ variant: expect.objectContaining({ id: 71, price_override: 1200000 }) }),
        );
      });

      it('variante por hora de un producto Paquete no entra al flujo de plan', async () => {
        const variant = { id: 72, product_id: 30, service_pricing_type: 'per_hour', price_override: 50000, is_on_sale: false, sale_price: null };
        const db = memoryDb({ products: [{ ...plan, booking_mode: 'free_booking' }], providerServices, variants: [variant] });
        const { service, servicePlans } = build({ resolveBooking: jest.fn() });

        await expect(
          db.$transaction((tx) =>
            service.quotePlanLine(tx, {
              storeId: STORE,
              productId: 30,
              productVariantId: 72,
              block: { date: '2030-01-10', pax_adults: 2 },
            }),
          ),
        ).resolves.toBeNull();
        expect(servicePlans.resolveBooking).not.toHaveBeenCalled();
      });

      it('quotePlanLine pasa la variante elegida; un paquete sin reserva previa no es plan', async () => {
        const variant = { id: 71, product_id: 30, service_pricing_type: null, price_override: 1200000, is_on_sale: false, sale_price: null };
        const db = memoryDb({
          products: [plan, { ...plan, id: 31, requires_booking: false }],
          providerServices,
          variants: [variant],
        });
        const { service, servicePlans } = build({ resolveBooking: jest.fn().mockResolvedValue(resolution) });

        const quoted = await db.$transaction((tx) =>
          service.quotePlanLine(tx, {
            storeId: STORE,
            productId: 30,
            productVariantId: 71,
            block: { date: '2030-01-10', pax_adults: 2 },
          }),
        );
        expect(quoted).toMatchObject({ price: 3400000, productName: 'Servicio' });
        expect(servicePlans.resolveBooking).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ variant: expect.objectContaining({ id: 71 }) }),
        );

        await expect(
          db.$transaction((tx) =>
            service.quotePlanLine(tx, { storeId: STORE, productId: 31, block: { date: '2030-01-10', pax_adults: 2 } }),
          ),
        ).resolves.toBeNull();
      });

      it('una línea de plan con reserva es una sola unidad: quantity distinto de 1 se rechaza (r2 P3-1)', async () => {
        const db = memoryDb({ products: [plan], providerServices });
        const { service, servicePlans } = build({ resolveBooking: jest.fn().mockResolvedValue(resolution) });
        const quote = (quantity: unknown) =>
          db.$transaction((tx) =>
            service.quotePlanLine(tx, { storeId: STORE, productId: 30, block: { date: '2030-01-10', pax_adults: 2 }, quantity }),
          );

        await expect(quote(2)).rejects.toMatchObject({
          errorCode: 'POS_BOOKING_INVALID',
          message: 'Cada plan agendado es una sola unidad: para otro grupo agrega otra línea con su reserva.',
        });
        expect(servicePlans.resolveBooking).not.toHaveBeenCalled();
        await expect(quote('1')).resolves.toMatchObject({ price: 3400000 });
      });

      it('un grupo por encima del máximo se rechaza con SERVICE_PLAN_010 y no queda reserva', async () => {
        const db = memoryDb({ products: [plan], providerServices });
        const { service, servicePlans } = build({
          resolveBooking: jest.fn().mockRejectedValue(new VendixHttpException(ErrorCodes.SERVICE_PLAN_010)),
        });

        await expect(
          db.$transaction((tx) =>
            service.createForOrder(tx, {
              storeId: STORE,
              orderId: 1,
              customerId: 9,
              lines: [{ ...planLine, booking: { date: '2030-01-10', pax_adults: 11, departure_id: 8 } }],
            }),
          ),
        ).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_010' });
        expect(db.state.bookings).toHaveLength(0);
        expect(servicePlans.reserveSeatsInTx).not.toHaveBeenCalled();
      });

      it('un paquete por horas con salida con hora empieza a esa hora y termina al cumplir la duración', async () => {
        const hourly = { ...plan, id: 31, booking_mode: 'free_booking', plan_duration_days: null, service_duration_minutes: 480, service_duration_unit: 'hours' };
        const db = memoryDb({ products: [hourly], providerServices });
        const { service } = build({
          resolveBooking: jest.fn().mockResolvedValue({ ...resolution, endDate: null, departureTime: '07:30' }),
        });

        await db.$transaction((tx) =>
          service.createForOrder(tx, {
            storeId: STORE,
            orderId: 1,
            customerId: 9,
            lines: [{ ...planLine, productId: 31 }],
          }),
        );

        expect(db.state.bookings[0]).toMatchObject({ start_time: '07:30', end_time: '15:30', end_date: null, departure_id: 8 });
      });
    });

    it('un producto que no se vende (insumo) no se agenda', async () => {
      const supply = { ...products[1], id: 40, usage_nature: 'supply' };
      const db = memoryDb({ products: [supply], providerServices });
      const { service } = build();
      await expect(
        db.$transaction((tx) =>
          service.createForOrder(tx, { storeId: STORE, orderId: 1, customerId: 9, lines: [{ ...plainLine, productId: 40 }] }),
        ),
      ).rejects.toMatchObject({ errorCode: 'PROD_NATURE_NOT_SELLABLE' });
    });

    it('un producto que no requiere reserva no se agenda', async () => {
      const noBooking = { ...products[1], id: 41, requires_booking: false };
      const db = memoryDb({ products: [noBooking], providerServices });
      const { service } = build();
      await expect(
        db.$transaction((tx) =>
          service.createForOrder(tx, { storeId: STORE, orderId: 1, customerId: 9, lines: [{ ...plainLine, productId: 41 }] }),
        ),
      ).rejects.toMatchObject({ errorCode: 'POS_BOOKING_INVALID' });
    });

    it('booking.created sale solo con announceCreated (después del commit), con cliente y servicio', async () => {
      const { service, emitter } = build();
      const db = {
        bookings: {
          findMany: jest.fn().mockResolvedValue([
            { id: 7, store_id: STORE, booking_number: 'BKG-1', date: new Date('2030-01-10'), start_time: '12:00', channel: 'pos', customer: { first_name: 'Ana', last_name: 'Ruiz' }, product: { name: 'Corte' } },
          ]),
        },
      };
      const tx = memoryDb({ products, providerServices });
      await tx.$transaction((t) => service.createForOrder(t, { storeId: STORE, orderId: 1, customerId: 9, lines: [plainLine] }));
      expect(emitter.emit).not.toHaveBeenCalled();

      await service.announceCreated([7], db as any);
      expect(emitter.emit).toHaveBeenCalledWith('booking.created', expect.objectContaining({
        store_id: STORE, booking_id: 7, customer_name: 'Ana Ruiz', service_name: 'Corte', date: '2030-01-10', start_time: '12:00', channel: 'pos',
      }));
    });
  });

  describe('auto-asignación del profesional (r2 P2-1, P2-2)', () => {
    const twoProviders = [
      { provider_id: 5, product_id: 20, provider: { id: 5, is_active: true, store_id: STORE } },
      { provider_id: 8, product_id: 20, provider: { id: 8, is_active: true, store_id: STORE } },
      { provider_id: 9, product_id: 20, provider: { id: 9, is_active: false, store_id: STORE } },
      { provider_id: 66, product_id: 20, provider: { id: 66, is_active: true, store_id: OTHER_STORE } },
    ];
    const autoLine = (orderItemId: number) => ({
      ...plainLine,
      orderItemId,
      booking: { ...plainLine.booking, provider_id: null },
    });

    it('bloquea antes de leer agendas a todos los profesionales activos que podrían asignarse, ordenados y una sola vez', async () => {
      const db = memoryDb({ products, providerServices: twoProviders });
      const { service } = build({ freeProviders: [{ id: 8 }] });
      await db.$transaction(async (tx) => {
        await service.createForOrder(tx, { storeId: STORE, orderId: 1, customerId: 9, lines: [autoLine(2)] });
        expect(tx.$executeRawUnsafe.mock.calls.map((c: unknown[]) => c[1])).toEqual([
          'booking_provider:3:5:2030-01-10',
          'booking_provider:3:8:2030-01-10',
        ]);
        const lastLock = Math.max(...tx.$executeRawUnsafe.mock.invocationCallOrder);
        expect(lastLock).toBeLessThan(tx.bookings.findMany.mock.invocationCallOrder[0]);
      });
      expect(db.state.bookings[0]).toMatchObject({ provider_id: 8 });
    });

    it('un deadlock de Postgres (40P01) llega como POS_BOOKING_SLOT_TAKEN (409), no como 500', async () => {
      const db = memoryDb({ products, providerServices: twoProviders });
      const { service } = build({ freeProviders: [{ id: 5 }] });
      await expect(
        db.$transaction(async (tx) => {
          tx.$executeRawUnsafe.mockRejectedValueOnce(
            Object.assign(new Error('Raw query failed. Code: `40P01`. Message: `deadlock detected`'), {
              code: 'P2010',
              meta: { code: '40P01' },
            }),
          );
          return service.createForOrder(tx, { storeId: STORE, orderId: 1, customerId: 9, lines: [autoLine(2)] });
        }),
      ).rejects.toMatchObject({ errorCode: 'POS_BOOKING_SLOT_TAKEN' });
      expect(db.state.bookings).toHaveLength(0);
    });

    it('dos líneas de la misma venta a la misma hora: la segunda recibe otro profesional libre', async () => {
      const db = memoryDb({ products, providerServices: twoProviders });
      const { service } = build({ freeProviders: [{ id: 5 }, { id: 8 }] });
      await db.$transaction((tx) =>
        service.createForOrder(tx, { storeId: STORE, orderId: 1, customerId: 9, lines: [autoLine(2), autoLine(3)] }),
      );
      expect(db.state.bookings.map((b) => b.provider_id)).toEqual([5, 8]);
    });

    it('si la misma venta ya ocupó a todos los libres: rechazo y nada se crea', async () => {
      const db = memoryDb({ products, providerServices: twoProviders });
      const { service } = build({ freeProviders: [{ id: 5 }] });
      await expect(
        db.$transaction((tx) =>
          service.createForOrder(tx, { storeId: STORE, orderId: 1, customerId: 9, lines: [autoLine(2), autoLine(3)] }),
        ),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(db.state.bookings).toHaveLength(0);
    });
  });

  describe('profesional sin estación: concurrencia y medianoche (P2-2, P3)', () => {
    it('toma pg_advisory_xact_lock(tienda, profesional, día) antes de revisar su agenda', async () => {
      const db = memoryDb({ products, providerServices });
      const { service } = build();
      await db.$transaction(async (tx) => {
        await service.createForOrder(tx, { storeId: STORE, orderId: 1, customerId: 9, lines: [plainLine] });
        expect(tx.$executeRawUnsafe).toHaveBeenCalledWith(
          'SELECT pg_advisory_xact_lock(hashtext($1))',
          'booking_provider:3:5:2030-01-10',
        );
        const lockOrder = tx.$executeRawUnsafe.mock.invocationCallOrder[0];
        const agendaOrder = tx.bookings.findMany.mock.invocationCallOrder[0];
        expect(lockOrder).toBeLessThan(agendaOrder);
      });
    });

    it('un horario que cruza la medianoche bloquea ambos días y choca con la cita del día siguiente', async () => {
      const db = memoryDb({
        products,
        providerServices,
        bookings: [
          { id: 1, store_id: STORE, provider_id: 5, date: new Date('2030-01-11'), start_time: '00:30', end_time: '01:30', status: 'confirmed', booking_number: 'BKG-20300111-0001' },
        ],
      });
      const { service } = build();
      let locks: string[] = [];
      await expect(
        db.$transaction(async (tx) => {
          try {
            return await service.createForOrder(tx, {
              storeId: STORE,
              orderId: 1,
              customerId: 9,
              lines: [{ ...plainLine, booking: { provider_id: 5, date: '2030-01-10', start_time: '23:00', end_time: '01:00' } }],
            });
          } finally {
            locks = tx.$executeRawUnsafe.mock.calls.map((call: unknown[]) => call[1] as string);
          }
        }),
      ).rejects.toMatchObject({ errorCode: 'POS_BOOKING_SLOT_TAKEN' });
      expect(locks).toEqual(['booking_provider:3:5:2030-01-10', 'booking_provider:3:5:2030-01-11']);
    });

    it('ve la cita de la víspera que cruza la medianoche', async () => {
      const db = memoryDb({
        products,
        providerServices,
        bookings: [
          { id: 1, store_id: STORE, provider_id: 5, date: new Date('2030-01-09'), start_time: '23:00', end_time: '00:30', status: 'confirmed', booking_number: 'BKG-20300109-0001' },
        ],
      });
      const { service } = build();
      await expect(
        db.$transaction((tx) =>
          service.createForOrder(tx, {
            storeId: STORE,
            orderId: 1,
            customerId: 9,
            lines: [{ ...plainLine, booking: { provider_id: 5, date: '2030-01-10', start_time: '00:00', end_time: '01:00' } }],
          }),
        ),
      ).rejects.toMatchObject({ errorCode: 'POS_BOOKING_SLOT_TAKEN' });
    });

    it('la reserva que cruza la medianoche guarda end_date D+1', async () => {
      const db = memoryDb({ products, providerServices });
      const { service } = build();
      await db.$transaction((tx) =>
        service.createForOrder(tx, {
          storeId: STORE,
          orderId: 1,
          customerId: 9,
          lines: [{ ...plainLine, booking: { provider_id: 5, date: '2030-01-10', start_time: '23:00', end_time: '01:00' } }],
        }),
      );
      expect(dayOf(db.state.bookings[0].end_date)).toBe('2030-01-11');
    });
  });

  describe('PR #1667 r3 P1-A: un servicio largo vendido en el POS termina en entrada + duración exacta', () => {
    const twoDays = { id: 40, store_id: STORE, requires_station: false, ...bookable, service_duration_minutes: 2880 };
    const twoDaysStation = { ...twoDays, id: 41, requires_station: true };
    const longServices = [
      { provider_id: 5, product_id: 40, provider: { id: 5, is_active: true, store_id: STORE } },
      { provider_id: 4, product_id: 41, provider: { id: 4, is_active: true, store_id: STORE } },
    ];
    const SAT = '2030-01-12';
    const sell = (db: ReturnType<typeof memoryDb>, service: OrderLineBookingsService, line: any) =>
      db.$transaction((tx) => service.createForOrder(tx, { storeId: STORE, orderId: 1, customerId: 9, lines: [line] }));

    it('2 días con profesional desde el sábado 9:00: se guarda hasta el lunes 9:00', async () => {
      const db = memoryDb({ products: [twoDays], providerServices: longServices });
      const { service, availability } = build();
      await sell(db, service, { orderItemId: 1, productId: 40, productVariantId: null, booking: { provider_id: 5, date: SAT, start_time: '09:00', end_time: '09:00' } });
      expect(db.state.bookings[0]).toMatchObject({ start_time: '09:00', end_time: '09:00' });
      expect(dayOf(db.state.bookings[0].end_date)).toBe('2030-01-14');
      // The slot check receives the real end day too.
      expect(availability.isSlotAvailable).toHaveBeenCalledWith(40, SAT, '09:00', '09:00', 5, undefined, '2030-01-14');
    });

    it('2 días: una cita del profesional el domingo a mediodía choca y no se vende dos veces', async () => {
      const db = memoryDb({
        products: [twoDays],
        providerServices: longServices,
        bookings: [
          { id: 1, store_id: STORE, provider_id: 5, date: new Date('2030-01-13'), start_time: '12:00', end_time: '13:00', status: 'confirmed', booking_number: 'BKG-20300113-0001' },
        ],
      });
      const { service } = build();
      await expect(
        sell(db, service, { orderItemId: 1, productId: 40, productVariantId: null, booking: { provider_id: 5, date: SAT, start_time: '09:00', end_time: '09:00' } }),
      ).rejects.toMatchObject({ errorCode: 'POS_BOOKING_SLOT_TAKEN' });
      expect(db.state.bookings).toHaveLength(1);
    });

    it('2 días con estación fija: la estación recibe el fin del lunes (2880 min), no el del domingo', async () => {
      const db = memoryDb({ products: [twoDaysStation], providerServices: longServices });
      const { service, coordinator } = build();
      await sell(db, service, { orderItemId: 1, productId: 41, productVariantId: null, booking: { station_id: 7, provider_id: 4, date: SAT, start_time: '09:00', end_time: '09:00' } });
      expect(dayOf(db.state.bookings[0].end_date)).toBe('2030-01-14');
      expect(coordinator.allocateBooking).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ date: SAT, startTime: '09:00', endTime: '09:00', endDate: '2030-01-14' }),
      );
    });

    it('la variante de 12 h manda: el fin es entrada + 12 h aunque el carrito envíe otra hora', async () => {
      const db = memoryDb({
        products: [{ ...twoDays, service_duration_minutes: 60 }],
        providerServices: longServices,
        variants: [{ id: 77, product_id: 40, service_duration_minutes: 720 }],
      });
      const { service } = build();
      await sell(db, service, { orderItemId: 1, productId: 40, productVariantId: 77, booking: { provider_id: 5, date: SAT, start_time: '15:00', end_time: '16:00' } });
      expect(db.state.bookings[0]).toMatchObject({ start_time: '15:00', end_time: '03:00' });
      expect(dayOf(db.state.bookings[0].end_date)).toBe('2030-01-13');
    });

    it('un servicio de 60 min no cambia: guarda la hora del carrito y sin end_date', async () => {
      const db = memoryDb({ products: [{ ...twoDays, service_duration_minutes: 60 }], providerServices: longServices });
      const { service } = build();
      await sell(db, service, { orderItemId: 1, productId: 40, productVariantId: null, booking: { provider_id: 5, date: SAT, start_time: '10:00', end_time: '11:00' } });
      expect(db.state.bookings[0]).toMatchObject({ start_time: '10:00', end_time: '11:00', end_date: null });
    });
  });

  it('QUI-1090: un servicio por días (reserva libre, sin estación) arranca a la hora de llegada y termina al cumplir su duración', async () => {
    const days = {
      id: 30,
      store_id: STORE,
      requires_station: false,
      ...bookable,
      booking_mode: 'free_booking',
      service_duration_minutes: 2880,
      service_duration_unit: 'day',
      service_arrival_time: '06:00',
    };
    const db = memoryDb({ products: [days], providerServices: [{ provider_id: 5, product_id: 30, provider: { id: 5, is_active: true, store_id: STORE } }] });
    const { service } = build();
    await db.$transaction((tx) =>
      service.createForOrder(tx, {
        storeId: STORE,
        orderId: 1,
        customerId: 9,
        // The cart sends the shared fallback (arrival → 23:59); the server derives the real span.
        lines: [{ orderItemId: 3, productId: 30, productVariantId: null, booking: { provider_id: 5, date: '2030-01-10', start_time: '06:00', end_time: '23:59' } }],
      }),
    );
    expect(db.state.bookings[0].start_time).toBe('06:00');
    expect(db.state.bookings[0].end_time).toBe('06:00');
    expect(dayOf(db.state.bookings[0].end_date)).toBe('2030-01-12');
  });

  it('QUI-1123: un servicio de 2 días con profesional vendido en el POS ocupa 48 h (termina en D+2, no en D+1)', async () => {
    const tour = {
      id: 40,
      store_id: STORE,
      requires_station: false,
      ...bookable,
      booking_mode: 'provider_required',
      service_duration_minutes: 2880,
      service_duration_unit: 'day',
    };
    const variants = [{ id: 41, product_id: 40, service_pricing_type: null, service_duration_minutes: 4320 }];
    const providerServices40 = [{ provider_id: 5, product_id: 40, provider: { id: 5, is_active: true, store_id: STORE } }];
    const sell = async (productVariantId: number | null) => {
      const db = memoryDb({ products: [tour], variants, providerServices: providerServices40 });
      const { service, availability } = build();
      await db.$transaction((tx) =>
        service.createForOrder(tx, {
          storeId: STORE,
          orderId: 1,
          customerId: 9,
          lines: [{ orderItemId: 4, productId: 40, productVariantId, booking: { provider_id: 5, date: '2030-01-10', start_time: '09:00', end_time: '09:00' } }],
        }),
      );
      return { booking: db.state.bookings[0], availability };
    };

    const twoDays = await sell(null);
    expect(twoDays.booking).toMatchObject({ start_time: '09:00', end_time: '09:00' });
    expect(dayOf(twoDays.booking.end_date)).toBe('2030-01-12');
    // The slot check sees the whole 48 h span.
    expect(twoDays.availability.isSlotAvailable).toHaveBeenCalledWith(40, '2030-01-10', '09:00', '09:00', 5, undefined, '2030-01-12');

    // The variant duration wins: 3 days end on D+3.
    const threeDays = await sell(41);
    expect(dayOf(threeDays.booking.end_date)).toBe('2030-01-13');
  });

  describe('QUI-1123 pulido: POS «Editar orden» agenda con la misma regla del POS (resolveEditorSlot)', () => {
    const tour = { id: 40, store_id: STORE, requires_station: false, ...bookable, service_duration_minutes: 2880, service_duration_unit: 'day' };
    const short = { id: 20, store_id: STORE, requires_station: false, ...bookable, service_duration_minutes: 60 };
    const guides = [
      { provider_id: 5, product_id: 40, provider: { id: 5, is_active: true, store_id: STORE } },
      { provider_id: 5, product_id: 20, provider: { id: 5, is_active: true, store_id: STORE } },
    ];
    const resolve = (db: ReturnType<typeof memoryDb>, service: OrderLineBookingsService, input: any) =>
      db.$transaction((tx) => service.resolveEditorSlot(tx, { storeId: STORE, customerId: 9, productVariantId: null, ...input }));

    it('un tour de 2 días agendado desde el editor ocupa 48 h: termina en D+2 a la hora de entrada', async () => {
      const db = memoryDb({ products: [tour], providerServices: guides });
      const { service, availability } = build();
      const booking = { provider_id: 5, date: '2030-01-10', start_time: '09:00', end_time: '09:00' };
      const slot = await resolve(db, service, { productId: 40, booking });
      expect(slot).toEqual({ endDate: '2030-01-12', providerId: 5 });
      expect(booking.end_time).toBe('09:00');
      // Same slot check as the POS sale, with the real end day.
      expect(availability.isSlotAvailable).toHaveBeenCalledWith(40, '2030-01-10', '09:00', '09:00', 5, undefined, '2030-01-12');
    });

    it('QUI-1413: una reserva de estación de 2 días se mueve completa aunque hoy la estación dure 1 día', async () => {
      const finca = { id: 60, store_id: STORE, ...bookable, booking_mode: 'free_booking', requires_station: true, service_duration_minutes: 1440 };
      const db = memoryDb({ products: [finca] });
      const { service } = build();
      const booking = { date: '2030-02-01', start_time: '15:00', end_time: '15:00' };
      const slot = await db.$transaction((tx: any) => {
        tx.service_allocations = {
          findFirst: jest.fn().mockResolvedValue({
            station_id: 4,
            station_terms: { product_id: 60, rules: {} },
            booking: { date: new Date('2030-01-10'), end_date: new Date('2030-01-12'), start_time: '15:00', end_time: '15:00', is_open_ended: false },
          }),
        };
        return service.resolveEditorSlot(tx, { storeId: STORE, customerId: 9, productId: 60, productVariantId: null, booking, excludeBookingId: 7 });
      });
      expect(slot.endDate).toBe('2030-02-03');
    });

    it('la duración de la variante manda (3 días → D+3)', async () => {
      const db = memoryDb({ products: [tour], providerServices: guides, variants: [{ id: 41, product_id: 40, service_duration_minutes: 4320 }] });
      const { service } = build();
      const slot = await resolve(db, service, { productId: 40, productVariantId: 41, booking: { provider_id: 5, date: '2030-01-10', start_time: '09:00', end_time: '09:00' } });
      expect(slot.endDate).toBe('2030-01-13');
    });

    it('el guía con una cita en el segundo día del tour: el editor rechaza con POS_BOOKING_SLOT_TAKEN', async () => {
      const db = memoryDb({
        products: [tour],
        providerServices: guides,
        bookings: [{ id: 1, store_id: STORE, provider_id: 5, date: new Date('2030-01-11'), start_time: '12:00', end_time: '13:00', status: 'confirmed', booking_number: 'BKG-20300111-0001' }],
      });
      const { service } = build();
      await expect(
        resolve(db, service, { productId: 40, booking: { provider_id: 5, date: '2030-01-10', start_time: '09:00', end_time: '09:00' } }),
      ).rejects.toMatchObject({ errorCode: 'POS_BOOKING_SLOT_TAKEN' });
    });

    it('horario no disponible para el profesional: 409 y nada se guarda', async () => {
      const db = memoryDb({ products: [tour], providerServices: guides });
      const { service } = build({ available: false });
      await expect(
        resolve(db, service, { productId: 40, booking: { provider_id: 5, date: '2030-01-10', start_time: '09:00', end_time: '09:00' } }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('reagendar el tour no choca consigo mismo: la reserva que se mueve queda excluida', async () => {
      const db = memoryDb({
        products: [tour],
        providerServices: guides,
        bookings: [{ id: 7, store_id: STORE, provider_id: 5, date: new Date('2030-01-10'), end_date: new Date('2030-01-11'), start_time: '09:00', end_time: '09:00', status: 'confirmed', booking_number: 'BKG-20300110-0001' }],
      });
      const { service, availability } = build();
      const slot = await resolve(db, service, { productId: 40, excludeBookingId: 7, booking: { provider_id: 5, date: '2030-01-11', start_time: '09:00', end_time: '09:00' } });
      expect(slot.endDate).toBe('2030-01-13');
      expect(availability.isSlotAvailable).toHaveBeenCalledWith(40, '2030-01-11', '09:00', '09:00', 5, 7, '2030-01-13');
    });

    it('no regresión: un servicio de 60 min desde el editor guarda la hora que manda la caja y sin end_date', async () => {
      const db = memoryDb({ products: [short], providerServices: guides });
      const { service } = build();
      const booking = { provider_id: 5, date: '2030-01-10', start_time: '10:00', end_time: '11:00' };
      const slot = await resolve(db, service, { productId: 20, booking });
      expect(slot).toEqual({ endDate: null, providerId: 5 });
      expect(booking.end_time).toBe('11:00');
    });
  });

  describe('QUI-1396: aviso al plano de las reservas canceladas con su orden', () => {
    const db = (rows: unknown[]) => ({ bookings: { findMany: jest.fn().mockResolvedValue(rows) } });

    function buildWithTables(announceTableChanged: jest.Mock) {
      const moduleRef = { get: jest.fn().mockReturnValue({ announceTableChanged }) };
      return new OrderLineBookingsService({} as any, {} as any, {} as any, undefined, moduleRef as any);
    }

    it('avisa la mesa de cada reserva y solo consulta las que tienen mesa', async () => {
      const announce = jest.fn();
      const client = db([{ store_id: STORE, table_id: 8 }]);
      await buildWithTables(announce).announceCancelledTables([1, 2], client as any);
      expect(client.bookings.findMany).toHaveBeenCalledWith({
        where: { id: { in: [1, 2] }, table_id: { not: null } },
        select: { store_id: true, table_id: true },
      });
      expect(announce.mock.calls).toEqual([[STORE, 8]]);
    });

    it('sin reservas o sin mesa no avisa', async () => {
      const announce = jest.fn();
      const service = buildWithTables(announce);
      await service.announceCancelledTables([], db([]) as any);
      await service.announceCancelledTables([1], db([]) as any);
      expect(announce).not.toHaveBeenCalled();
    });

    it('un fallo del aviso no se propaga', async () => {
      const announce = jest.fn(() => {
        throw new Error('sse');
      });
      await expect(
        buildWithTables(announce).announceCancelledTables([1], db([{ store_id: STORE, table_id: 8 }]) as any),
      ).resolves.toBeUndefined();
    });
  });

  describe('cancelOrderBookings (P1-1)', () => {
    const station = { requires_station: true };
    const plain = { requires_station: false };
    const orderBookings = () => [
      { id: 1, booking_number: 'BKG-1', store_id: STORE, order_id: 50, product_id: 10, product_variant_id: null, product: station, status: 'confirmed' },
      { id: 2, store_id: STORE, order_id: 50, product_id: 20, product_variant_id: null, product: plain, status: 'confirmed' },
      { id: 3, store_id: STORE, order_id: 50, product_id: 20, product_variant_id: null, product: plain, status: 'pending' },
      { id: 4, store_id: STORE, order_id: 50, product_id: 20, product_variant_id: null, product: plain, status: 'completed' },
      { id: 5, store_id: STORE, order_id: 51, product_id: 20, product_variant_id: null, product: plain, status: 'confirmed' },
    ];

    it('vaciar la orden (sin líneas): cancela todas sus reservas activas', async () => {
      const db = memoryDb({ products, bookings: orderBookings() });
      const { service } = build();
      const cancelled = await db.$transaction((tx) =>
        service.cancelOrderBookings(tx, { storeId: STORE, orderId: 50, keepBookingIds: [], unclaimedLines: [] }),
      );
      expect(cancelled).toEqual({ cancelled: [1, 2, 3], keptWithDeposit: [] });
    });

    it('una línea conservada sin booking_id retiene UNA reserva sin estación de su producto; la de estación nunca', async () => {
      const db = memoryDb({ products, bookings: orderBookings() });
      const { service } = build();
      const cancelled = await db.$transaction((tx) =>
        service.cancelOrderBookings(tx, {
          storeId: STORE,
          orderId: 50,
          keepBookingIds: [],
          unclaimedLines: [{ product_id: 20, product_variant_id: null }, { product_id: 10, product_variant_id: null }],
        }),
      );
      expect(cancelled.cancelled).toEqual([1, 3]);
      expect(db.state.bookings.find((b) => b.id === 2)?.status).toBe('confirmed');
    });

    it('cancela las activas de la orden (con y sin estación) que no se conservan y libera sus asignaciones', async () => {
      const db = memoryDb({ products, bookings: orderBookings() });
      const { service, coordinator } = build();
      const cancelled = await db.$transaction((tx) =>
        service.cancelOrderBookings(tx, { storeId: STORE, orderId: 50, keepBookingIds: [2] }),
      );
      expect(cancelled.cancelled).toEqual([1, 3]);
      expect(db.state.bookings.map((b) => [b.id, b.status])).toEqual([
        [1, 'cancelled'], [2, 'confirmed'], [3, 'cancelled'], [4, 'completed'], [5, 'confirmed'],
      ]);
      expect(coordinator.releaseBooking.mock.calls.map((c) => [c[1], c[2], c[3]])).toEqual([
        [STORE, 1, 'cancelled'],
        [STORE, 3, 'cancelled'],
      ]);
    });

    it('QUI-1151: con el motivo de la orden, cada reserva cancelada lo deja en sus notas internas', async () => {
      const bookings = orderBookings().map((b) => (b.id === 2 ? { ...b, internal_notes: 'Trae casco  ' } : b));
      const db = memoryDb({ products, bookings });
      const { service } = build();
      await db.$transaction((tx) =>
        service.cancelOrderBookings(tx, {
          storeId: STORE,
          orderId: 50,
          cancelReason: '  Cliente desistió  ',
          orderNumber: 'ORD-50',
        }),
      );
      const notes = (id: number) => db.state.bookings.find((b) => b.id === id)?.internal_notes;
      expect(notes(1)).toBe('Cancelada con la orden ORD-50. Motivo: Cliente desistió');
      expect(notes(2)).toBe('Trae casco\nCancelada con la orden ORD-50. Motivo: Cliente desistió');
      // Not cancelled: untouched.
      expect(notes(4)).toBeUndefined();
      expect(notes(5)).toBeUndefined();
    });

    it('QUI-1151: sin motivo no escribe notas (cancelaciones internas como PUT /items)', async () => {
      const db = memoryDb({ products, bookings: orderBookings() });
      const { service } = build();
      await db.$transaction((tx) => service.cancelOrderBookings(tx, { storeId: STORE, orderId: 50 }));
      expect(db.state.bookings.filter((b) => b.status === 'cancelled').map((b) => b.internal_notes)).toEqual([
        undefined, undefined, undefined,
      ]);
    });

    it('con skipWithDeposit conserva la reserva con anticipo y la devuelve para avisar (r2 P2-4)', async () => {
      const db = memoryDb({ products, bookings: orderBookings(), deposits: [{ store_id: STORE, booking_id: 1 }] });
      const { service } = build();
      const cancelled = await db.$transaction((tx) =>
        service.cancelOrderBookings(tx, { storeId: STORE, orderId: 50, skipWithDeposit: true }),
      );
      expect(cancelled).toEqual({ cancelled: [2, 3], keptWithDeposit: [{ id: 1, booking_number: 'BKG-1' }] });
      expect(db.state.bookings.find((b) => b.id === 1)?.status).toBe('confirmed');
    });

    it('QUI-1151: la reserva con anticipo de la orden cancelada se conserva pero libera su estación y profesional', async () => {
      const db = memoryDb({ products, bookings: orderBookings(), deposits: [{ store_id: STORE, booking_id: 1 }] });
      const { service, coordinator } = build();
      await db.$transaction((tx) =>
        service.cancelOrderBookings(tx, { storeId: STORE, orderId: 50, skipWithDeposit: true, cancelReason: 'Cliente desistió', orderNumber: 'ORD-50' }),
      );
      const kept = db.state.bookings.find((b) => b.id === 1);
      // Booking untouched (the memory db has no deposit writer: the deposit is never touched).
      expect(kept?.status).toBe('confirmed');
      expect(kept?.internal_notes).toBeUndefined();
      // Its allocation is released ('released', not 'cancelled': the booking itself lives on).
      expect(coordinator.releaseBooking).toHaveBeenCalledWith(expect.anything(), STORE, 1, 'released');
      expect(coordinator.releaseBooking.mock.calls.map((c) => [c[2], c[3]])).toEqual([
        [1, 'released'],
        [2, 'cancelled'],
        [3, 'cancelled'],
      ]);
    });

    it('con rejectWithDeposit (PUT /items) rechaza con ORDER_BOOKING_HAS_DEPOSIT y no cancela nada (r2 P1)', async () => {
      const db = memoryDb({ products, bookings: orderBookings(), deposits: [{ store_id: STORE, booking_id: 1 }] });
      const { service, coordinator } = build();
      await expect(
        db.$transaction((tx) =>
          service.cancelOrderBookings(tx, { storeId: STORE, orderId: 50, keepBookingIds: [], rejectWithDeposit: true }),
        ),
      ).rejects.toMatchObject({
        errorCode: 'ORDER_BOOKING_HAS_DEPOSIT',
        message: 'La reserva BKG-1 tiene anticipo; cancélala desde Reservas.',
      });
      expect(coordinator.releaseBooking).not.toHaveBeenCalled();
      expect(db.state.bookings.filter((b) => b.status === 'cancelled')).toHaveLength(0);
    });

    it('con rejectWithDeposit y la reserva con anticipo conservada: cancela las demás sin rechazo', async () => {
      const db = memoryDb({ products, bookings: orderBookings(), deposits: [{ store_id: STORE, booking_id: 1 }] });
      const { service } = build();
      const result = await db.$transaction((tx) =>
        service.cancelOrderBookings(tx, { storeId: STORE, orderId: 50, keepBookingIds: [1], rejectWithDeposit: true }),
      );
      expect(result).toEqual({ cancelled: [2, 3], keptWithDeposit: [] });
    });

    it('anular la orden devuelve los cupos del evento de un plan (r2 P1-2)', async () => {
      const planBooking = { id: 7, store_id: STORE, order_id: 50, product_id: 20, product_variant_id: null, product: plain, status: 'confirmed', departure_id: 900, pax_adults: 3, pax_children: 1 };
      const db = memoryDb({ products, bookings: [planBooking], departures: [{ id: 900, store_id: STORE, seats_sold: 4 }] });
      const { service } = build();
      const result = await db.$transaction((tx) =>
        service.cancelOrderBookings(tx, { storeId: STORE, orderId: 50, skipWithDeposit: true }),
      );
      expect(result.cancelled).toEqual([7]);
      expect(db.state.bookings[0].status).toBe('cancelled');
      expect(db.state.departures[0].seats_sold).toBe(0);
    });

    it('PUT /items sin la línea del plan devuelve sus cupos; la reserva conservada no (r2 P1-2)', async () => {
      const bookings = [
        { id: 7, store_id: STORE, order_id: 50, product_id: 20, product_variant_id: null, product: plain, status: 'confirmed', departure_id: 900, pax_adults: 2, pax_children: 0 },
        { id: 8, store_id: STORE, order_id: 50, product_id: 20, product_variant_id: null, product: plain, status: 'confirmed', departure_id: 900, pax_adults: 3, pax_children: 0 },
      ];
      const db = memoryDb({ products, bookings, departures: [{ id: 900, store_id: STORE, seats_sold: 5 }] });
      const { service } = build();
      const result = await db.$transaction((tx) =>
        service.cancelOrderBookings(tx, { storeId: STORE, orderId: 50, keepBookingIds: [8], rejectWithDeposit: true }),
      );
      expect(result.cancelled).toEqual([7]);
      expect(db.state.departures[0].seats_sold).toBe(3);
    });

    it('una reserva que ya cambió de estado no se cancela ni devuelve cupos dos veces (r2 P1-2)', async () => {
      const db = memoryDb({
        products,
        bookings: [{ id: 7, store_id: STORE, order_id: 50, product_id: 20, product_variant_id: null, product: plain, status: 'confirmed', departure_id: 900, pax_adults: 2, pax_children: 0 }],
        departures: [{ id: 900, store_id: STORE, seats_sold: 2 }],
      });
      const { service, coordinator } = build();
      const result = await db.$transaction(async (tx) => {
        // A concurrent cancel lands between the read and the claim.
        const realFindMany = tx.bookings.findMany;
        tx.bookings.findMany = jest.fn(async (args: any) => {
          const rows = await realFindMany(args);
          await tx.bookings.update({ where: { id: 7 }, data: { status: 'cancelled' } });
          return rows;
        });
        return service.cancelOrderBookings(tx, { storeId: STORE, orderId: 50 });
      });
      expect(result.cancelled).toEqual([]);
      expect(coordinator.releaseBooking).not.toHaveBeenCalled();
      expect(db.state.departures[0].seats_sold).toBe(2);
    });

    it('relinkKeptBookings apunta la reserva conservada a la línea recreada', async () => {
      const db = memoryDb({ products, bookings: orderBookings() });
      const { service } = build();
      await db.$transaction((tx) =>
        service.relinkKeptBookings(tx, { storeId: STORE, orderId: 50, links: [{ bookingId: 2, orderItemId: 900 }] }),
      );
      expect(db.state.bookings.find((b) => b.id === 2)?.cart_item_id).toBe('cart-900');
    });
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
    expect(pairLinesToOrderItems(lines, rows)).toEqual([50, 51, 52]);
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
