import { ReservationsService } from './reservations.service';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { recordTriggerEvent } from '../workflows/engine/workflow-trigger.outbox';
import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { planLineShelfPrice } from '../orders/utils/plan-line-price.util';
jest.mock('../workflows/engine/workflow-trigger.outbox', () => ({ recordTriggerEvent: jest.fn().mockResolvedValue(false) }));

/**
 * Smoke tests covering the appointment-design state-machine additions:
 * markArriving / markAttending + the checkIn re-write.
 *
 * Mocks the StorePrismaService and EventEmitter2 by hand so we exercise
 * the public service API without touching the DB.
 */
// Default context for the create() tests below. RequestContextService is
// mocked statically — production code reads user_id from this context, not
// from a 2nd argument on create(). The original spec passed a 2nd argument
// which caused TS2554 arity errors at compile time.
(RequestContextService.getContext as jest.Mock) = jest.fn().mockReturnValue({
  user_id: 1,
  store_id: 1,
  organization_id: 1,
});

// QUI-966: the store checks of the customer/table and the no-show timing have their own
// spec (reservations.qui-966.spec.ts); the fixtures here predate them.
beforeEach(() => {
  jest.spyOn(ReservationsService.prototype as any, 'assertBookingRefsInStore').mockResolvedValue(undefined);
  jest.spyOn(ReservationsService.prototype as any, 'assertBookingStarted').mockResolvedValue(undefined);
});

describe('ReservationsService — state machine (appointments redesign)', () => {
  function buildService() {
    const bookings: any[] = [];
    const prisma: any = {
      bookings: {
        findUnique: jest.fn(({ where }: any) => {
          const found = bookings.find((b) => b.id === where.id);
          return Promise.resolve(found ? { ...found } : null);
        }),
        findFirst: jest.fn(({ where }: any) => {
          const found = bookings.find((b) => b.id === where.id);
          return Promise.resolve(found ? { ...found } : null);
        }),
        findMany: jest.fn(),
        update: jest.fn(({ where, data }: any) => {
          const target = bookings.find((b) => b.id === where.id);
          if (!target) throw new Error('not found');
          Object.assign(target, data);
          return Promise.resolve({ ...target });
        }),
        // QUI-1060: transitions are claimed with a conditional update on the status.
        updateMany: jest.fn(({ where, data }: any) => {
          const target = bookings.find((b) => b.id === where.id && b.status === where.status);
          if (!target) return Promise.resolve({ count: 0 });
          Object.assign(target, data);
          return Promise.resolve({ count: 1 });
        }),
        findUniqueOrThrow: jest.fn(({ where }: any) => Promise.resolve({ ...bookings.find((b) => b.id === where.id) })),
        create: jest.fn(),
      },
      // Staff arrival needs the service or hospitality industry (hotfix agenda por industria).
      stores: { findFirst: jest.fn().mockResolvedValue({ industries: ['service'] }) },
      products: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const emits: any[] = [];
    const eventEmitter: any = {
      emit: jest.fn((name: string, payload: any) => emits.push({ name, payload })),
    };
    const availabilityService = {} as any;
    const ordersService = {} as any;
    const s3Service = { signUrl: jest.fn((u: string) => Promise.resolve(u)) } as any;
    const priceResolverService = {} as any;
    const tablesService = {} as any;
    const tableSessionsService = {} as any;
    // Plan order-truth-and-invoice-tz (Step 6) — writer único de order_events.
    const orderHistory = { record: jest.fn().mockResolvedValue(null) } as any;

    const service = new ReservationsService(
      prisma,
      availabilityService,
      ordersService,
      s3Service,
      eventEmitter,
      priceResolverService,
      tablesService,
      tableSessionsService,
      orderHistory,
    );

    return { service, prisma, bookings, eventEmitter, emits, orderHistory };
  }

  describe('QUI-1396: la reserva avisa al plano de mesas', () => {
    function buildWithTables(booking: Record<string, unknown>) {
      const built = buildService();
      const announceTableChanged = jest.fn();
      (built.service as any).tablesService = {
        getById: jest.fn().mockResolvedValue({ id: 8, store_id: 1, status: 'available' }),
        announceTableChanged,
      };
      built.prisma.tables = { update: jest.fn().mockResolvedValue({}) };
      built.prisma.bookings.update = jest.fn(({ data }: any) => Promise.resolve({ ...booking, ...data }));
      built.bookings.push({ id: 1, store_id: 1, status: 'pending', ...booking } as any);
      (RequestContextService.getContext as jest.Mock).mockReturnValue({ user_id: 1, store_id: 1, organization_id: 1 });
      return { ...built, announceTableChanged };
    }

    it('asignar mesa avisa la nueva y, si cambió, la anterior', async () => {
      const first = buildWithTables({ table_id: null });
      await first.service.assignTable(1, 8);
      expect(first.announceTableChanged.mock.calls).toEqual([[1, 8]]);

      const moved = buildWithTables({ table_id: 7 });
      await moved.service.assignTable(1, 8);
      expect(moved.announceTableChanged.mock.calls).toEqual([[1, 7], [1, 8]]);
    });

    it('cancelar una reserva con mesa avisa; sin mesa, no', async () => {
      const withTable = buildWithTables({ table_id: 7 });
      await (withTable.service as any).transition(1, 'cancelled');
      expect(withTable.announceTableChanged.mock.calls).toEqual([[1, 7]]);

      const without = buildWithTables({ table_id: null });
      await (without.service as any).transition(1, 'cancelled');
      expect(without.announceTableChanged).not.toHaveBeenCalled();
    });

    it('cancelar con anticipo también avisa, y la retención ya anunciada igual', async () => {
      for (const closed of [{ closed: true }, { closed: true, emitted: true }]) {
        const built = buildWithTables({ table_id: 7 });
        (built.service as any).reservationDeposits = { cancelWithDeposit: jest.fn().mockResolvedValue(closed) };
        jest.spyOn(built.service, 'findOne').mockResolvedValue({
          id: 1, store_id: 1, table_id: 7, date: new Date('2030-01-10T00:00:00Z'),
        } as any);
        jest.spyOn(built.service as any, 'releaseBookingOrder').mockResolvedValue(undefined);
        await built.service.cancel(1);
        expect(built.announceTableChanged.mock.calls).toEqual([[1, 7]]);
      }
    });

    it('check-in avisa después de guardar; sin mesa, no', async () => {
      const withTable = buildWithTables({ table_id: 7 });
      withTable.bookings[0].status = 'confirmed';
      withTable.prisma.bookings.update = jest.fn(({ data }: any) =>
        Promise.resolve({ id: 1, store_id: 1, table_id: 7, date: new Date('2030-01-10T00:00:00Z'), ...data }),
      );
      await withTable.service.checkIn(1, 'customer');
      expect(withTable.announceTableChanged.mock.calls).toEqual([[1, 7]]);
      expect(withTable.announceTableChanged.mock.invocationCallOrder[0]).toBeGreaterThan(
        withTable.prisma.bookings.update.mock.invocationCallOrder[0],
      );

      const without = buildWithTables({ table_id: null });
      without.bookings[0].status = 'confirmed';
      await without.service.checkIn(1, 'customer');
      expect(without.announceTableChanged).not.toHaveBeenCalled();
    });

    it('un fallo del aviso no tumba la acción', async () => {
      const built = buildWithTables({ table_id: 7 });
      built.announceTableChanged.mockImplementation(() => {
        throw new Error('sse');
      });
      await expect((built.service as any).transition(1, 'cancelled')).resolves.toMatchObject({
        status: 'cancelled',
      });
    });
  });

  it('findOne returns the series position and size of a recurring booking (S19 "Serie i/n")', async () => {
    const { service, prisma, bookings } = buildService();
    bookings.push({ id: 1, status: 'confirmed', series_id: 4, series_index: 2, series: { id: 4, occurrences: 6, frequency: 'weekly' } });
    const result: any = await service.findOne(1);
    expect(prisma.bookings.findFirst.mock.calls[0][0].include.series).toEqual({
      select: { id: true, occurrences: true, frequency: true },
    });
    expect(result.series).toEqual({ id: 4, occurrences: 6, frequency: 'weekly' });
    expect(result.series_index).toBe(2);
  });

  describe('QUI-1090 B7: prestador pendiente en reserva libre', () => {
    const withProduct = (ctx: any, product: any, assignment: any = { provider: { id: 7, is_active: true } }) => {
      ctx.prisma.products.findFirst = jest.fn().mockResolvedValue(product);
      ctx.prisma.provider_services = { findFirst: jest.fn().mockResolvedValue(assignment) };
      return ctx;
    };

    it('una reserva libre sin prestador recibe uno al iniciar', async () => {
      const ctx = withProduct(buildService(), { booking_mode: 'free_booking', requires_station: false });
      ctx.bookings.push({ id: 1, status: 'confirmed', product_id: 10, provider_id: null });
      await ctx.service.start(1, { provider_id: 7 });
      expect(ctx.bookings[0]).toMatchObject({ provider_id: 7, status: 'in_progress' });
      expect(ctx.emits.find((e: any) => e.name === 'booking.started').payload.provider_id).toBe(7);
    });

    it('P2-5: si la transición falla, el prestador no queda cambiado', async () => {
      const ctx = withProduct(buildService(), { booking_mode: 'free_booking', requires_station: false });
      ctx.bookings.push({ id: 1, status: 'confirmed', product_id: 10, provider_id: null });
      ctx.prisma.bookings.updateMany = jest.fn().mockResolvedValue({ count: 0 });
      await expect(ctx.service.start(1, { provider_id: 7 })).rejects.toThrow('cambió de estado');
      expect(ctx.prisma.bookings.update).not.toHaveBeenCalled();
      expect(ctx.bookings[0]).toMatchObject({ provider_id: null, status: 'confirmed' });
    });

    it('iniciar sin cuerpo funciona como siempre', async () => {
      const ctx = withProduct(buildService(), { booking_mode: 'free_booking', requires_station: false });
      ctx.bookings.push({ id: 1, status: 'confirmed', product_id: 10, provider_id: null });
      await ctx.service.start(1);
      expect(ctx.bookings[0]).toMatchObject({ provider_id: null, status: 'in_progress' });
    });

    it('rechaza un prestador que no ofrece el servicio, sin iniciar', async () => {
      const ctx = withProduct(buildService(), { booking_mode: 'free_booking', requires_station: false }, null);
      ctx.bookings.push({ id: 1, status: 'confirmed', product_id: 10, provider_id: null });
      await expect(ctx.service.start(1, { provider_id: 9 })).rejects.toBeInstanceOf(BadRequestException);
      expect(ctx.bookings[0]).toMatchObject({ provider_id: null, status: 'confirmed' });
    });

    it('S6: cambia el prestador de una reserva libre sin reagendar ni emitir eventos', async () => {
      const ctx = withProduct(buildService(), { booking_mode: 'free_booking', requires_station: false });
      ctx.bookings.push({ id: 1, status: 'confirmed', product_id: 10, provider_id: 3, date: '2026-09-01', start_time: '10:00' });
      const result: any = await ctx.service.assignProvider(1, 7);
      expect(ctx.bookings[0]).toMatchObject({ provider_id: 7, status: 'confirmed', date: '2026-09-01', start_time: '10:00' });
      expect(result.provider_id).toBe(7);
      expect(ctx.emits).toHaveLength(0);
    });

    it('S6: se asigna también con el servicio en curso y se puede quitar (null)', async () => {
      const ctx = withProduct(buildService(), { booking_mode: 'free_booking', requires_station: false });
      ctx.bookings.push({ id: 1, status: 'in_progress', product_id: 10, provider_id: null });
      await ctx.service.assignProvider(1, 7);
      expect(ctx.bookings[0]).toMatchObject({ provider_id: 7, status: 'in_progress' });
      await ctx.service.assignProvider(1, null);
      expect(ctx.bookings[0].provider_id).toBeNull();
      expect(ctx.prisma.provider_services.findFirst).toHaveBeenCalledTimes(1);
    });

    it('S6: no cambia el prestador de una reserva cerrada ni con profesional obligatorio', async () => {
      const closed = withProduct(buildService(), { booking_mode: 'free_booking', requires_station: false });
      closed.bookings.push({ id: 1, status: 'completed', product_id: 10, provider_id: 3 });
      await expect(closed.service.assignProvider(1, 7)).rejects.toBeInstanceOf(BadRequestException);
      expect(closed.bookings[0].provider_id).toBe(3);

      const required = withProduct(buildService(), { booking_mode: 'provider_required', requires_station: false });
      required.bookings.push({ id: 1, status: 'confirmed', product_id: 10, provider_id: 3 });
      await expect(required.service.assignProvider(1, 7)).rejects.toBeInstanceOf(BadRequestException);
      expect(required.bookings[0].provider_id).toBe(3);
    });

    it('S6: rechaza un prestador inactivo o que no ofrece el servicio', async () => {
      const ctx = withProduct(buildService(), { booking_mode: 'free_booking', requires_station: false }, {
        provider: { id: 9, is_active: false },
      });
      ctx.bookings.push({ id: 1, status: 'confirmed', product_id: 10, provider_id: null });
      await expect(ctx.service.assignProvider(1, 9)).rejects.toBeInstanceOf(BadRequestException);
      expect(ctx.bookings[0].provider_id).toBeNull();
    });

    it('con profesional obligatorio no se cambia al iniciar (se reagenda)', async () => {
      const ctx = withProduct(buildService(), { booking_mode: 'provider_required', requires_station: false });
      ctx.bookings.push({ id: 1, status: 'confirmed', product_id: 10, provider_id: 3 });
      await expect(ctx.service.start(1, { provider_id: 7 })).rejects.toBeInstanceOf(BadRequestException);
      expect(ctx.bookings[0]).toMatchObject({ provider_id: 3, status: 'confirmed' });
    });
  });

  it('markArriving only allows confirmed → arriving', async () => {
    const { service, bookings } = buildService();
    bookings.push({ id: 1, status: 'confirmed' });
    await service.markArriving(1);
    expect(bookings[0].status).toBe('arriving');
  });

  it('markArriving rejects pending → arriving (must pass through confirmed first)', async () => {
    const { service, bookings } = buildService();
    bookings.push({ id: 1, status: 'pending' });
    await expect(service.markArriving(1)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('markAttending only allows arriving → attending y recarga la cola', async () => {
    const { service, bookings, emits } = buildService();
    bookings.push({ id: 1, status: 'arriving', date: new Date('2026-07-18T00:00:00Z') });
    await service.markAttending(1);
    expect(bookings[0].status).toBe('attending');
    // Entrar a atención saca a la persona de la cola: posiciones y aviso al
    // siguiente se recalculan igual que en el check-in.
    expect(emits.find((e) => e.name === 'booking.arrival_recorded')?.payload.date).toBe(
      '2026-07-18',
    );
  });

  it('salir de la cola (arriving → attending) recarga la cola una sola vez', async () => {
    const { service, bookings, emits } = buildService();
    bookings.push({ id: 1, status: 'arriving', date: new Date('2026-07-18T00:00:00Z') });
    await service.markAttending(1);
    const queueEmits = emits.filter((e) => e.name === 'booking.arrival_recorded');
    expect(queueEmits.length).toBe(1);
    expect(queueEmits[0].payload).toEqual(
      expect.objectContaining({ booking_id: 1, date: '2026-07-18' }),
    );
  });

  it('entrar a la cola (confirmed → arriving) no recalcula la cola', async () => {
    const { service, bookings, emits } = buildService();
    bookings.push({ id: 1, status: 'confirmed', date: new Date('2026-07-18T00:00:00Z') });
    await service.markArriving(1);
    expect(emits.find((e) => e.name === 'booking.arrival_recorded')).toBeUndefined();
  });

  it('markAttending rejects confirmed → attending (must go through arriving)', async () => {
    const { service, bookings } = buildService();
    bookings.push({ id: 1, status: 'confirmed' });
    await expect(service.markAttending(1)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('checkIn from confirmed writes arrival_at, trans to arriving, and emits both events', async () => {
    const { service, bookings, emits } = buildService();
    bookings.push({
      id: 1,
      status: 'confirmed',
      booking_number: 'BKG-1',
      customer: { first_name: 'Juan', last_name: 'Pérez' },
      product: { name: 'Corte' },
      provider: { id: 7 },
      date: new Date('2026-07-18T00:00:00Z'),
    });
    const result = await service.checkIn(1, 'customer');
    expect(result.arrival_at).toBeInstanceOf(Date);
    expect(result.status).toBe('arriving');
    expect(emits.map((e) => e.name).sort()).toEqual([
      'booking.arrival_recorded',
      'booking.checked_in',
    ]);
  });

  it('checkIn from arriving is idempotent (does not re-emit arrival_recorded)', async () => {
    const { service, bookings, emits } = buildService();
    const prevArrival = new Date();
    bookings.push({
      id: 1,
      status: 'arriving',
      booking_number: 'BKG-1',
      arrival_at: prevArrival,
      checked_in_at: prevArrival,
      customer: { first_name: 'A', last_name: 'B' },
      product: { name: 'S' },
      date: new Date('2026-07-18T00:00:00Z'),
    });
    await service.checkIn(1, 'customer');
    // arrival_recorded must NOT be re-emitted on idempotent calls.
    expect(emits.find((e) => e.name === 'booking.arrival_recorded')).toBeUndefined();
  });

  it('checkIn rejects when status is pending', async () => {
    const { service, bookings } = buildService();
    bookings.push({ id: 1, status: 'pending', customer: {}, product: {}, date: new Date() });
    await expect(service.checkIn(1, 'staff')).rejects.toBeInstanceOf(BadRequestException);
  });
});

/**
 * QUI-649 — the reservation+order creation invariant: a reservation that
 * does not pass `order_id` nor `skip_order_creation` MUST end up linked to
 * a freshly-created order. The two tests below pin the behaviour so a
 * future refactor cannot silently re-introduce the orphan-reservation bug.
 *
 * These tests mock the lower layer (Prisma transaction, OrdersService) by
 * hand, following the same pattern as the state-machine suite above.
 */
describe('ReservationsService — create (QUI-649 atomicity)', () => {
  /**
   * Build a service instance with hand-rolled mocks for the create flow.
   * The transaction callback is executed synchronously by the mocked
   * `prisma.$transaction` so we can assert on its return value. If the
   * callback throws, the in-memory `bookings` array is left empty, which
   * is the visible equivalent of a Prisma rollback.
   */
  function buildServiceForCreate(servicePlans?: any) {
    const bookings: any[] = [];
    const products: any[] = [
      {
        id: 100,
        name: 'Corte de cabello',
        base_price: '25000.00',
        is_on_sale: false,
        sale_price: null,
        track_inventory: false,
        requires_booking: true,
        booking_mode: 'slot',
      },
    ];
    const customers: any[] = [{ id: 1, first_name: 'Lola', last_name: 'Pérez' }];
    const providers: any[] = [];

    const txBookings: any[] = [];

    const prisma: any = {
      // QUI-1068: create() reads the store timezone; null falls back to the default.
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (callback: any) => {
        // Run the callback with a `tx` proxy that re-uses the same prisma
        // methods. When the callback throws, we leave `txBookings` empty
        // — that's how we simulate a rollback without a real DB.
        const txProxy = {
          bookings: {
            // QUI-1090 P1-2 / QUI-966: re-check of the provider's agenda (overlap) inside the transaction.
            findMany: jest.fn(() => Promise.resolve([])),
            create: jest.fn(({ data }: any) => {
              const created = {
                id: 999,
                ...data,
                status: 'confirmed',
                product: products.find((p) => p.id === data.product_id) ?? { name: 'Corte de cabello' },
                customer: customers.find((c) => c.id === data.customer_id) ?? { first_name: 'Lola', last_name: 'Pérez' },
              };
              txBookings.push(created);
              bookings.push({ ...created });
              return Promise.resolve(created);
            }),
            update: jest.fn(({ where, data }: any) => {
              const target = bookings.find((b) => b.id === where.id);
              if (!target) throw new Error('not found');
              Object.assign(target, data);
              return Promise.resolve(target);
            }),
            findFirst: jest.fn(({ where }: any = {}) => {
              const found = bookings.find((b) => b.id === (where?.id ?? 999));
              return Promise.resolve(found ? { ...found } : null);
            }),
            findUnique: jest.fn(({ where }: any = {}) => {
              const found = bookings.find((b) => b.id === (where?.id ?? 999));
              return Promise.resolve(found ? { ...found } : null);
            }),
          },
        };
        return callback(txProxy);
      }),
      bookings: {
        create: jest.fn(({ data }: any) => {
          const created = {
            id: 999,
            ...data,
            status: 'confirmed',
            product: products.find((p) => p.id === data.product_id) ?? { name: 'Corte de cabello' },
            customer: customers.find((c) => c.id === data.customer_id) ?? { first_name: 'Lola', last_name: 'Pérez' },
          };
          bookings.push(created);
          return Promise.resolve(created);
        }),
        update: jest.fn(({ where, data }: any) => {
          const target = bookings.find((b) => b.id === where.id);
          if (!target) throw new Error('not found');
          Object.assign(target, data);
          return Promise.resolve(target);
        }),
        findFirst: jest.fn(({ where }: any = {}) => {
          const found = bookings.find((b) => b.id === (where?.id ?? 999));
          return Promise.resolve(found ? { ...found } : null);
        }),
        findUnique: jest.fn(({ where }: any = {}) => {
          const found = bookings.find((b) => b.id === (where?.id ?? 999));
          return Promise.resolve(found ? { ...found } : null);
        }),
      },
      products: {
        findFirst: jest.fn(({ where }: any) => {
          // Honor deletedAt filter: the real service passes a where
          // clause that includes `deletedAt: null`.
          return Promise.resolve(
            products.find((p) => p.id === where.id) ?? null,
          );
        }),
      },
      // QUI-1089: orders of store 1 (the context store); 888 is another store's.
      orders: {
        findFirst: jest.fn(({ where }: any) =>
          Promise.resolve(where.id !== 888 && where.store_id === 1 ? { id: where.id } : null),
        ),
      },
      users: {
        findUnique: jest.fn(({ where }: any) =>
          Promise.resolve(customers.find((c) => c.id === where.id) ?? null),
        ),
      },
      providers: {
        findFirst: jest.fn(() =>
          Promise.resolve(providers[0] ?? null),
        ),
      },
      provider_schedules: {
        findMany: jest.fn(() => Promise.resolve([])),
      },
      provider_exceptions: {
        findMany: jest.fn(() => Promise.resolve([])),
      },
      store_schedules: {
        findFirst: jest.fn(() => Promise.resolve(null)),
      },
      bookings_business_hours: {
        findFirst: jest.fn(() => Promise.resolve(null)),
      },
      // The auto-create-order path runs `this.prisma.tables.updateMany` to
      // mark the table as reserved when `dto.table_id` is set. We don't
      // pass table_id in these tests, but the prisma client is still
      // accessed for the `bookings.update` that re-loads with the
      // BOOKING_INCLUDE.
      tables: {
        updateMany: jest.fn(() => Promise.resolve({ count: 0 })),
      },
    };

    const emits: any[] = [];
    const eventEmitter: any = {
      emit: jest.fn((name: string, payload: any) =>
        emits.push({ name, payload }),
      ),
    };

    // Mock OrdersService.create to return a synthetic order. Tests that
    // want the order creation to FAIL pass a different mock.
    let orderCreateImpl: any = jest.fn(() =>
      Promise.resolve({
        id: 555,
        order_number: 'ORD-TEST-1',
      }),
    );
    const ordersService: any = {
      create: jest.fn((...args: any[]) => orderCreateImpl(...args)),
    };

    const availabilityService = {
      isSlotAvailable: jest.fn(() => Promise.resolve(true)),
      validateNoOverlapForCustomer: jest.fn(() => Promise.resolve(true)),
      validateSlotAvailability: jest.fn(() => Promise.resolve(true)),
    } as any;

    const s3Service = {
      signUrl: jest.fn((u: string) => Promise.resolve(u)),
    } as any;

    const priceResolverService = {
      resolvePrice: jest.fn(() => ({
        unitPrice: 25000,
        finalPrice: 25000,
      })),
    } as any;

    const tablesService = {} as any;
    const tableSessionsService = {} as any;
    // Plan order-truth-and-invoice-tz (Step 6) — writer único de order_events.
    const orderHistory = { record: jest.fn().mockResolvedValue(null) } as any;

    const service = new ReservationsService(
      prisma,
      availabilityService,
      ordersService,
      s3Service,
      eventEmitter,
      priceResolverService,
      tablesService,
      tableSessionsService,
      orderHistory,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      servicePlans,
    );

    return {
      service,
      prisma,
      bookings,
      availabilityService,
      txBookings,
      products,
      customers,
      ordersService,
      eventEmitter,
      emits,
      orderHistory,
      setOrderCreateImpl: (impl: any) => {
        orderCreateImpl = impl;
      },
    };
  }

  /**
   * Minimal DTO shape that the create() method accepts. We only pass the
   * fields the new tests need; the rest of the DTO is optional in the
   * service signature (with `?` markers in TS).
   */
  const baseDto: any = {
    customer_id: 1,
    product_id: 100,
    date: '2099-09-01',
    start_time: '10:00',
    end_time: '11:00',
    channel: 'pos' as const,
  };

  it('QUI-649: a POS reservation without order_id nor skip_order_creation auto-creates the linked order', async () => {
    const ctx = buildServiceForCreate();
    const result = await ctx.service.create(baseDto);

    // The reservation was persisted.
    expect(ctx.bookings.length).toBe(1);
    const created = ctx.bookings[0];
    expect(created.customer_id).toBe(1);
    expect(created.product_id).toBe(100);

    // The auto-create path fired.
    expect(ctx.ordersService.create).toHaveBeenCalledTimes(1);
    const orderCallArgs = ctx.ordersService.create.mock.calls[0];
    expect(orderCallArgs[0].customer_id).toBe(1);
    expect(orderCallArgs[0].items[0].product_id).toBe(100);
    expect(orderCallArgs[1]).toBe(1); // creatingUser

    // The order_id was persisted back onto the booking — this is the
    // invariant the ticket is about.
    expect(created.order_id).toBe(555);

    // The booking.event fired with channel=pos.
    const createdEmits = ctx.emits.filter((e) => e.name === 'booking.created');
    expect(createdEmits).toHaveLength(1);
    expect(createdEmits[0].payload.channel).toBe('pos');
  });

  it('QUI-649: skip_order_creation=true disables the auto-link (legacy callers)', async () => {
    const ctx = buildServiceForCreate();
    const result = await ctx.service.create(
      { ...baseDto, skip_order_creation: true },
    );

    expect(ctx.bookings.length).toBe(1);
    expect(ctx.ordersService.create).not.toHaveBeenCalled();
    expect(ctx.bookings[0].order_id).toBeNull();
  });

  /**
   * Ticket B (criterio QUI-1168): as a receptionist booking a professional who
   * attends simultaneous services at the very same time as another of their
   * bookings, the booking is saved; without that permission it is refused.
   */
  describe('Ticket B — profesional con servicios simultáneos a la misma hora', () => {
    function withProviderTaken(
      ctx: any,
      concurrent: boolean,
      taken: { start_time: string; end_time: string } = { start_time: '10:00', end_time: '11:00' },
    ) {
      ctx.prisma.provider_services = {
        findFirst: jest.fn().mockResolvedValue({ provider: { id: 7, is_active: true } }),
      };
      const original = ctx.prisma.$transaction.getMockImplementation();
      ctx.prisma.$transaction.mockImplementation((callback: any) =>
        original((tx: any) =>
          callback({
            ...tx,
            bookings: {
              ...tx.bookings,
              findMany: jest.fn().mockResolvedValue([
                { date: new Date('2099-09-01T00:00:00.000Z'), end_date: null, ...taken },
              ]),
            },
            service_providers: {
              findFirst: jest.fn().mockResolvedValue({ allows_concurrent_services: concurrent }),
            },
          }),
        ),
      );
    }

    it('con simultáneos permitidos guarda la segunda cita a la misma hora', async () => {
      const ctx = buildServiceForCreate();
      withProviderTaken(ctx, true);

      await ctx.service.create({ ...baseDto, provider_id: 7, skip_order_creation: true });

      expect(ctx.bookings).toHaveLength(1);
      expect(ctx.bookings[0]).toMatchObject({ provider_id: 7, start_time: '10:00' });
    });

    it('sin simultáneos la rechaza: el horario ya no está disponible', async () => {
      const ctx = buildServiceForCreate();
      withProviderTaken(ctx, false);

      await expect(
        ctx.service.create({ ...baseDto, provider_id: 7, skip_order_creation: true }),
      ).rejects.toThrow('El horario ya no está disponible (reservado por otro usuario)');
      expect(ctx.bookings).toHaveLength(0);
    });

    it('QUI-966: también rechaza una cita que se cruza a medias (10:30-11:30 contra 10:00-11:00)', async () => {
      const ctx = buildServiceForCreate();
      withProviderTaken(ctx, false, { start_time: '10:30', end_time: '11:30' });

      await expect(
        ctx.service.create({ ...baseDto, provider_id: 7, skip_order_creation: true }),
      ).rejects.toThrow('El horario ya no está disponible (reservado por otro usuario)');
      expect(ctx.bookings).toHaveLength(0);
    });

    it('QUI-966: una cita que empieza justo cuando termina la otra no se cruza', async () => {
      const ctx = buildServiceForCreate();
      withProviderTaken(ctx, false, { start_time: '11:00', end_time: '12:00' });

      await ctx.service.create({ ...baseDto, provider_id: 7, skip_order_creation: true });
      expect(ctx.bookings).toHaveLength(1);
    });
  });

  it('QUI-649: a passed order_id attaches the reservation to that order, not a new one', async () => {
    const ctx = buildServiceForCreate();
    await ctx.service.create(
      { ...baseDto, order_id: 777 },
    );

    expect(ctx.bookings.length).toBe(1);
    expect(ctx.ordersService.create).not.toHaveBeenCalled();
    // The order_id is set on the booking, but in a real DB the caller
    // would have to assert the link themselves; the auto-link is skipped
    // because the caller provided their own order_id.
  });

  it('QUI-1089: an order_id of another store is rejected and no booking is created', async () => {
    const ctx = buildServiceForCreate();
    await expect(ctx.service.create({ ...baseDto, order_id: 888 })).rejects.toMatchObject({
      errorCode: 'BOOKING_ORDER_STORE_001',
    });
    expect(ctx.bookings.length).toBe(0);
  });

  it('QUI-1089: the order_id is checked against the store in context', async () => {
    const ctx = buildServiceForCreate();
    await ctx.service.create({ ...baseDto, order_id: 777 });
    expect(ctx.prisma.orders.findFirst).toHaveBeenCalledWith({
      where: { id: 777, store_id: 1 },
      select: { id: true },
    });
  });

  describe('QUI-1090 B6: servicios por días sin hora', () => {
    const twoDays = {
      id: 100,
      name: 'Tour 2 días',
      base_price: '500000.00',
      is_on_sale: false,
      sale_price: null,
      track_inventory: false,
      requires_booking: true,
      booking_mode: 'free_booking',
      service_duration_minutes: 2880,
      plan_duration_days: null,
    };
    const { start_time: _s, end_time: _e, ...dtoWithoutTime } = baseDto;

    it('se crea sin start_time con la hora de llegada y la respuesta la informa', async () => {
      const ctx = buildServiceForCreate();
      ctx.products[0] = { ...twoDays, service_arrival_time: '08:00' };
      const result: any = await ctx.service.create({ ...dtoWithoutTime });
      expect(ctx.bookings).toHaveLength(1);
      expect(ctx.bookings[0]).toMatchObject({ start_time: '08:00', end_time: '08:00' });
      expect(new Date(ctx.bookings[0].end_date).toISOString().slice(0, 10)).toBe('2099-09-03');
      expect(result.product.service_arrival_time).toBe('08:00');
    });

    it('sin hora de llegada no inventa una hora: ocupa días completos desde las 00:00', async () => {
      const ctx = buildServiceForCreate();
      ctx.products[0] = { ...twoDays, service_arrival_time: null };
      await ctx.service.create({ ...dtoWithoutTime });
      expect(ctx.bookings[0]).toMatchObject({ start_time: '00:00', end_time: '00:00' });
      expect(new Date(ctx.bookings[0].end_date).toISOString().slice(0, 10)).toBe('2099-09-03');
    });

    it('T1: en el canal online la hora recibida (00:00–23:59) se normaliza a días completos', async () => {
      const ctx = buildServiceForCreate();
      ctx.products[0] = { ...twoDays, service_arrival_time: null };
      await ctx.service.create({ ...baseDto, start_time: '00:00', end_time: '23:59', channel: 'ecommerce' as any });
      expect(ctx.bookings[0]).toMatchObject({ start_time: '00:00', end_time: '00:00' });
      expect(new Date(ctx.bookings[0].end_date).toISOString().slice(0, 10)).toBe('2099-09-03');
    });

    it('T1: en POS/panel la hora que se manda se respeta (B6 sin cambios)', async () => {
      const ctx = buildServiceForCreate();
      ctx.products[0] = { ...twoDays, service_arrival_time: null };
      await ctx.service.create({ ...baseDto, start_time: '10:00', end_time: '10:00' });
      expect(ctx.bookings[0]).toMatchObject({ start_time: '10:00', end_time: '10:00' });
    });

    it('P1-2: en POS/panel un servicio por días con profesional exige la hora y no crea nada sin ella', async () => {
      const ctx = buildServiceForCreate();
      ctx.products[0] = { ...twoDays, booking_mode: 'provider_required' };
      await expect(ctx.service.create({ ...dtoWithoutTime })).rejects.toMatchObject({
        errorCode: 'SERVICE_BOOKING_START_TIME_001',
        message: 'Elige la hora de inicio.',
      });
      expect(ctx.bookings).toHaveLength(0);
    });

    it('P1-2: con profesional y hora, la franja se conserva y se valida (no se fuerza 00:00)', async () => {
      const ctx = buildServiceForCreate();
      ctx.products[0] = { ...twoDays, booking_mode: 'provider_required', service_arrival_time: '06:00' };
      ctx.prisma.provider_services = {
        findFirst: jest.fn().mockResolvedValue({ provider: { id: 5, is_active: true } }),
      };
      await ctx.service.create({ ...baseDto, provider_id: 5, start_time: '09:00', end_time: '09:00' });
      expect(ctx.availabilityService.isSlotAvailable).toHaveBeenCalled();
      expect(ctx.availabilityService.isSlotAvailable.mock.calls[0].slice(1, 3)).toEqual(['2099-09-01', '09:00']);
      expect(ctx.bookings[0]).toMatchObject({ start_time: '09:00' });
    });

    it('P1-1: en el canal online un servicio por días con profesional conserva la franja elegida', async () => {
      const ctx = buildServiceForCreate();
      ctx.products[0] = { ...twoDays, booking_mode: 'provider_required' };
      ctx.prisma.provider_services = {
        findFirst: jest.fn().mockResolvedValue({ provider: { id: 5, is_active: true } }),
      };
      await ctx.service.create({ ...baseDto, provider_id: 5, start_time: '09:00', end_time: '09:00', channel: 'ecommerce' as any });
      expect(ctx.bookings[0]).toMatchObject({ start_time: '09:00', end_time: '09:00' });
    });

    it('P1-1: un servicio por días con estación exige la hora en cualquier canal', async () => {
      const ctx = buildServiceForCreate();
      ctx.products[0] = { ...twoDays, requires_station: true };
      await expect(ctx.service.create({ ...dtoWithoutTime, channel: 'ecommerce' as any })).rejects.toMatchObject({
        errorCode: 'SERVICE_BOOKING_START_TIME_001',
      });
      expect(ctx.bookings).toHaveLength(0);
    });

    it('un servicio de horas sigue exigiendo start_time', async () => {
      const ctx = buildServiceForCreate();
      ctx.products[0] = { ...twoDays, service_duration_minutes: 60 };
      await expect(ctx.service.create({ ...dtoWithoutTime })).rejects.toMatchObject({ errorCode: 'SERVICE_BOOKING_START_TIME_001' });
      expect(ctx.bookings).toHaveLength(0);
    });
  });

  // QUI-1123 — a service of N days runs exactly N x 24 h from its entry. The end
  // comes from the duration, never from the end date/time the client sends.
  describe('QUI-1123: servicio de N días = N × 24 h desde la entrada', () => {
    const withProvider = (minutes: number) => {
      const ctx = buildServiceForCreate();
      ctx.products[0] = {
        ...ctx.products[0],
        booking_mode: 'provider_required',
        service_duration_minutes: minutes,
        service_duration_unit: 'day',
      };
      ctx.prisma.provider_services = {
        findFirst: jest.fn().mockResolvedValue({ provider: { id: 5, is_active: true } }),
      };
      return ctx;
    };
    const endDayOf = (booking: any) => new Date(booking.end_date).toISOString().slice(0, 10);

    it('2 días entrando a las 09:00 terminan en D+2 a las 09:00 aunque el formulario mande una fecha fin D+1', async () => {
      const ctx = withProvider(2880);
      await ctx.service.create({
        ...baseDto,
        provider_id: 5,
        start_time: '09:00',
        end_time: '09:00',
        end_date: '2099-09-02', // "inclusive" end date of the old form: one day short
      });
      expect(ctx.bookings[0]).toMatchObject({ start_time: '09:00', end_time: '09:00' });
      expect(endDayOf(ctx.bookings[0])).toBe('2099-09-03');
      // The availability check validates the whole span (D -> D+2).
      expect(ctx.availabilityService.isSlotAvailable.mock.calls[0][6]).toBe('2099-09-03');
    });

    it('3 días entrando a las 15:30 terminan en D+3 a las 15:30; una hora fin distinta se corrige', async () => {
      const ctx = withProvider(3 * 1440);
      await ctx.service.create({ ...baseDto, provider_id: 5, start_time: '15:30', end_time: '18:00' });
      expect(ctx.bookings[0]).toMatchObject({ start_time: '15:30', end_time: '15:30' });
      expect(endDayOf(ctx.bookings[0])).toBe('2099-09-04');
    });

    it('servicios de horas siguen igual: 12 h que cruzan la medianoche terminan en D+1 y 1 h no tiene fecha fin', async () => {
      const twelve = withProvider(720);
      twelve.products[0].service_duration_unit = 'hour';
      await twelve.service.create({ ...baseDto, provider_id: 5, start_time: '15:00', end_time: '03:00' });
      expect(twelve.bookings[0]).toMatchObject({ start_time: '15:00', end_time: '03:00' });
      expect(endDayOf(twelve.bookings[0])).toBe('2099-09-02');

      const hour = withProvider(60);
      hour.products[0].service_duration_unit = 'hour';
      await hour.service.create({ ...baseDto, provider_id: 5, start_time: '10:00', end_time: '11:00' });
      expect(hour.bookings[0]).toMatchObject({ start_time: '10:00', end_time: '11:00' });
      expect(hour.bookings[0].end_date ?? null).toBeNull();
    });
  });

  it('QUI-1090 B9: reserva libre — 50 reservas a la misma hora no fallan', async () => {
    const ctx = buildServiceForCreate();
    ctx.products[0] = { ...ctx.products[0], booking_mode: 'free_booking' };
    for (let i = 0; i < 50; i++) {
      await ctx.service.create({ ...baseDto, skip_order_creation: true });
    }
    expect(ctx.bookings).toHaveLength(50);
    expect(ctx.bookings.every((b) => b.provider_id == null)).toBe(true);
  });

  describe('QUI-1090 S1: el cupo de un evento fijo se respeta también en reserva libre', () => {
    const freePlan = {
      id: 100,
      name: 'Tour en grupo',
      base_price: '400000.00',
      is_on_sale: false,
      sale_price: null,
      track_inventory: false,
      requires_booking: true,
      requires_station: false,
      booking_mode: 'free_booking',
      product_type: 'service',
      service_pricing_type: 'package',
      plan_duration_days: 2,
      plan_departure_mode: 'fixed',
      plan_min_pax: 1,
      plan_max_pax: 10,
    };
    const { start_time: _s, end_time: _e, ...dtoWithoutTime } = baseDto;

    function plansWithCapacity(capacity: number) {
      let sold = 0;
      return {
        resolveBooking: jest.fn(async (_product: any, input: any) => ({
          date: input.date,
          endDate: '2099-09-02',
          departureId: input.departure_id,
          paxAdults: input.pax_adults ?? 1,
          paxChildren: 0,
          totalPax: input.pax_adults ?? 1,
          price: 400000,
          priceSource: 'tier',
        })),
        reserveSeatsInTx: jest.fn(async (_tx: any, args: any) => {
          if (sold + args.pax > capacity) {
            throw Object.assign(new Error('sin cupo'), { errorCode: 'SERVICE_PLAN_008' });
          }
          sold += args.pax;
        }),
      };
    }

    it('evento con cupo 2 acepta 2 reservas y rechaza la 3.ª sin persistirla', async () => {
      const plans = plansWithCapacity(2);
      const ctx = buildServiceForCreate(plans);
      ctx.products[0] = { ...freePlan };
      const dto = { ...dtoWithoutTime, departure_id: 7, pax_adults: 1 };
      await ctx.service.create(dto);
      await ctx.service.create(dto);
      await expect(ctx.service.create(dto)).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_008' });
      expect(plans.reserveSeatsInTx).toHaveBeenCalledTimes(3);
      expect(plans.reserveSeatsInTx).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ departureId: 7, pax: 1 }),
      );
    });
  });

  it('S21: a booking that crosses midnight is stored with end_date = D+1', async () => {
    const ctx = buildServiceForCreate();
    await ctx.service.create({ ...baseDto, start_time: '23:00', end_time: '01:00' });

    expect(ctx.bookings[0].end_time).toBe('01:00');
    expect(ctx.bookings[0].end_date).toEqual(new Date('2099-09-02'));
    expect(ctx.bookings[0].is_open_ended).toBe(false);
  });

  it('S21: a daytime booking keeps end_date null', async () => {
    const ctx = buildServiceForCreate();
    await ctx.service.create(baseDto);

    expect(ctx.bookings[0].end_date).toBeNull();
  });

  it('S21: an open-ended booking on a service without station is rejected', async () => {
    const ctx = buildServiceForCreate();
    await expect(
      ctx.service.create({ ...baseDto, end_time: undefined, is_open_ended: true }),
    ).rejects.toThrow(/sin hora de fin/);
    expect(ctx.bookings.length).toBe(0);
  });

  it('QUI-649: when ordersService.create throws, the reservation is NOT persisted (atomicity)', async () => {
    const ctx = buildServiceForCreate();
    ctx.setOrderCreateImpl(() =>
      Promise.reject(new Error('inventory short for variant X')),
    );

    await expect(
      ctx.service.create(baseDto),
    ).rejects.toThrow(/inventory short/);

    // The reservation was rolled back: nothing in the in-memory store.
    expect(ctx.bookings.length).toBe(0);
    expect(ctx.ordersService.create).toHaveBeenCalledTimes(1);
    expect(ctx.prisma.$transaction).not.toHaveBeenCalled();
  });

  /**
   * Hotfix post-PR-576: el plan invierte el orden — la orden se crea
   * ANTES de la transacción (autocommit). Si la transacción falla, la
   * compensación cancela la orden vía OrdersService.update. Esta guarda
   * afirma el invariante "reserva y orden nacen juntas o no nacen" en
   * la dirección contraria del original.
   */
  it('hotfix 576: when the booking tx fails, the pre-created order is cancelled (compensation)', async () => {
    const ctx = buildServiceForCreate();
    // Make $transaction throw AFTER ordersService.create returns successfully.
    ctx.prisma.$transaction = jest.fn(() =>
      Promise.reject(new ConflictException('slot no longer available')),
    );

    const updateSpy = jest.fn(() => Promise.resolve({ id: 555, state: 'cancelled' }));
    ctx.ordersService.update = updateSpy;

    await expect(ctx.service.create(baseDto)).rejects.toThrow(/slot no longer/);

    // The order was created (autocommit succeeded).
    expect(ctx.ordersService.create).toHaveBeenCalledTimes(1);
    // The compensation cancelled the order via update.
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith(555, expect.objectContaining({ state: 'cancelled' }));
    // No booking persisted.
    expect(ctx.bookings.length).toBe(0);
  });

  it('rechaza reservar un Insumo: 422 PROD_NATURE_NOT_SELLABLE, sin orden ni reserva', async () => {
    const ctx = buildServiceForCreate();
    ctx.products[0].usage_nature = 'supply';

    await expect(ctx.service.create(baseDto)).rejects.toMatchObject({
      errorCode: 'PROD_NATURE_NOT_SELLABLE',
    });
    expect(ctx.ordersService.create).not.toHaveBeenCalled();
    expect(ctx.bookings.length).toBe(0);
  });

  it('Flujos P1.1: booking.created se registra con la transacción de la reserva', async () => {
    (recordTriggerEvent as jest.Mock).mockClear();
    const ctx = buildServiceForCreate();

    await ctx.service.create(baseDto);

    expect(recordTriggerEvent).toHaveBeenCalledTimes(1);
    expect(recordTriggerEvent).toHaveBeenCalledWith(
      expect.objectContaining({ bookings: expect.any(Object) }),
      'booking.created',
      expect.objectContaining({
        booking_id: 999,
        customer_id: 1,
        start_time: '10:00',
      }),
    );
  });

  it('Flujos P1.1: si el evento falla, no queda reserva persistida', async () => {
    const ctx = buildServiceForCreate();
    (recordTriggerEvent as jest.Mock).mockRejectedValueOnce(new Error('outbox down'));

    await expect(ctx.service.create(baseDto)).rejects.toThrow('outbox down');
  });

  /**
   * u6-11 · Como dueño que llega a Vendix con su agenda, quiero cargar mis citas
   * futuras sin que ningún cliente reciba un mensaje ese día.
   */
  describe('u6-11: citas importadas del sistema anterior', () => {
    const imported = { source: 'import', notify: false, status: 'confirmed' } as const;
    const importedDto = { ...baseDto, skip_order_creation: true };

    /** The transaction of the harness, with what the import also reads and writes. */
    function buildImport({ taken = [] as object[], concurrent = false } = {}) {
      const ctx = buildServiceForCreate();
      const logs: any[] = [];
      const written: any[] = [];
      const original = ctx.prisma.$transaction.getMockImplementation();
      ctx.prisma.$transaction.mockImplementation((callback: any) =>
        original((tx: any) =>
          callback({
            ...tx,
            bookings: {
              ...tx.bookings,
              create: jest.fn((args: any) => {
                written.push(args.data);
                return tx.bookings.create(args).then((row: any) => Object.assign(row, { status: args.data.status }));
              }),
              findMany: jest.fn().mockResolvedValue(taken),
            },
            service_providers: { findFirst: jest.fn().mockResolvedValue({ allows_concurrent_services: concurrent }) },
            booking_reminder_logs: { createMany: jest.fn(async ({ data }: any) => logs.push(...data)) },
          }),
        ),
      );
      return { ...ctx, logs, written };
    }

    beforeEach(() => (recordTriggerEvent as jest.Mock).mockClear());

    it('notify: false → cero disparos de Flujos y cero avisos; sin orden y confirmada', async () => {
      const ctx = buildImport();
      await ctx.service.create(importedDto, imported);
      expect(ctx.written).toEqual([expect.objectContaining({ status: 'confirmed', customer_id: 1, order_id: null })]);
      expect(recordTriggerEvent).not.toHaveBeenCalled();
      expect(ctx.emits).toEqual([]);
      expect(ctx.ordersService.create).not.toHaveBeenCalled();
    });

    it('sin la opción, igual que hoy: pendiente, un disparo, un aviso y ningún recordatorio marcado', async () => {
      const ctx = buildImport();
      await ctx.service.create(importedDto);
      expect(ctx.written[0].status).toBe('pending');
      expect(ctx.written[0]).not.toHaveProperty('contact_name');
      expect(recordTriggerEvent).toHaveBeenCalledTimes(1);
      expect(ctx.emits.map((e: any) => e.name)).toEqual(['booking.created']);
      expect(ctx.logs).toEqual([]);
    });

    it('guarda el contacto de una cita sin cliente', async () => {
      const ctx = buildImport();
      const contact = { name: 'Ana Ruiz', phone: '3001234567', email: null };
      await ctx.service.create({ ...importedDto, customer_id: undefined }, { ...imported, contact });
      expect(ctx.written[0]).toMatchObject({ contact_name: 'Ana Ruiz', contact_phone: '3001234567', contact_email: null });
    });

    describe('recordatorios que caerían el día de la carga', () => {
      // 10:00 in Bogotá.
      beforeEach(() => jest.useFakeTimers({ now: new Date('2099-08-31T15:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout'] }));
      afterEach(() => jest.useRealTimers());

      it('la cita de mañana no recibe hoy el de 24 horas; el de 1 hora sigue', async () => {
        const ctx = buildImport();
        await ctx.service.create({ ...importedDto, date: '2099-09-01', start_time: '18:00', end_time: '19:00' }, imported);
        const keys = ctx.logs.map((l: any) => l.reminder_key);
        // The ones of 48 hours and a week were already late: nobody would send them.
        expect(keys).toEqual(['24h']);
        expect(ctx.logs[0]).toMatchObject({ booking_id: 999, store_id: 1, channel: 'import' });
      });

      it('una cita de dentro de un mes conserva todos sus recordatorios', async () => {
        const ctx = buildImport();
        await ctx.service.create({ ...importedDto, date: '2099-10-01' }, imported);
        expect(ctx.logs).toEqual([]);
      });
    });

    it('`notify: false` solo calla una importación: cualquier otra reserva avisa como siempre', async () => {
      const ctx = buildImport();
      await ctx.service.create(importedDto, { notify: false });
      expect(recordTriggerEvent).toHaveBeenCalledTimes(1);
      expect(ctx.emits.map((e: any) => e.name)).toEqual(['booking.created']);
      expect(ctx.logs).toEqual([]);
    });

    describe('servicio con estación', () => {
      function buildStation(charge: () => Promise<void>) {
        const ctx = buildImport();
        ctx.products[0].requires_station = true;
        const service = ctx.service as any;
        service.allocationCoordinator = { allocateBooking: jest.fn().mockResolvedValue({ id: 1, station_id: 4 }) };
        service.quoteBookingInTx = jest.fn().mockResolvedValue(null);
        service.reservationDeposits = { startInTx: jest.fn().mockResolvedValue(null), announceDeposit: jest.fn(), assertChargeMet: jest.fn(charge) };
        service.transition = jest.fn(async (id: number, status: string) => ({ id, status }));
        return { ...ctx, service };
      }

      it('confirmada: nace pendiente, se confirma en su estación y nadie se entera', async () => {
        const { service, written, emits } = buildStation(async () => undefined);
        expect(await service.create(importedDto, imported)).toMatchObject({ id: 999, status: 'confirmed' });
        expect(written[0].status).toBe('pending');
        expect(service.transition).toHaveBeenCalledWith(999, 'confirmed');
        expect(emits).toEqual([]);
        expect(recordTriggerEvent).not.toHaveBeenCalled();
      });

      it('la estación pide un anticipo: queda pendiente, y la importación la recibe como creada', async () => {
        const { service, emits } = buildStation(async () => { throw new Error('Falta el anticipo'); });
        expect(await service.create(importedDto, imported)).toMatchObject({ id: 999, status: 'pending' });
        expect(service.transition).not.toHaveBeenCalled();
        expect(emits).toEqual([]);
      });
    });

    it('un servicio de reserva libre también respeta la agenda de su profesional', async () => {
      const taken = [{ date: new Date('2099-09-01T00:00:00.000Z'), end_date: null, start_time: '10:00', end_time: '11:00' }];
      for (const [concurrent, enters] of [[false, false], [true, true]] as const) {
        const ctx = buildImport({ taken, concurrent });
        ctx.products[0].booking_mode = 'free_booking';
        ctx.prisma.provider_services = { findFirst: jest.fn().mockResolvedValue({ provider: { id: 7, is_active: true } }) };
        const booking = ctx.service.create({ ...importedDto, provider_id: 7 }, imported);
        if (enters) await expect(booking).resolves.toBeDefined();
        else await expect(booking).rejects.toThrow('El horario ya no está disponible');
      }
    });

    it('con profesional obligatorio y ninguno libre se rechaza: nunca entra sin responsable', async () => {
      const ctx = buildImport();
      ctx.products[0].booking_mode = 'provider_required';
      ctx.prisma.provider_services = { findMany: jest.fn().mockResolvedValue([{ provider: { id: 7, is_active: true } }]) };
      ctx.availabilityService.getAvailableProvidersForSlot = jest.fn().mockResolvedValue([]);
      await expect(ctx.service.create(importedDto, imported)).rejects.toThrow('El horario solicitado no está disponible');
      expect(ctx.bookings).toHaveLength(0);
    });

    it('deshacer la importación la cancela sin avisar a nadie', async () => {
      const ctx = buildImport();
      const service = ctx.service as any;
      service.transition = jest.fn().mockResolvedValue({ id: 5, status: 'cancelled' });
      await service.cancelImported(5);
      expect(service.transition).toHaveBeenCalledWith(5, 'cancelled');
      expect(ctx.emits).toEqual([]);
      expect(recordTriggerEvent).not.toHaveBeenCalled();
    });
  });

  it('acepta reservar un producto de Venta', async () => {
    const ctx = buildServiceForCreate();
    ctx.products[0].usage_nature = 'sale';

    await ctx.service.create(baseDto);

    expect(ctx.bookings.length).toBe(1);
    expect(ctx.bookings[0].product_id).toBe(100);
  });
});
describe('ReservationsService.confirmHold — hold expirado', () => {
  function build(requires_station: boolean) {
    const expired = {
      id: 7,
      store_id: 1,
      product_id: 3,
      status: 'pending',
      expires_at: new Date(Date.now() - 60_000),
    };
    const prisma: any = {
      bookings: {
        findFirst: jest.fn().mockResolvedValue({ ...expired }),
        delete: jest.fn().mockResolvedValue(expired),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue(expired),
      },
      products: {
        findFirst: jest.fn().mockResolvedValue({ requires_station }),
      },
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const coordinator: any = { releaseBooking: jest.fn().mockResolvedValue(undefined) };
    const service = new ReservationsService(
      prisma,
      {} as any,
      {} as any,
      { signUrl: jest.fn((u: string) => Promise.resolve(u)) } as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      { record: jest.fn() } as any,
      coordinator,
    );
    return { service, prisma, coordinator };
  }

  it('producto sin estación: elimina la reserva y lanza BadRequest', async () => {
    const { service, prisma, coordinator } = build(false);
    await expect(service.confirmHold(7)).rejects.toThrow(BadRequestException);
    await expect(service.confirmHold(7)).rejects.toThrow(
      'La reserva temporal ha expirado. Por favor selecciona un horario nuevamente.',
    );
    expect(prisma.bookings.deleteMany).toHaveBeenCalledWith({ where: { id: 7 } });
    expect(prisma.bookings.delete).not.toHaveBeenCalled();
    expect(prisma.bookings.update).not.toHaveBeenCalled();
    expect(coordinator.releaseBooking).not.toHaveBeenCalled();
  });

  it('r5 P3-4: hold de plan vencido; solo la confirmación que borra la fila devuelve los cupos y la otra recibe el mensaje amable', async () => {
    const { service, prisma } = build(false);
    prisma.bookings.findFirst.mockResolvedValue({
      id: 7, store_id: 1, product_id: 3, status: 'pending', expires_at: new Date(Date.now() - 60_000),
      departure_id: 2, pax_adults: 3, pax_children: 1,
    });
    // First confirmation claims the row; the concurrent second one finds it already gone.
    prisma.bookings.deleteMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });

    await expect(service.confirmHold(7)).rejects.toThrow('La reserva temporal ha expirado');
    await expect(service.confirmHold(7)).rejects.toThrow('La reserva temporal ha expirado');

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    expect(prisma.bookings.delete).not.toHaveBeenCalled();
  });

  it('producto con estación: libera la asignación, cancela y lanza STATION_011', async () => {
    const { service, prisma, coordinator } = build(true);
    await expect(service.confirmHold(7)).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'STATION_011' }),
    });
    expect(coordinator.releaseBooking).toHaveBeenCalled();
    expect(prisma.bookings.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'cancelled' }) }),
    );
    expect(prisma.bookings.delete).not.toHaveBeenCalled();
  });
});

describe('ReservationsService.hold — provider_id del técnico', () => {
  function build(providerAssignment: { id: number } | null) {
    const prisma: any = {
      products: {
        findFirst: jest.fn().mockResolvedValue({
          id: 3,
          name: 'Corte',
          requires_booking: true,
          requires_station: false,
          booking_mode: 'free_booking',
        }),
      },
      provider_services: {
        findFirst: jest.fn().mockResolvedValue(providerAssignment),
      },
      orders: {
        findFirst: jest.fn(({ where }: any) =>
          Promise.resolve(where.id !== 888 && where.store_id === 1 ? { id: where.id } : null),
        ),
      },
      bookings: {
        create: jest.fn().mockResolvedValue({ id: 11 }),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const service = new ReservationsService(
      prisma,
      {} as any,
      {} as any,
      { signUrl: jest.fn((u: string) => Promise.resolve(u)) } as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      { record: jest.fn() } as any,
    );
    jest.spyOn(service as any, 'generateBookingNumber').mockResolvedValue('BK-1');
    jest.spyOn(service as any, 'mapBooking').mockImplementation(async (b: any) => b);
    return { service, prisma };
  }

  const dto = {
    customer_id: 1,
    product_id: 3,
    date: '2026-11-02',
    start_time: '09:00',
    end_time: '09:30',
    provider_id: 99,
  };

  it('rechaza un técnico que no es de la tienda (u otro servicio / inactivo) y no crea la reserva', async () => {
    const { service, prisma } = build(null);
    await expect(service.hold(dto)).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.provider_services.findFirst).toHaveBeenCalledWith({
      where: {
        provider_id: 99,
        product_id: 3,
        provider: { store_id: 1, is_active: true },
      },
      select: { id: true },
    });
    expect(prisma.bookings.create).not.toHaveBeenCalled();
  });

  it('QUI-1089: rechaza vincular el hold a una orden de otra tienda y no crea la reserva', async () => {
    const { service, prisma } = build({ id: 5 });
    await expect(service.hold({ ...dto, order_id: 888 })).rejects.toMatchObject({
      errorCode: 'BOOKING_ORDER_STORE_001',
    });
    expect(prisma.bookings.create).not.toHaveBeenCalled();
  });

  it('QUI-1089: acepta el hold con una orden de la misma tienda', async () => {
    const { service, prisma } = build({ id: 5 });
    await service.hold({ ...dto, order_id: 42 });
    expect(prisma.bookings.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ order_id: 42 }) }),
    );
  });

  it('QUI-966 (P3-1): un apartado con número de reserva repetido se reintenta con otro número; si sigue chocando responde 409', async () => {
    const clash = Object.assign(new Error('Unique constraint failed on the fields: (`booking_number`)'), {
      code: 'P2002', meta: { target: ['booking_number'] },
    });
    const retried = build({ id: 5 });
    const numbers = jest.spyOn(retried.service as any, 'generateBookingNumber')
      .mockResolvedValueOnce('BK-1').mockResolvedValueOnce('BK-2');
    retried.prisma.bookings.create.mockRejectedValueOnce(clash);
    await expect(retried.service.hold(dto)).resolves.toMatchObject({ id: 11 });
    expect(numbers).toHaveBeenCalledTimes(2);
    expect(retried.prisma.bookings.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ booking_number: 'BK-2' }) }),
    );

    const exhausted = build({ id: 5 });
    exhausted.prisma.bookings.create.mockRejectedValue(clash);
    await expect(exhausted.service.hold(dto)).rejects.toMatchObject({ errorCode: 'SERVICE_BOOKING_CONCURRENCY_001' });
    expect(exhausted.prisma.bookings.create).toHaveBeenCalledTimes(5);
  });

  it('guarda el técnico cuando es de la tienda y ofrece el servicio', async () => {
    const { service, prisma } = build({ id: 5 });
    await service.hold(dto);
    expect(prisma.bookings.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ provider_id: 99, store_id: 1 }) }),
    );
  });
});

describe('ReservationsService.hold — free_booking multi-day tour (hotfix)', () => {
  function build(product: Record<string, unknown>) {
    const prisma: any = {
      products: {
        findFirst: jest.fn().mockResolvedValue({
          id: 3,
          name: 'Tour',
          requires_booking: true,
          requires_station: false,
          ...product,
        }),
      },
      product_variants: { findFirst: jest.fn().mockResolvedValue(null) },
      bookings: {
        create: jest.fn().mockResolvedValue({ id: 11 }),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const availability = { isSlotAvailable: jest.fn().mockResolvedValue(true) };
    const service = new ReservationsService(
      prisma,
      availability as any,
      {} as any,
      { signUrl: jest.fn((u: string) => Promise.resolve(u)) } as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      { record: jest.fn() } as any,
    );
    jest.spyOn(service as any, 'generateBookingNumber').mockResolvedValue('BK-1');
    jest.spyOn(service as any, 'mapBooking').mockImplementation(async (b: any) => b);
    return { service, prisma };
  }

  // The slot AvailabilityService offers for a 2880 min tour: opening 09:00 -> 09:00 two days later.
  const dto = { customer_id: 1, product_id: 3, date: '2026-11-02', start_time: '09:00', end_time: '09:00' };

  it('accepts the opening-time departure and stores end_date = start + duration (D+2)', async () => {
    const { service, prisma } = build({ booking_mode: 'free_booking', service_duration_minutes: 2880 });
    await service.hold({ ...dto });
    // QUI-1090 (T1): online, the hour of a by-date service is normalized to the full day.
    expect(prisma.bookings.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ end_date: new Date('2026-11-04'), start_time: '00:00', end_time: '00:00' }),
      }),
    );
  });

  it('keeps the legacy end_date rule for a same-length overnight service (D+1)', async () => {
    const { service, prisma } = build({ booking_mode: 'free_booking', service_duration_minutes: 1440 });
    await service.hold({ ...dto });
    expect(prisma.bookings.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ end_date: new Date('2026-11-03') }) }),
    );
  });

  it('QUI-1123 pulido: a variant of another product is rejected in Spanish', async () => {
    const { service, prisma } = build({ booking_mode: 'free_booking', service_duration_minutes: 2880 });
    await expect(service.hold({ ...dto, product_variant_id: 99 } as any)).rejects.toThrow('La variante no pertenece al producto');
    expect(prisma.bookings.create).not.toHaveBeenCalled();
  });
});

describe('ReservationsService.hold — QUI-1090 T1: servicios por días sin hora en el canal online', () => {
  function build(product: Record<string, unknown>) {
    const prisma: any = {
      products: {
        findFirst: jest.fn().mockResolvedValue({
          id: 3,
          name: 'Tour 2 días',
          requires_booking: true,
          requires_station: false,
          booking_mode: 'free_booking',
          service_duration_minutes: 2880,
          service_pricing_type: 'per_session',
          plan_duration_days: null,
          service_arrival_time: null,
          ...product,
        }),
      },
      product_variants: { findFirst: jest.fn().mockResolvedValue(null) },
      bookings: { create: jest.fn().mockResolvedValue({ id: 11 }), findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const availability = { isSlotAvailable: jest.fn().mockResolvedValue(true) };
    const service = new ReservationsService(
      prisma,
      availability as any,
      {} as any,
      { signUrl: jest.fn((u: string) => Promise.resolve(u)) } as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      { record: jest.fn() } as any,
    );
    jest.spyOn(service as any, 'generateBookingNumber').mockResolvedValue('BK-1');
    jest.spyOn(service as any, 'mapBooking').mockImplementation(async (b: any) => b);
    return { service, prisma, availability };
  }
  const base = { customer_id: 1, product_id: 3, date: '2026-11-02' } as any;
  const fullDay = expect.objectContaining({
    data: expect.objectContaining({ start_time: '00:00', end_time: '00:00', end_date: new Date('2026-11-04') }),
  });

  it('un servicio de 2 días se aparta sin hora y ocupa días completos (00:00 → 00:00 del día siguiente al último)', async () => {
    const { service, prisma } = build({});
    await service.hold({ ...base });
    expect(prisma.bookings.create).toHaveBeenCalledWith(fullDay);
  });

  it('la hora 00:00–23:59 del frontend anterior se ignora y se normaliza igual', async () => {
    const { service, prisma } = build({});
    await service.hold({ ...base, start_time: '00:00', end_time: '23:59' });
    expect(prisma.bookings.create).toHaveBeenCalledWith(fullDay);
  });

  it('con hora de llegada configurada el inicio es esa hora (regla de B6)', async () => {
    const { service, prisma } = build({ service_arrival_time: '08:00' });
    await service.hold({ ...base, start_time: '00:00', end_time: '23:59' });
    expect(prisma.bookings.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ start_time: '08:00', end_time: '08:00', end_date: new Date('2026-11-04') }),
      }),
    );
  });

  it('un servicio por hora sin hora se sigue rechazando', async () => {
    const { service, prisma } = build({ service_duration_minutes: 60 });
    await expect(service.hold({ ...base })).rejects.toMatchObject({ errorCode: 'SERVICE_BOOKING_START_TIME_001' });
    expect(prisma.bookings.create).not.toHaveBeenCalled();
  });

  it('un servicio por días con profesional conserva la franja recibida y la valida', async () => {
    const { service, prisma, availability } = build({ booking_mode: 'provider_required' });
    await service.hold({ ...base, start_time: '09:00', end_time: '09:00' });
    expect(availability.isSlotAvailable).toHaveBeenCalledWith(3, '2026-11-02', '09:00', '09:00', undefined, undefined, '2026-11-04');
    expect(prisma.bookings.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ start_time: '09:00' }) }),
    );
  });

  it('P1-1: un servicio por días con profesional sin hora se rechaza con un mensaje humano', async () => {
    const { service, prisma } = build({ booking_mode: 'provider_required' });
    await expect(service.hold({ ...base })).rejects.toMatchObject({ message: 'Elige la hora de inicio.' });
    expect(prisma.bookings.create).not.toHaveBeenCalled();
  });

  it('T5: un servicio por días con estación sigue pidiendo franja', async () => {
    const { service, prisma } = build({ requires_station: true });
    await expect(service.hold({ ...base })).rejects.toMatchObject({ errorCode: 'SERVICE_BOOKING_START_TIME_001' });
    expect(prisma.bookings.create).not.toHaveBeenCalled();
  });
});

/**
 * QUI-972 — reschedule may move the booking to another professional
 * (e.g. the current one has no schedule configured). The new provider
 * must offer the service and be active; availability is validated
 * against the target provider.
 */
describe('ReservationsService.reschedule — provider change (QUI-972)', () => {
  function build(opts: { assignment?: any; slotAvailable?: boolean } = {}) {
    const bookings: any[] = [
      {
        id: 7,
        store_id: 1,
        product_id: 10,
        provider_id: 1,
        customer_id: 3,
        status: 'pending',
        date: new Date('2099-11-02T00:00:00Z'),
        start_time: '08:00',
        end_time: '08:30',
        product: { name: 'Corte' },
        customer: { first_name: 'Ana', last_name: 'Ruiz' },
      },
    ];
    const prisma: any = {
      bookings: {
        findFirst: jest.fn(({ where }: any) =>
          Promise.resolve(bookings.find((b) => b.id === where.id) ?? null),
        ),
        update: jest.fn(({ where, data }: any) => {
          const target = bookings.find((b) => b.id === where.id);
          Object.assign(target, data);
          return Promise.resolve({ ...target });
        }),
      },
      products: {
        findFirst: jest.fn().mockResolvedValue({ requires_station: false }),
      },
      store_settings: {
        findUnique: jest.fn().mockResolvedValue(null),
        // QUI-966: reschedule reads the store timezone (null = default).
        findFirst: jest.fn().mockResolvedValue(null),
      },
      provider_services: {
        findFirst: jest
          .fn()
          .mockResolvedValue(
            'assignment' in opts
              ? opts.assignment
              : { provider: { id: 2, is_active: true } },
          ),
      },
      booking_reminder_logs: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const availabilityService: any = {
      isSlotAvailable: jest
        .fn()
        .mockResolvedValue(opts.slotAvailable ?? true),
      validateNoOverlapForCustomer: jest.fn().mockResolvedValue(undefined),
    };
    const service = new ReservationsService(
      prisma,
      availabilityService,
      {} as any,
      { signUrl: jest.fn((u: string) => Promise.resolve(u)) } as any,
      eventEmitter as any,
      {} as any,
      {} as any,
      {} as any,
      { record: jest.fn().mockResolvedValue(null) } as any,
    );
    return { service, prisma, bookings, availabilityService, eventEmitter };
  }
  const eventEmitter = { emit: jest.fn() };
  beforeEach(() => eventEmitter.emit.mockClear());

  const dto = { date: '2099-11-03', start_time: '09:00', end_time: '09:30' };

  it('QUI-1196: a direct reschedule announces booking.rescheduled without via_request (the customer is told)', async () => {
    const { service } = build();
    await service.reschedule(7, dto as any);
    const call = eventEmitter.emit.mock.calls.find(([name]) => name === 'booking.rescheduled');
    expect(call?.[1]).toEqual(expect.objectContaining({ booking_id: expect.any(Number), new_date: '2099-11-03' }));
    expect(call?.[1].via_request).toBeUndefined();
  });

  it('QUI-1361: reabrir el pedido de un crédito cancelado se rechaza y la cita no se mueve; de contado se reabre', async () => {
    const open = (payment_form: string) => {
      const h = build();
      h.bookings[0].order_id = 90;
      h.prisma.orders = {
        findUnique: jest.fn().mockResolvedValue({ id: 90, state: 'cancelled', store_id: 1, order_number: 'O-90', payment_form, stores: { organization_id: 2 } }),
        update: jest.fn(),
      };
      return h;
    };
    const credit = open('2');
    await expect(credit.service.reschedule(7, { ...dto, reopen_order: true } as any))
      .rejects.toMatchObject({ errorCode: 'ORD_CREDIT_REACTIVATE_REQUIRED_001' });
    expect(credit.prisma.bookings.update).not.toHaveBeenCalled();
    expect(credit.prisma.orders.update).not.toHaveBeenCalled();

    const cash = open('1');
    await cash.service.reschedule(7, { ...dto, reopen_order: true } as any);
    expect(cash.prisma.orders.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ state: 'processing' }),
    }));
  });

  it('u6-11: mover una cita, directo o al aprobar la solicitud, le devuelve los recordatorios que la importación calló', async () => {
    const quiet = { where: { booking_id: 7, store_id: 1, channel: 'import' } };
    const direct = build();
    await direct.service.reschedule(7, dto as any);
    expect(direct.prisma.booking_reminder_logs.deleteMany.mock.calls).toEqual([[quiet]]);

    const asked = build();
    asked.prisma.booking_reschedule_requests = {
      findUnique: jest.fn().mockResolvedValue({
        id: 3, booking_id: 7, status: 'pending', requested_date: new Date('2099-11-03T00:00:00Z'), requested_start_time: '09:00', requested_end_time: '09:30',
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    };
    await asked.service.approveRescheduleRequest(3, { decidedByUserId: 1 });
    expect(asked.prisma.booking_reminder_logs.deleteMany.mock.calls).toEqual([[quiet]]);
  });

  it('keeps the provider when dto has no provider_id', async () => {
    const { service, prisma, availabilityService } = build();
    await service.reschedule(7, dto as any);
    expect(prisma.bookings.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.not.objectContaining({ provider_id: expect.anything() }),
      }),
    );
    expect(availabilityService.isSlotAvailable).toHaveBeenCalledWith(
      10,
      '2099-11-03',
      '09:00',
      '09:30',
      1,
      7,
      // QUI-1060: end day of the new slot (null = same day).
      null,
    );
  });

  it('moves the booking to another active provider offering the service', async () => {
    const { service, prisma, availabilityService } = build();
    const result = await service.reschedule(7, { ...dto, provider_id: 2 } as any);
    expect(prisma.bookings.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ provider_id: 2 }),
      }),
    );
    expect(availabilityService.isSlotAvailable).toHaveBeenCalledWith(
      10,
      '2099-11-03',
      '09:00',
      '09:30',
      2,
      7,
      // QUI-1060: end day of the new slot (null = same day).
      null,
    );
    expect(result.provider_id).toBe(2);
  });

  it.each([
    ['not offering the service', null],
    ['inactive', { provider: { id: 2, is_active: false } }],
  ])('rejects with 400 when the provider is %s', async (_label, assignment) => {
    const { service, prisma } = build({ assignment });
    await expect(
      service.reschedule(7, { ...dto, provider_id: 2 } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.bookings.update).not.toHaveBeenCalled();
  });

  it('QUI-1060: un servicio de varios días se reagenda con su día de fin real (D+2) y se valida en todo el tramo', async () => {
    const { service, prisma, availabilityService } = build();
    prisma.products.findFirst.mockResolvedValue({ requires_station: false, booking_mode: 'provider_required', service_duration_minutes: 2880 });
    await service.reschedule(7, { date: '2099-11-03', start_time: '09:00', end_time: '09:00' } as any);
    expect(availabilityService.isSlotAvailable).toHaveBeenCalledWith(10, '2099-11-03', '09:00', '09:00', 1, 7, '2099-11-05');
    expect(prisma.bookings.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ end_date: new Date('2099-11-05') }) }),
    );
  });

  it('QUI-1123: al aprobar una solicitud, un servicio de 2 días conserva 48 h exactas aunque la solicitud traiga otra hora fin', async () => {
    const { service, prisma, availabilityService } = build();
    prisma.products.findFirst.mockResolvedValue({ requires_station: false, booking_mode: 'provider_required', service_duration_minutes: 2880 });
    const request = {
      id: 3, booking_id: 7, status: 'pending', requested_date: new Date('2099-11-03T00:00:00Z'),
      requested_start_time: '09:00', requested_end_time: '18:00',
    };
    prisma.booking_reschedule_requests = {
      findUnique: jest.fn().mockResolvedValue(request),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    };
    await service.approveRescheduleRequest(3, { decidedByUserId: 1 });
    // QUI-1196: the customer already gets «Reprogramación aprobada»; not a second notice.
    expect(eventEmitter.emit).toHaveBeenCalledWith('booking.rescheduled', expect.objectContaining({ via_request: true }));
    expect(availabilityService.isSlotAvailable).toHaveBeenCalledWith(10, '2099-11-03', '09:00', '09:00', 1, 7, '2099-11-05');
    expect(prisma.bookings.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ start_time: '09:00', end_time: '09:00', end_date: new Date('2099-11-05') }),
      }),
    );
  });

  it('propagates slot conflicts for the target provider', async () => {
    const { service } = build({ slotAvailable: false });
    await expect(
      service.reschedule(7, { ...dto, provider_id: 2 } as any),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('ReservationsService.getCalendar — overnight bookings (S21 / A14)', () => {
  const build = (rows: any[]) => {
    const prisma: any = { bookings: { findMany: jest.fn().mockResolvedValue(rows) } };
    const service = new ReservationsService(
      prisma,
      {} as any,
      {} as any,
      { signUrl: jest.fn((u: string) => Promise.resolve(u)) } as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    return { service, prisma };
  };
  const query = { date_from: '2026-03-06', date_to: '2026-03-07' } as any;

  it('lists an overnight booking under its start day and its end day', async () => {
    const { service, prisma } = build([
      { id: 1, date: new Date('2026-03-06'), end_date: new Date('2026-03-07'), start_time: '23:00', end_time: '01:00' },
    ]);
    const grouped = await service.getCalendar(query);

    expect(grouped['2026-03-06'].map((b: any) => b.id)).toEqual([1]);
    expect(grouped['2026-03-07'].map((b: any) => b.id)).toEqual([1]);
    // QUI-1060: the third branch fetches multi-day bookings that cover the whole range.
    expect(prisma.bookings.findMany.mock.calls[0][0].where.OR).toHaveLength(3);
  });

  it('QUI-1060: lists a multi-day booking under every day it covers inside the range', async () => {
    const { service } = build([
      { id: 4, date: new Date('2026-03-05'), end_date: new Date('2026-03-09'), start_time: '08:00', end_time: '18:00' },
    ]);
    const grouped = await service.getCalendar(query);

    expect(Object.keys(grouped)).toEqual(['2026-03-06', '2026-03-07']);
  });

  it('keeps a daytime booking on a single day', async () => {
    const { service } = build([
      { id: 2, date: new Date('2026-03-06'), end_date: null, start_time: '10:00', end_time: '11:00' },
    ]);
    const grouped = await service.getCalendar(query);

    expect(Object.keys(grouped)).toEqual(['2026-03-06']);
  });

  it('does not list a booking under an end day outside the requested range', async () => {
    const { service } = build([
      { id: 3, date: new Date('2026-03-07'), end_date: new Date('2026-03-08'), start_time: '23:00', end_time: '01:00' },
    ]);
    const grouped = await service.getCalendar(query);

    expect(Object.keys(grouped)).toEqual(['2026-03-07']);
  });
});

/**
 * Station deposits (S3, S15, S17, A1, A12). The deposits collaborator is a hand-made
 * double: its own rules live in reservation-deposits.service.spec.ts. Every touched
 * method also proves that a booking without a deposit behaves as before.
 */
describe('ReservationsService — station deposits', () => {
  const stationProduct = {
    id: 100,
    name: 'Cava 3',
    requires_booking: true,
    requires_station: true,
    booking_mode: 'free_booking',
    base_price: '400000',
    is_on_sale: false,
    sale_price: null,
    track_inventory: false,
    usage_nature: 'sale',
    is_ingredient: false,
    is_sellable: true,
    service_duration_minutes: 60,
  };

  function build(options: { product?: any; deposits?: any; booking?: any; rentalQuote?: any; rentalPrepay?: any; allocated?: any; serviceDeposits?: any } = {}) {
    const row: any = {
      id: 77,
      store_id: 1,
      customer_id: 1,
      product_id: 100,
      status: 'pending',
      order_id: 555,
      booking_number: 'BKG-1',
      deposit_decision_due_at: null,
      customer: { first_name: 'Lola', last_name: 'Pérez' },
      product: { name: 'Cava 3' },
      ...options.booking,
    };
    const prisma: any = {
      // QUI-1068: create() reads the store timezone; null falls back to the default.
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      products: { findFirst: jest.fn().mockResolvedValue(options.product ?? stationProduct) },
      bookings: {
        findFirst: jest.fn(({ where }: any) => Promise.resolve(where?.booking_number ? null : { ...row })),
        create: jest.fn(({ data }: any) => Promise.resolve({ ...row, ...data })),
        update: jest.fn(({ data }: any) => {
          Object.assign(row, data);
          return Promise.resolve({ ...row });
        }),
        // QUI-1060: state-machine transitions claim the status with a conditional update.
        updateMany: jest.fn(({ where, data }: any) => {
          if (where.status !== undefined && where.status !== row.status) return Promise.resolve({ count: 0 });
          Object.assign(row, data);
          return Promise.resolve({ count: 1 });
        }),
        findUniqueOrThrow: jest.fn(() => Promise.resolve({ ...row })),
      },
      service_allocations: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      tables: { updateMany: jest.fn() },
      service_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const coordinator: any = {
      allocateBooking: jest.fn().mockResolvedValue(options.allocated ?? { id: 1, station_id: 5 }),
      releaseBooking: jest.fn().mockResolvedValue(undefined),
    };
    const deposits: any = {
      startInTx: jest.fn().mockResolvedValue(null),
      startHoldInTx: jest.fn().mockResolvedValue(null),
      announceDeposit: jest.fn(),
      summary: jest.fn().mockResolvedValue(null),
      paymentPath: jest.fn((token: string) => `/pagar/${token}`),
      paymentUrl: jest.fn(async (_storeId: number, token: string) => `https://tienda.co/pagar/${token}`),
      cancelWithDeposit: jest.fn().mockResolvedValue(null),
      deferNoShowIfDeposit: jest.fn().mockResolvedValue(false),
      decide: jest.fn().mockResolvedValue({ action: 'retain' }),
      assertCashGate: jest.fn().mockResolvedValue(undefined),
      assertChargeMet: jest.fn().mockResolvedValue(undefined),
      ...options.deposits,
    };
    const emits: any[] = [];
    const ordersService: any = { create: jest.fn().mockResolvedValue({ id: 555 }) };
    const service = new ReservationsService(
      prisma,
      { isSlotAvailable: jest.fn().mockResolvedValue(true), validateNoOverlapForCustomer: jest.fn() } as any,
      ordersService,
      { signUrl: jest.fn((u: string) => Promise.resolve(u)) } as any,
      { emit: jest.fn((name: string, payload: any) => emits.push({ name, payload })) } as any,
      { resolvePrice: jest.fn(() => ({ unitPrice: 400000 })) } as any,
      {} as any,
      {} as any,
      { record: jest.fn() } as any,
      coordinator,
      deposits,
      options.rentalQuote,
      options.rentalPrepay,
      options.serviceDeposits,
    );
    jest.spyOn(service as any, 'generateBookingNumber').mockResolvedValue('BKG-1');
    return { service, prisma, coordinator, deposits, emits, row, ordersService };
  }

  const createDto: any = {
    customer_id: 1,
    product_id: 100,
    station_id: 5,
    date: '2099-09-01',
    start_time: '10:00',
    end_time: '11:00',
    channel: 'pos',
  };
  const deposit = { amount: 400000, mode: 'link', request_id: 'req-1' };

  it('create: a station booking with a deposit hands the allocated station to the deposits service and answers payment_path', async () => {
    const started = { mode: 'link', publicToken: 'tok', event: null };
    const { service, deposits } = build({
      deposits: {
        startInTx: jest.fn().mockResolvedValue(started),
        summary: jest.fn().mockResolvedValue({ required: 400000, received: 0, balance: 0 }),
      },
    });
    const result: any = await service.create({ ...createDto, deposit });
    expect(deposits.startInTx).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ stationId: 5, bookingId: 77, customerId: 1, deposit }),
    );
    expect(deposits.announceDeposit).toHaveBeenCalledWith(started);
    expect(result.payment_path).toBe('/pagar/tok');
    // The admin shares the link: absolute, on the store's public domain.
    expect(result.payment_url).toBe('https://tienda.co/pagar/tok');
    expect(deposits.paymentUrl).toHaveBeenCalledWith(1, 'tok');
    expect(result.deposit).toEqual({ required: 400000, received: 0, balance: 0 });
  });

  it('create: a desk deposit answers no payment_path', async () => {
    const started = { mode: 'desk', publicToken: null, event: { deposit_id: 1 } };
    const { service } = build({ deposits: { startInTx: jest.fn().mockResolvedValue(started) } });
    const result: any = await service.create({ ...createDto, deposit: { ...deposit, mode: 'desk' } });
    expect(result.payment_path).toBeNull();
    expect(result.payment_url).toBeNull();
  });

  it('create S14: a desk deposit passes the cash gate before anything is written; no session -> the gate code and no booking', async () => {
    const gateError = Object.assign(new Error('gate'), { errorCode: 'CASH_SESSION_REQUIRED_001' });
    const { service, deposits, prisma } = build({
      deposits: {
        startInTx: jest.fn(),
        assertCashGate: jest.fn().mockRejectedValue(gateError),
      },
    });
    await expect(service.create({ ...createDto, deposit: { ...deposit, mode: 'desk' } })).rejects.toMatchObject({
      errorCode: 'CASH_SESSION_REQUIRED_001',
    });
    expect(deposits.startInTx).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('create S14: a booking without deposit, or with a link deposit, never touches the cash gate', async () => {
    const plain = build();
    await plain.service.create(createDto);
    expect(plain.deposits.assertCashGate).not.toHaveBeenCalled();
    const linked = build({ deposits: { startInTx: jest.fn().mockResolvedValue({ mode: 'link', publicToken: 'tok', event: null }) } });
    await linked.service.create({ ...createDto, deposit });
    expect(linked.deposits.assertCashGate).not.toHaveBeenCalled();
  });

  it('create: a station booking without deposit behaves as before (no payment_path, no deposit block)', async () => {
    const { service, deposits } = build();
    const result: any = await service.create(createDto);
    expect(result.id).toBe(77);
    expect(result.payment_path).toBeUndefined();
    expect(result.deposit).toBeUndefined();
    expect(deposits.startInTx).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ deposit: undefined }));
  });

  it('create: a deposit on a service without station is rejected with STATION_BOOKING_002', async () => {
    const { service, prisma } = build({ product: { ...stationProduct, requires_station: false } });
    await expect(service.create({ ...createDto, deposit })).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'STATION_BOOKING_002' }),
    });
    expect(prisma.bookings.create).not.toHaveBeenCalled();
  });

  it('hold: a station that requires a deposit holds payment_pending and answers payment_path and the new expiry', async () => {
    const expiresAt = new Date(Date.now() + 30 * 60_000);
    const { service, deposits } = build({
      deposits: { startHoldInTx: jest.fn().mockResolvedValue({ publicToken: 'hold-tok', expiresAt, amount: 400000 }) },
    });
    const result: any = await service.hold({
      customer_id: 1,
      product_id: 100,
      date: '2099-09-01',
      start_time: '10:00',
      end_time: '11:00',
      station_id: 5,
    });
    expect(deposits.startHoldInTx).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ stationId: 5, customerId: 1 }),
    );
    expect(result.payment_path).toBe('/pagar/hold-tok');
    expect(result.expires_at).toBe(expiresAt);
  });

  it('hold: a station without a mandatory deposit keeps the plain 15 minute hold', async () => {
    const { service } = build();
    const result: any = await service.hold({
      customer_id: 1,
      product_id: 100,
      date: '2099-09-01',
      start_time: '10:00',
      end_time: '11:00',
      station_id: 5,
    });
    expect(result.payment_path).toBeUndefined();
    expect(result.deposit).toBeUndefined();
  });

  // QUI-1123 r1 P1-1: a `station_rate` rental chooses its end (any multiple of the
  // block), so a stay of several days keeps the end date the cashier picked; without
  // one, an end exactly `entry + block` lands on the block's real day (D+N), not D+1.
  describe('QUI-1123: alquiler con tarifa por tiempo de la estación por días', () => {
    const dayRental = (minutes: number) => ({
      ...stationProduct,
      rental_pricing_mode: 'station_rate',
      service_duration_minutes: minutes,
      service_duration_unit: 'day',
    });

    it('create: respeta la fecha fin elegida (bloque de 1 día alquilado 3 días: D+3)', async () => {
      const { service, prisma, coordinator } = build({ product: dayRental(1440) });
      await service.create({ ...createDto, start_time: '10:00', end_time: '10:00', end_date: '2099-09-04' });
      expect(prisma.bookings.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ end_date: new Date('2099-09-04'), start_time: '10:00', end_time: '10:00' }),
        }),
      );
      expect(coordinator.allocateBooking).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ endDate: '2099-09-04' }),
      );
    });

    it('create: sin fecha fin, un bloque de 2 días que termina a la hora de entrada ocupa hasta D+2', async () => {
      const { service, prisma } = build({ product: dayRental(2880) });
      await service.create({ ...createDto, start_time: '10:00', end_time: '10:00' });
      expect(prisma.bookings.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ end_date: new Date('2099-09-03'), end_time: '10:00' }) }),
      );
    });

    it('hold: un bloque de 2 días aparta la estación hasta D+2 (no D+1)', async () => {
      const { service, prisma, coordinator } = build({ product: dayRental(2880) });
      await service.hold({
        customer_id: 1, product_id: 100, date: '2099-09-01', start_time: '10:00', end_time: '10:00', station_id: 5,
      });
      expect(prisma.bookings.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ end_date: new Date('2099-09-03'), end_time: '10:00' }) }),
      );
      expect(coordinator.allocateBooking).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ endDate: '2099-09-03' }),
      );
    });
  });

  describe('alquiler: cotización y cobro para reservar (S1, S2, S3, S15, T15)', () => {
    const startAt = new Date('2099-09-01T15:00:00.000Z');
    const allocated = { id: 1, station_id: 5, start_at: startAt };
    const rate = { amount: 56000, cents: 5600000, blocks: 4, block_minutes: 60, per_block: [], pricing_mode: 'station_rate' };
    const fixed = { amount: 400000, cents: 40000000, blocks: 1, block_minutes: 60, per_block: [], pricing_mode: 'fixed_price' };

    it('create: un producto station_rate cotiza con la estación asignada y el inicio, y cobra la cotización', async () => {
      const rentalQuote = { quote: jest.fn().mockResolvedValue(rate) };
      const { service, prisma, ordersService } = build({ rentalQuote, allocated });
      await service.create(createDto);
      expect(rentalQuote.quote).toHaveBeenCalledWith({ productId: 100, variantId: null, stationId: 5, startAt, minutes: 60 });
      expect(prisma.bookings.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 77 }, data: expect.objectContaining({ quoted_amount: 56000 }) }),
      );
      const items = ordersService.create.mock.calls[0][0].items;
      expect(items[0]).toEqual(expect.objectContaining({ unit_price: 56000, total_price: 56000 }));
      expect(ordersService.create.mock.calls[0][0].total_amount).toBe(56000);
    });

    it('create: a free-duration booking is quoted by the booked minutes, not the catalog duration', async () => {
      const rentalQuote = { quote: jest.fn().mockResolvedValue(rate) };
      const { service } = build({ rentalQuote, allocated: { ...allocated, end_time: '13:00', end_date: null } });
      await service.create({ ...createDto, end_time: '13:00' });
      expect(rentalQuote.quote).toHaveBeenCalledWith(expect.objectContaining({ stationId: 5, startAt, minutes: 180 }));
    });

    it('create: an overnight booking counts the minutes past midnight', async () => {
      const rentalQuote = { quote: jest.fn().mockResolvedValue(rate) };
      const { service } = build({ rentalQuote, allocated: { ...allocated, end_time: '01:00', end_date: '2099-09-02' } });
      await service.create({ ...createDto, start_time: '22:00', end_time: '01:00' });
      expect(rentalQuote.quote).toHaveBeenCalledWith(expect.objectContaining({ minutes: 180 }));
    });

    it('create: un producto de precio fijo guarda el precio de catálogo como quoted_amount y no cambia la línea', async () => {
      const rentalQuote = { quote: jest.fn().mockResolvedValue(fixed) };
      const { service, prisma, ordersService } = build({ rentalQuote, allocated });
      await service.create(createDto);
      expect(prisma.bookings.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ quoted_amount: 400000 }) }),
      );
      expect(ordersService.create.mock.calls[0][0].items[0].unit_price).toBe(400000);
    });

    it('create: un servicio sin estación no pasa por la cotización', async () => {
      const rentalQuote = { quote: jest.fn() };
      const { service, prisma } = build({ rentalQuote, product: { ...stationProduct, requires_station: false } });
      await service.create(createDto);
      expect(rentalQuote.quote).not.toHaveBeenCalled();
      expect(prisma.bookings.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ quoted_amount: expect.anything() }) }),
      );
    });

    it('create: una reserva sin hora de fin no se cotiza (la duración no se conoce)', async () => {
      const rentalQuote = { quote: jest.fn() };
      const { service } = build({ rentalQuote, allocated });
      await service.create({ ...createDto, end_time: undefined, is_open_ended: true });
      expect(rentalQuote.quote).not.toHaveBeenCalled();
    });

    it('hold: la estación con cobro para reservar aparta behind payment page con el abono (A17)', async () => {
      const expiresAt = new Date(Date.now() + 30 * 60_000);
      const rentalQuote = { quote: jest.fn().mockResolvedValue(rate) };
      const rentalPrepay = {
        startHoldInTx: jest.fn().mockResolvedValue({ publicToken: 'pr-tok', expiresAt, amount: 28000 }),
        paymentPath: jest.fn((t: string) => `/pagar/${t}`),
      };
      const { service, deposits, prisma } = build({ rentalQuote, rentalPrepay, allocated });
      const result: any = await service.hold({
        customer_id: 1, product_id: 100, date: '2099-09-01', start_time: '10:00', end_time: '11:00', station_id: 5,
      });
      expect(prisma.bookings.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ quoted_amount: 56000 }) }),
      );
      expect(rentalPrepay.startHoldInTx).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ stationId: 5, bookingId: 77 }),
      );
      expect(deposits.startHoldInTx).not.toHaveBeenCalled(); // one charge online
      expect(result.payment_path).toBe('/pagar/pr-tok');
      expect(result.expires_at).toBe(expiresAt);
    });

    it('hold: sin cobro para reservar rige el anticipo como hoy', async () => {
      const rentalQuote = { quote: jest.fn().mockResolvedValue(fixed) };
      const rentalPrepay = { startHoldInTx: jest.fn().mockResolvedValue(null), paymentPath: jest.fn() };
      const expiresAt = new Date(Date.now() + 30 * 60_000);
      const { service, deposits } = build({
        rentalQuote, rentalPrepay, allocated,
        deposits: { startHoldInTx: jest.fn().mockResolvedValue({ publicToken: 'dep-tok', expiresAt, amount: 400000 }) },
      });
      const result: any = await service.hold({
        customer_id: 1, product_id: 100, date: '2099-09-01', start_time: '10:00', end_time: '11:00', station_id: 5,
      });
      expect(deposits.startHoldInTx).toHaveBeenCalled();
      expect(result.payment_path).toBe('/pagar/dep-tok');
    });
  });

  describe('complete: ticket del anticipo que pagó la orden', () => {
    const complete = async (deposit: object) => {
      const rentalPrepay = { invoiceBookingOrderAfterVisit: jest.fn().mockResolvedValue(undefined) };
      const { service } = build({
        rentalPrepay,
        booking: { status: 'in_progress' },
        deposits: { recognizeOnCompletion: jest.fn().mockResolvedValue(deposit) },
      });
      return { result: (await service.complete(77)) as any, rentalPrepay };
    };

    it('devuelve la orden que pagó el anticipo y factura la visita', async () => {
      const { result, rentalPrepay } = await complete({ recognized: true, deposit_order_id: 555 });
      expect(result).toMatchObject({ id: 77, status: 'completed', deposit_order_id: 555 });
      expect(rentalPrepay.invoiceBookingOrderAfterVisit).toHaveBeenCalledWith(1, 77);
    });

    it('sin anticipo no la devuelve; si no se reconoció, tampoco factura', async () => {
      expect((await complete({ recognized: true })).result.deposit_order_id).toBeUndefined();
      const failed = await complete({ recognized: false });
      expect(failed.result.deposit_order_id).toBeUndefined();
      expect(failed.rentalPrepay.invoiceBookingOrderAfterVisit).not.toHaveBeenCalled();
    });
  });

  describe('M-2b: a failed order must not strand a received deposit on a cancelled booking', () => {
    const startedDesk = { mode: 'desk', publicToken: null, event: { deposit_id: 1 } };

    it('releases the received deposit to the customer credit in the same transaction that cancels the booking', async () => {
      const serviceDeposits = {
        balanceOfInTx: jest.fn().mockResolvedValue({ balance: 400000 }),
        releaseInTx: jest.fn().mockResolvedValue({ created: true, deposit: { id: 9 }, amount: 400000 }),
      };
      const { service, prisma, ordersService, coordinator } = build({
        serviceDeposits,
        deposits: { startInTx: jest.fn().mockResolvedValue(startedDesk) },
      });
      ordersService.create.mockRejectedValue(new Error('orden fallida'));

      await expect(service.create({ ...createDto, deposit: { ...deposit, mode: 'desk' } })).rejects.toThrow('orden fallida');

      expect(serviceDeposits.balanceOfInTx).toHaveBeenCalledWith(prisma, { bookingId: 77, store_id: 1 });
      expect(serviceDeposits.releaseInTx).toHaveBeenCalledWith(prisma, {
        store_id: 1,
        customer_id: 1,
        booking_id: 77,
        request_id: 'booking-order-failed:77',
        user_id: 1,
      });
      expect(coordinator.releaseBooking).toHaveBeenCalledWith(prisma, 1, 77, 'cancelled');
      expect(prisma.bookings.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 77 }, data: expect.objectContaining({ status: 'cancelled' }) }),
      );
    });

    it('PR #1510 r3 P2-1: a plan booking gives its event seats back before it is cancelled', async () => {
      const { service, ordersService, prisma } = build({
        booking: { departure_id: 9, pax_adults: 3, pax_children: 1 },
      });
      const order: string[] = [];
      prisma.$executeRaw = jest.fn((...args: any[]) => {
        order.push('release');
        return Promise.resolve(1);
      });
      const update = prisma.bookings.update;
      prisma.bookings.update = jest.fn((args: any) => {
        order.push(`status:${args.data.status}`);
        return update(args);
      });
      ordersService.create.mockRejectedValue(new Error('orden fallida'));

      await expect(service.create(createDto)).rejects.toThrow('orden fallida');

      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      const [sql, ...values] = prisma.$executeRaw.mock.calls[0];
      expect(sql.join('?')).toContain('"seats_sold" = GREATEST("seats_sold" -');
      expect(values).toEqual([4, 9, 1]);
      expect(order.slice(-2)).toEqual(['release', 'status:cancelled']);
    });

    it('a booking without a received deposit is cancelled with no ledger write', async () => {
      const serviceDeposits = {
        balanceOfInTx: jest.fn().mockResolvedValue({ balance: 0 }),
        releaseInTx: jest.fn(),
      };
      const { service, ordersService, prisma } = build({ serviceDeposits });
      ordersService.create.mockRejectedValue(new Error('orden fallida'));

      await expect(service.create(createDto)).rejects.toThrow('orden fallida');

      expect(serviceDeposits.releaseInTx).not.toHaveBeenCalled();
      expect(prisma.bookings.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'cancelled' }) }),
      );
    });
  });

  it('confirmHold: a hold waiting for its deposit is refused (the payment confirms it)', async () => {
    const { service, prisma } = build({ booking: { expires_at: new Date(Date.now() + 600_000) } });
    prisma.service_allocations.findFirst.mockResolvedValue({ id: 3 });
    await expect(service.confirmHold(77)).rejects.toMatchObject({
      response: expect.objectContaining({
        error_code: 'STATION_011',
        message: expect.stringContaining('espera el pago del anticipo'),
      }),
    });
    expect(prisma.service_allocations.update).not.toHaveBeenCalled();
  });

  it('confirmHold: a plain held allocation is still confirmed as before', async () => {
    const { service, prisma } = build({ booking: { expires_at: new Date(Date.now() + 600_000) } });
    prisma.service_allocations.findFirst
      .mockResolvedValueOnce(null) // no payment_pending waiting
      .mockResolvedValueOnce({ id: 3 }); // the held allocation
    await service.confirmHold(77);
    expect(prisma.service_allocations.update).toHaveBeenCalledWith({
      where: { id: 3 },
      data: expect.objectContaining({ state: 'confirmed', expires_at: null }),
    });
  });

  it('cancel by the customer forwards who cancels to the deposit rules', async () => {
    const { service, deposits } = build();
    await service.cancel(77, {}, 'customer');
    expect(deposits.cancelWithDeposit).toHaveBeenCalledWith(77, {}, 'customer');
  });

  it('cancel: without a deposit the booking is cancelled by the state machine as always', async () => {
    const { service, prisma, deposits, emits } = build();
    const result = await service.cancel(77);
    expect(deposits.cancelWithDeposit).toHaveBeenCalledWith(77, {}, 'staff');
    expect(result.status).toBe('cancelled');
    expect(prisma.bookings.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'cancelled' }) }),
    );
    expect(emits.map((e) => e.name)).toContain('booking.cancelled');
  });

  it('cancel: with a deposit already settled by the deposits service no second transition runs', async () => {
    const { service, prisma, deposits, emits, row } = build();
    deposits.cancelWithDeposit.mockImplementation(async () => {
      row.status = 'cancelled';
      return { closed: true };
    });
    const result = await service.cancel(77, { leftover_action: 'refund' });
    expect(deposits.cancelWithDeposit).toHaveBeenCalledWith(77, { leftover_action: 'refund' }, 'staff');
    expect(result.status).toBe('cancelled');
    expect(prisma.bookings.updateMany).not.toHaveBeenCalled();
    expect(emits.map((e) => e.name)).toContain('booking.cancelled');
  });

  it('cancel S3: a retention already announced booking.no_show, so booking.cancelled is not emitted', async () => {
    const { service, deposits, emits, row } = build();
    deposits.cancelWithDeposit.mockImplementation(async () => {
      row.status = 'no_show';
      return { closed: true, emitted: true };
    });
    await service.cancel(77, { leftover_action: 'retain' });
    expect(emits.map((e) => e.name)).not.toContain('booking.cancelled');
  });

  it('cancel S3: a booking without a charge cancels its open prepay request and deactivates the Wompi link', async () => {
    const rentalPrepay: any = {
      cancelOpenRequestsInTx: jest.fn().mockResolvedValue([812]),
      deactivateLinks: jest.fn().mockResolvedValue(undefined),
    };
    const { service, emits } = build({ rentalPrepay });
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(1);
    await service.cancel(77);
    expect(rentalPrepay.cancelOpenRequestsInTx).toHaveBeenCalledWith(expect.anything(), 1, 77);
    expect(rentalPrepay.deactivateLinks).toHaveBeenCalledWith([812]);
    expect(emits.map((e) => e.name)).toContain('booking.cancelled');
  });

  it('noShow: a booking with a deposit balance stays as is and no event goes out', async () => {
    const { service, prisma, deposits, emits } = build({ booking: { status: 'confirmed' } });
    deposits.deferNoShowIfDeposit.mockResolvedValue(true);
    const result: any = await service.noShow(77);
    expect(result.status).toBe('confirmed');
    expect(prisma.bookings.updateMany).not.toHaveBeenCalled();
    expect(emits.find((e) => e.name === 'booking.no_show')).toBeUndefined();
  });

  it('noShow: without a deposit it marks no_show and emits the event as before', async () => {
    const { service, emits } = build({ booking: { status: 'confirmed' } });
    const result: any = await service.noShow(77);
    expect(result.status).toBe('no_show');
    expect(emits.map((e) => e.name)).toContain('booking.no_show');
  });

  it('archiveToNoShow: a deposit balance defers it, otherwise it archives', async () => {
    const deferred = build({ booking: { status: 'confirmed' } });
    deferred.deposits.deferNoShowIfDeposit.mockResolvedValue(true);
    await expect(deferred.service.archiveToNoShow(77)).resolves.toBe('deferred');
    expect(deferred.prisma.bookings.updateMany).not.toHaveBeenCalled();

    const plain = build({ booking: { status: 'confirmed' } });
    await expect(plain.service.archiveToNoShow(77)).resolves.toBe('archived');
    expect(plain.row.status).toBe('no_show');
  });

  it('confirm: a pending booking promotes its payment_pending allocation, an unexpired hold only', async () => {
    const { service, prisma } = build();
    prisma.service_allocations.findFirst.mockResolvedValue(null);
    await service.confirm(77);
    expect(prisma.service_allocations.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ state: 'payment_pending', expires_at: { gt: expect.any(Date) } }),
      data: expect.objectContaining({ state: 'confirmed', expires_at: null }),
    });
  });

  it('QUI-1166 confirm: a station booking without the deposit its station asks is refused and nothing moves', async () => {
    const { service, prisma, deposits } = build();
    deposits.assertChargeMet.mockRejectedValue(new VendixHttpException(ErrorCodes.STATION_BOOKING_021));
    await expect(service.confirm(77)).rejects.toMatchObject({ response: expect.objectContaining({ error_code: 'STATION_BOOKING_021' }) });
    expect(deposits.assertChargeMet).toHaveBeenCalledWith(77, 'confirmar');
    expect(prisma.bookings.updateMany).not.toHaveBeenCalled();
    expect(prisma.service_allocations.updateMany).not.toHaveBeenCalled();
  });

  it('confirm: without the deposits service nothing is promoted (as before)', async () => {
    const { service, prisma, coordinator } = build();
    const bare = new ReservationsService(
      prisma,
      {} as any,
      {} as any,
      { signUrl: jest.fn((u: string) => Promise.resolve(u)) } as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      { record: jest.fn() } as any,
      coordinator,
    );
    await bare.confirm(77);
    expect(prisma.service_allocations.updateMany).not.toHaveBeenCalled();
  });

  it('findOneDetail: adds the deposit block with the decision deadline', async () => {
    const due = new Date('2099-01-01T00:00:00Z');
    const block = { required: 400000, received: 400000, balance: 400000 };
    const { service, deposits } = build({
      booking: { deposit_decision_due_at: due },
      deposits: { summary: jest.fn().mockResolvedValue(block) },
    });
    const detail: any = await service.findOneDetail(77);
    expect(deposits.summary).toHaveBeenCalledWith(77, due);
    expect(detail.deposit).toBe(block);
  });

  it('findOneDetail: exposes the open station session of the booking and null when there is none (QUI-1190)', async () => {
    const { service, prisma } = build();
    const none: any = await service.findOneDetail(77);
    expect(none.active_session_id).toBeNull();
    expect(prisma.service_sessions.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { booking_id: 77, status: { in: ['open', 'paused'] }, settled_at: null } }),
    );
    prisma.service_sessions.findFirst.mockResolvedValue({ id: 321 });
    const open: any = await service.findOneDetail(77);
    expect(open.active_session_id).toBe(321);
  });

  it('decideDeposit: retain, refund and credit go to the deposits service and answer the detail', async () => {
    const { service, deposits } = build({ booking: { status: 'confirmed' } });
    const dto = { action: 'retain' as const, request_id: 'd1' };
    const detail: any = await service.decideDeposit(77, dto);
    expect(deposits.decide).toHaveBeenCalledWith(77, dto);
    expect(detail.id).toBe(77);
  });

  it('decideDeposit reschedule: asks for the new date and times', async () => {
    const { service } = build({ booking: { status: 'confirmed' } });
    await expect(service.decideDeposit(77, { action: 'reschedule', request_id: 'd2' })).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'STATION_BOOKING_009' }),
    });
  });

  it('decideDeposit reschedule: moves the booking keeping the deposit and clears the decision deadline', async () => {
    const { service, deposits, prisma } = build({
      booking: { status: 'confirmed', deposit_decision_due_at: new Date() },
      deposits: { summary: jest.fn().mockResolvedValue({ balance: 400000 }) },
    });
    const move = jest.spyOn(service as any, 'rescheduleDirectPath').mockResolvedValue({});
    await service.decideDeposit(77, {
      action: 'reschedule',
      request_id: 'd3',
      new_date: '2099-09-08',
      new_start_time: '10:00',
      new_end_time: '11:00',
    });
    expect(move).toHaveBeenCalledWith(77, expect.objectContaining({ id: 77 }), {
      date: '2099-09-08',
      start_time: '10:00',
      end_time: '11:00',
    });
    expect(deposits.decide).not.toHaveBeenCalled();
    expect(prisma.bookings.update).toHaveBeenCalledWith({
      where: { id: 77 },
      data: expect.objectContaining({ deposit_decision_due_at: null }),
    });
  });

  it('decideDeposit reschedule: without a deposit balance there is nothing to decide', async () => {
    const { service } = build({
      booking: { status: 'confirmed' },
      deposits: { summary: jest.fn().mockResolvedValue(null) },
    });
    await expect(
      service.decideDeposit(77, {
        action: 'reschedule',
        request_id: 'd4',
        new_date: '2099-09-08',
        new_start_time: '10:00',
        new_end_time: '11:00',
      }),
    ).rejects.toMatchObject({ response: expect.objectContaining({ error_code: 'STATION_BOOKING_005' }) });
  });
});

/**
 * S20: "today" is the store's local day, not the UTC day. At 2026-11-11T01:00:00Z
 * it is still 2026-11-10 20:00 in Bogota.
 */
describe('ReservationsService — getStats / getToday use the store day (S20)', () => {
  const build = () => {
    const prisma: any = {
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: {},
          stores: { timezone: 'America/Bogota' },
        }),
      },
      bookings: {
        count: jest.fn().mockResolvedValue(0),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const service = new ReservationsService(
      prisma,
      {} as any,
      {} as any,
      { signUrl: jest.fn((u: string) => Promise.resolve(u)) } as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    return { service, prisma };
  };

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-11T01:00:00Z'));
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 7 } as any);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('getStats filters today by the store-local date (2026-11-10)', async () => {
    const { service, prisma } = build();
    await service.getStats();

    const todayWhere = prisma.bookings.count.mock.calls[0][0].where.date;
    expect(todayWhere.gte).toEqual(new Date('2026-11-10T00:00:00Z'));
    expect(todayWhere.lt).toEqual(new Date('2026-11-11T00:00:00Z'));
    const last30 = prisma.bookings.count.mock.calls[3][0].where.created_at.gte;
    expect(last30).toEqual(new Date('2026-10-11T00:00:00Z'));
  });

  it('getToday filters by the store-local date (2026-11-10)', async () => {
    const { service, prisma } = build();
    await service.getToday();

    const where = prisma.bookings.findMany.mock.calls[0][0].where.date;
    expect(where.gte).toEqual(new Date('2026-11-10T00:00:00Z'));
    expect(where.lt).toEqual(new Date('2026-11-11T00:00:00Z'));
  });
});

/**
 * QUI-1060 modo Plan. `servicePlans` is a hand-made double: its rules (tiers, seats,
 * departures) live in service-plans/service-plans.service.spec.ts. Here: what create,
 * cancel, delete and reschedule do with a plan booking, and that an hourly service
 * behaves exactly as before.
 */
describe('ReservationsService — planes de varios días (QUI-1060)', () => {
  const hourly = {
    id: 100, name: 'Corte de cabello', base_price: '25000.00', is_on_sale: false, sale_price: null,
    track_inventory: false, requires_booking: true, requires_station: false, booking_mode: 'free_booking',
    service_pricing_type: 'per_hour', plan_duration_days: null, plan_departure_mode: null, plan_min_pax: null, plan_max_pax: null,
  };
  const plan = {
    ...hourly, id: 200, name: 'Tour Amazonas 3D/2N', base_price: '0.00', service_pricing_type: 'package',
    plan_duration_days: 3, plan_departure_mode: 'both', plan_min_pax: 1, plan_max_pax: 8,
  };
  // Hourly package on a station: the only plan hold that has a payment step (station prepay).
  const stationPlan = {
    ...plan, id: 300, name: 'Pasa Día lancha', requires_station: true, plan_duration_days: null,
    service_duration_minutes: 480, service_duration_unit: 'hour',
  };
  // r2 P2-1: a station rented at its own rate windows keeps that price: never a plan.
  const stationRatePackage = { ...stationPlan, id: 301, name: 'Lancha por horas', rental_pricing_mode: 'station_rate' };
  // r5 P1-1: a 2-hour package at a free date (no event, one day): reschedulable as in develop.
  const freeHourlyPackage = {
    ...plan, id: 400, name: 'Spa 2 horas', plan_duration_days: null, plan_departure_mode: 'on_demand',
    service_duration_minutes: 120, service_duration_unit: 'hour',
  };
  // Ticket A: «Tour 2 días», a package of 2 days by its duration in days, at a free date.
  const twoDayPackage = {
    ...plan, id: 500, name: 'Tour 2 días', plan_duration_days: 2, plan_departure_mode: 'on_demand',
    service_duration_minutes: 2880, service_duration_unit: 'day',
  };
  // PR #1701 r2: the same tour guided by Ana (provider_required).
  const guidedTour = { ...twoDayPackage, id: 501, name: 'Tour 2 días con guía', booking_mode: 'provider_required' };

  function build(options: { reserveSeats?: jest.Mock; prepay?: boolean; availability?: Record<string, jest.Mock> } = {}) {
    const bookings: any[] = [];
    const products = [hourly, plan, stationPlan, stationRatePackage, freeHourlyPackage, twoDayPackage, guidedTour];
    const executeRaw = jest.fn().mockResolvedValue(1);
    const bookingsDelegate = {
      count: jest.fn().mockResolvedValue(0),
      // QUI-966: the in-transaction overlap re-check lists the professional's bookings.
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(({ data }: any) => {
        const created = { id: 999, ...data, product: { name: 'x' }, customer: { first_name: 'Lola', last_name: 'Pérez' } };
        bookings.push(created);
        return Promise.resolve({ ...created });
      }),
      findFirst: jest.fn(({ where }: any) => {
        const found = bookings.find((b) => b.id === where.id);
        return Promise.resolve(found ? { ...found } : null);
      }),
      update: jest.fn(({ where, data }: any) => {
        const target = bookings.find((b) => b.id === where.id);
        Object.assign(target, data);
        return Promise.resolve({ ...target });
      }),
      // Conditional status claim, as Postgres re-checks the WHERE under a row lock.
      updateMany: jest.fn(({ where, data }: any) => {
        const target = bookings.find((b) => b.id === where.id && b.status === where.status);
        if (!target) return Promise.resolve({ count: 0 });
        Object.assign(target, data);
        return Promise.resolve({ count: 1 });
      }),
      findUniqueOrThrow: jest.fn(({ where }: any) => Promise.resolve({ ...bookings.find((b) => b.id === where.id) })),
      delete: jest.fn(({ where }: any) => {
        bookings.splice(bookings.findIndex((b) => b.id === where.id), 1);
        return Promise.resolve({});
      }),
    };
    const prisma: any = {
      bookings: bookingsDelegate,
      products: { findFirst: jest.fn(({ where }: any) => Promise.resolve(products.find((p) => p.id === where.id) ?? null)) },
      tables: { updateMany: jest.fn() },
      store_settings: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } }),
      },
      booking_reschedule_requests: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(({ data }: any) => Promise.resolve({ id: 1, ...data })),
      },
      booking_reminder_logs: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      product_variants: {
        findFirst: jest.fn(({ where }: any) =>
          Promise.resolve(
            [
              { id: 71, product_id: 200, service_pricing_type: null, price_override: 1_200_000, is_on_sale: false, sale_price: null },
              { id: 72, product_id: 200, service_pricing_type: 'per_hour', price_override: 50_000, is_on_sale: false, sale_price: null },
            ].find((v) => v.id === where.id && v.product_id === where.product_id) ?? null,
          ),
        ),
      },
      provider_services: {
        findFirst: jest.fn().mockResolvedValue({ provider: { id: 4, is_active: true, display_name: 'Ana' } }),
        findMany: jest.fn().mockResolvedValue([{ provider: { id: 4, is_active: true } }]),
      },
      $executeRaw: executeRaw,
      $transaction: jest.fn(async (cb: any) => {
        // Rollback double: rows written inside a failing callback disappear.
        const before = bookings.length;
        try {
          return await cb(prisma);
        } catch (e) {
          bookings.splice(before);
          throw e;
        }
      }),
    };
    const ordersService: any = {
      create: jest.fn().mockResolvedValue({ id: 555 }),
      update: jest.fn().mockResolvedValue({}),
    };
    const reserveSeatsInTx = options.reserveSeats ?? jest.fn().mockResolvedValue(undefined);
    const servicePlans: any = {
      resolveBooking: jest.fn().mockResolvedValue({
        date: '2099-02-10', endDate: '2099-02-12', departureId: 2, paxAdults: 2, paxChildren: 1,
        totalPax: 3, price: 1_800_000, unitPrice: 1_800_000, priceMode: 'per_group', priceSource: 'base', departureTime: null,
      }),
      reserveSeatsInTx,
      assertStoreOpenOn: jest.fn().mockResolvedValue(undefined),
    };
    const service = new ReservationsService(
      prisma,
      { isSlotAvailable: jest.fn().mockResolvedValue(true), validateNoOverlapForCustomer: jest.fn(), ...options.availability } as any,
      ordersService,
      { signUrl: jest.fn((u: string) => Promise.resolve(u)) } as any,
      { emit: jest.fn() } as any,
      { resolvePrice: jest.fn(() => ({ unitPrice: 25000 })) } as any,
      {} as any,
      {} as any,
      { record: jest.fn() } as any,
      { allocateBooking: jest.fn().mockResolvedValue({ station_id: 9 }) } as any,
      undefined,
      undefined,
      options.prepay
        ? ({
            startHoldInTx: jest.fn().mockResolvedValue({ expiresAt: new Date('2099-02-10T10:00:00Z'), publicToken: 'tok', amount: 50000 }),
            paymentPath: jest.fn(() => '/pay/tok'),
          } as any)
        : undefined,
      undefined,
      servicePlans,
    );
    return { service, prisma, bookings, ordersService, servicePlans, executeRaw };
  }

  const hourlyDto: any = { customer_id: 1, product_id: 100, date: '2099-02-10', start_time: '10:00', end_time: '11:00' };
  const planDto: any = {
    customer_id: 1, product_id: 200, date: '2099-02-10', start_time: '08:00', end_time: '18:00',
    departure_id: 2, pax_adults: 2, pax_children: 1,
  };

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1, user_id: 1, organization_id: 1 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('regresión: un servicio por horas se reserva igual que antes (sin plan, sin cupos)', async () => {
    const { service, bookings, servicePlans, ordersService } = build();
    await service.create(hourlyDto);

    expect(servicePlans.resolveBooking).not.toHaveBeenCalled();
    expect(servicePlans.reserveSeatsInTx).not.toHaveBeenCalled();
    expect(bookings[0]).toMatchObject({ end_date: null, departure_id: null, pax_adults: null, pax_children: null });
    expect(ordersService.create.mock.calls[0][0].items[0].unit_price).toBe(25000);
  });

  it('un servicio normal de varios días guarda la fecha de fin', async () => {
    const { service, bookings } = build();
    await service.create({ ...hourlyDto, end_date: '2099-02-12' });

    expect(bookings[0].end_date).toEqual(new Date('2099-02-12'));
  });

  it('rechaza una fecha de fin anterior a la de inicio', async () => {
    const { service, bookings } = build();
    await expect(service.create({ ...hourlyDto, end_date: '2099-02-09' })).rejects.toMatchObject({
      errorCode: 'SERVICE_BOOKING_END_DATE_001',
    });
    expect(bookings).toHaveLength(0);
  });

  describe('QUI-1068: no se reserva en una fecha anterior a hoy en la zona de la tienda', () => {
    afterEach(() => jest.useRealTimers());
    // 2026-11-26 21:00 in America/Bogota (UTC-5) = 2026-11-27 02:00 UTC.
    const bogotaNight = new Date('2026-11-27T02:00:00Z');

    it('rechaza una fecha de ayer y no crea orden ni reserva', async () => {
      jest.useFakeTimers({ now: new Date('2026-11-26T15:00:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
      const { service, bookings, ordersService } = build();
      await expect(service.create({ ...hourlyDto, date: '2026-11-25' })).rejects.toMatchObject({
        errorCode: 'SERVICE_BOOKING_PAST_DATE_001',
      });
      expect(ordersService.create).not.toHaveBeenCalled();
      expect(bookings).toHaveLength(0);
    });

    it('acepta la fecha de hoy aunque la hora ya haya pasado', async () => {
      jest.useFakeTimers({ now: new Date('2026-11-26T15:00:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
      const { service, bookings } = build();
      await service.create({ ...hourlyDto, date: '2026-11-26', start_time: '08:00', end_time: '09:00' });
      expect(bookings).toHaveLength(1);
    });

    it('el borde es el día de la tienda, no el de UTC', async () => {
      jest.useFakeTimers({ now: bogotaNight, doNotFake: ['nextTick', 'setImmediate'] });
      const { service, bookings } = build();
      await service.create({ ...hourlyDto, date: '2026-11-26T00:00:00.000Z' });
      expect(bookings).toHaveLength(1);
      await expect(service.create({ ...hourlyDto, date: '2026-11-25' })).rejects.toMatchObject({
        errorCode: 'SERVICE_BOOKING_PAST_DATE_001',
      });
    });

    it('rechaza también con skip_availability_check y en un plan de varios días', async () => {
      jest.useFakeTimers({ now: bogotaNight, doNotFake: ['nextTick', 'setImmediate'] });
      const { service, bookings, ordersService, servicePlans } = build();
      await expect(
        service.create({ ...hourlyDto, date: '2026-11-25', skip_availability_check: true }),
      ).rejects.toMatchObject({ errorCode: 'SERVICE_BOOKING_PAST_DATE_001' });
      await expect(
        service.create({ ...planDto, date: '2026-11-20', end_date: '2026-11-22', skip_availability_check: true }),
      ).rejects.toMatchObject({ errorCode: 'SERVICE_BOOKING_PAST_DATE_001' });
      expect(servicePlans.reserveSeatsInTx).not.toHaveBeenCalled();
      expect(ordersService.create).not.toHaveBeenCalled();
      expect(bookings).toHaveLength(0);
    });
  });

  it('un plan guarda regreso, salida y grupo, toma cupos en la transacción y cobra el precio del paquete', async () => {
    const { service, bookings, servicePlans, ordersService, prisma } = build();
    await service.create(planDto);

    expect(servicePlans.resolveBooking).toHaveBeenCalledWith(
      expect.objectContaining({ id: 200 }),
      expect.objectContaining({ departure_id: 2, pax_adults: 2, pax_children: 1 }),
    );
    expect(bookings[0]).toMatchObject({ end_date: new Date('2099-02-12'), departure_id: 2, pax_adults: 2, pax_children: 1 });
    expect(servicePlans.reserveSeatsInTx).toHaveBeenCalledWith(prisma, { storeId: 1, productId: 200, departureId: 2, pax: 3 });
    expect(ordersService.create.mock.calls[0][0].items[0]).toMatchObject({
      product_name: 'Tour Amazonas 3D/2N (paquete para 3 personas)',
      quantity: 1,
      unit_price: 1_800_000,
      total_price: 1_800_000,
    });
  });

  // Ticket A: a package of N days runs N x 24 h from its entry. The panel sends 00:00-23:59;
  // the booking keeps the entry time (the arrival time when configured) as its end time, on
  // the end day the plan resolves (departure + N), never the end time the client sent.
  it('Ticket A: un paquete de días termina a la misma hora de entrada el día fin del plan', async () => {
    const run = build();
    await run.service.create({ ...planDto, start_time: '00:00', end_time: '23:59' });
    expect(run.bookings[0]).toMatchObject({ start_time: '00:00', end_time: '00:00', end_date: new Date('2099-02-12') });

    Object.assign(plan, { service_arrival_time: '09:00' });
    try {
      const withArrival = build();
      await withArrival.service.create({ ...planDto, start_time: '00:00', end_time: '23:59' });
      expect(withArrival.bookings[0]).toMatchObject({ start_time: '09:00', end_time: '09:00', end_date: new Date('2099-02-12') });
    } finally {
      delete (plan as { service_arrival_time?: string }).service_arrival_time;
    }
  });

  // PR #1701 r2 (P1-1): in the panel, a package of days with a guide and no event keeps the
  // guide: assigned (or the one chosen) and checked over the whole N x 24 h.
  describe('PR #1701 r2: un paquete de días con guía ocupa al guía', () => {
    const guidedDto: any = { customer_id: 1, product_id: 501, date: '2099-02-10', start_time: '09:00', end_time: '23:59', pax_adults: 2 };
    const freeDate = (run: ReturnType<typeof build>) =>
      run.servicePlans.resolveBooking.mockResolvedValue({
        date: '2099-02-10', endDate: '2099-02-12', departureId: null, paxAdults: 2, paxChildren: 0,
        totalPax: 2, price: 1_800_000, unitPrice: 1_800_000, priceMode: 'per_group', priceSource: 'base', departureTime: null,
      });

    it('sin guía elegido, asigna uno libre en todo el paquete y lo guarda', async () => {
      const getProvidersFreeForSpan = jest.fn().mockResolvedValue([{ id: 4 }]);
      const isProviderFreeForSpan = jest.fn().mockResolvedValue(true);
      const run = build({ availability: { getProvidersFreeForSpan, isProviderFreeForSpan } });
      freeDate(run);
      await run.service.create(guidedDto);
      expect(getProvidersFreeForSpan).toHaveBeenCalledWith(501, '2099-02-10', '09:00', '09:00', undefined, '2099-02-12');
      expect(run.bookings[0]).toMatchObject({ provider_id: 4, start_time: '09:00', end_time: '09:00', end_date: new Date('2099-02-12') });
    });

    it('con el guía ocupado algún día del paquete, no se guarda', async () => {
      const isProviderFreeForSpan = jest.fn().mockResolvedValue(false);
      const run = build({ availability: { getProvidersFreeForSpan: jest.fn(), isProviderFreeForSpan } });
      freeDate(run);
      await expect(run.service.create({ ...guidedDto, provider_id: 4 })).rejects.toThrow(
        'El horario solicitado no está disponible para Ana. Elige otra hora u otro profesional.',
      );
      expect(isProviderFreeForSpan).toHaveBeenCalledWith(4, 501, '2099-02-10', '09:00', '09:00', undefined, '2099-02-12');
      expect(run.bookings).toHaveLength(0);
    });

    it('en un evento (salida) sigue sin guía ni revisión de agenda', async () => {
      const getProvidersFreeForSpan = jest.fn();
      const run = build({ availability: { getProvidersFreeForSpan, isProviderFreeForSpan: jest.fn() } });
      await run.service.create({ ...guidedDto, departure_id: 2 });
      expect(getProvidersFreeForSpan).not.toHaveBeenCalled();
      expect(run.bookings[0].provider_id).toBeNull();
    });
  });

  // r4 P1-1: the order prices the plan line with the plan price as its shelf price, so an
  // included VAT stays inside it (order total = quoted final_price). A normal service is not marked.
  it('the plan order line carries the plan price mark; a normal service line does not (r4 P1-1)', async () => {
    const planRun = build();
    await planRun.service.create(planDto);
    expect(planLineShelfPrice(planRun.ordersService.create.mock.calls[0][0].items[0])).toBe(1_800_000);

    const hourlyRun = build();
    await hourlyRun.service.create(hourlyDto);
    expect(planLineShelfPrice(hourlyRun.ordersService.create.mock.calls[0][0].items[0])).toBeNull();
  });

  it('a plan on a station also opens its order with the plan price mark (r4 P1-1)', async () => {
    const { service, ordersService, bookings } = build();
    // The real orders.create links the station booking to its order.
    ordersService.create.mockImplementation(async () => {
      bookings[0].order_id = 555;
      return { id: 555 };
    });
    await service.create({ ...planDto, product_id: 300, start_time: '08:00', end_time: '16:00' });
    const line = ordersService.create.mock.calls[0][0].items[0];
    expect(line).toMatchObject({ unit_price: 1_800_000, booking_id: 999 });
    expect(planLineShelfPrice(line)).toBe(1_800_000);
  });

  describe('QUI-1158: precio editado autorizado al crear reserva con orden', () => {
    afterEach(() => {
      (RequestContextService.getContext as jest.Mock).mockReturnValue({
        user_id: 1,
        store_id: 1,
        organization_id: 1,
      });
    });

    it('paquete/plan con final_unit_price autorizado crea la orden con el precio editado y auditoría', async () => {
      (RequestContextService.getContext as jest.Mock).mockReturnValue({
        user_id: 1,
        store_id: 1,
        organization_id: 1,
        roles: ['cashier'],
        permissions: ['store:pos:price_override'],
      });
      const { service, ordersService, prisma } = build();
      const origFindFirst = prisma.products.findFirst;
      prisma.products.findFirst = jest.fn(async (args: any) => {
        const found = await origFindFirst(args);
        return found ? { ...found, allow_pos_price_override: true } : null;
      });

      await service.create({
        ...planDto,
        final_unit_price: 1_500_000,
        price_override_reason: 'Precio especial grupo',
      });

      const orderCall = ordersService.create.mock.calls[0][0];
      const line = orderCall.items[0];
      expect(line).toMatchObject({
        product_name: 'Tour Amazonas 3D/2N (paquete para 3 personas)',
        unit_price: 1_500_000,
        total_price: 1_500_000,
        final_unit_price: 1_500_000,
        catalog_unit_price: 1_800_000,
        is_price_overridden: true,
        price_override_reason: 'Precio especial grupo',
      });
      expect(planLineShelfPrice(line)).toBe(1_800_000);
      expect(orderCall.subtotal).toBe(1_500_000);
      expect(orderCall.total_amount).toBe(1_500_000);
    });

    it('servicio simple con final_unit_price autorizado crea la orden con el precio editado', async () => {
      (RequestContextService.getContext as jest.Mock).mockReturnValue({
        user_id: 1,
        store_id: 1,
        organization_id: 1,
        roles: ['cashier'],
        permissions: ['store:pos:price_override'],
      });
      const { service, ordersService, prisma } = build();
      const origFindFirst = prisma.products.findFirst;
      prisma.products.findFirst = jest.fn(async (args: any) => {
        const found = await origFindFirst(args);
        return found ? { ...found, allow_pos_price_override: true } : null;
      });

      await service.create({
        ...hourlyDto,
        final_unit_price: 45_000,
        price_override_reason: 'Convenio',
      });

      const line = ordersService.create.mock.calls[0][0].items[0];
      expect(line).toMatchObject({
        unit_price: 45_000,
        total_price: 45_000,
        final_unit_price: 45_000,
        is_price_overridden: true,
        price_override_reason: 'Convenio',
      });
    });

    it('rechaza final_unit_price si allow_pos_price_override es false o si falta permiso', async () => {
      (RequestContextService.getContext as jest.Mock).mockReturnValue({
        user_id: 1,
        store_id: 1,
        organization_id: 1,
        roles: ['cashier'],
        permissions: ['store:pos:price_override'],
      });
      const lockedRun = build();
      await expect(
        lockedRun.service.create({ ...planDto, final_unit_price: 1_500_000 }),
      ).rejects.toMatchObject({ errorCode: 'POS_PRICE_OVERRIDE_NOT_ALLOWED_001' });

      (RequestContextService.getContext as jest.Mock).mockReturnValue({
        user_id: 1,
        store_id: 1,
        organization_id: 1,
        roles: ['cashier'],
        permissions: [],
      });
      const noPermRun = build();
      const origFindFirst = noPermRun.prisma.products.findFirst;
      noPermRun.prisma.products.findFirst = jest.fn(async (args: any) => {
        const found = await origFindFirst(args);
        return found ? { ...found, allow_pos_price_override: true } : null;
      });
      await expect(
        noPermRun.service.create({ ...planDto, final_unit_price: 1_500_000 }),
      ).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });

    });

    it('desde la tienda en línea (storefrontDirect) rechaza el precio editado aunque haya permiso y el producto lo permita', async () => {
      (RequestContextService.getContext as jest.Mock).mockReturnValue({
        user_id: 1,
        store_id: 1,
        organization_id: 1,
        roles: ['cashier'],
        permissions: ['store:pos:price_override'],
      });
      const { service, ordersService, prisma } = build();
      const origFindFirst = prisma.products.findFirst;
      prisma.products.findFirst = jest.fn(async (args: any) => {
        const found = await origFindFirst(args);
        return found ? { ...found, allow_pos_price_override: true } : null;
      });

      await expect(
        service.create({ ...hourlyDto, final_unit_price: 45_000 }, { storefrontDirect: true }),
      ).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
      expect(ordersService.create).not.toHaveBeenCalled();
    });

    it('un precio editado que no es un número válido responde con error tipado en español', async () => {
      const { service, ordersService } = build();

      await expect(
        service.create({ ...hourlyDto, final_unit_price: -5 }),
      ).rejects.toMatchObject({
        errorCode: 'SYS_VALIDATION_001',
        message: 'El precio editado debe ser un número válido.',
      });
      expect(ordersService.create).not.toHaveBeenCalled();
    });
  });

  it('sin cupos: no queda reserva y la orden se compensa', async () => {
    const noSeats = jest.fn().mockRejectedValue(new VendixHttpException(ErrorCodes.SERVICE_PLAN_008));
    const { service, bookings, ordersService } = build({ reserveSeats: noSeats });
    await expect(service.create(planDto)).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_008' });

    expect(bookings).toHaveLength(0);
    expect(ordersService.update).toHaveBeenCalledWith(555, expect.objectContaining({ state: 'cancelled' }));
  });

  it('dos reservas compitiendo por el último cupo: la que aborta la base responde error de cupos', async () => {
    const raced = jest.fn().mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Transaction failed due to a write conflict', { code: 'P2034', clientVersion: 'test' }),
    );
    const { service, bookings } = build({ reserveSeats: raced });
    await expect(service.create(planDto)).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_008' });
    expect(bookings).toHaveLength(0);
  });

  it('cancelar una reserva de plan devuelve sus cupos en la misma transacción', async () => {
    const { service, bookings, executeRaw } = build();
    bookings.push({ id: 7, store_id: 1, product_id: 200, status: 'confirmed', departure_id: 2, pax_adults: 2, pax_children: 1, product: {} });
    await service.cancel(7);

    expect(executeRaw).toHaveBeenCalledTimes(1);
    expect(executeRaw.mock.calls[0].slice(1)).toEqual([3, 2, 1]);
    expect(bookings[0].status).toBe('cancelled');
  });

  it('cancelar una reserva normal no toca cupos', async () => {
    const { service, bookings, executeRaw } = build();
    bookings.push({ id: 8, store_id: 1, product_id: 100, status: 'confirmed', departure_id: null, pax_adults: null, pax_children: null, product: {} });
    await service.cancel(8);

    expect(executeRaw).not.toHaveBeenCalled();
    expect(bookings[0].status).toBe('cancelled');
  });

  it('eliminar una reserva pendiente de plan devuelve sus cupos antes de borrarla', async () => {
    const { service, bookings, executeRaw } = build();
    bookings.push({ id: 9, store_id: 1, product_id: 200, status: 'pending', departure_id: 2, pax_adults: 4, pax_children: 0, product: {} });
    await service.deleteBooking(9);

    expect(executeRaw.mock.calls[0].slice(1)).toEqual([4, 2, 1]);
    expect(bookings).toHaveLength(0);
  });

  it('cancelar dos veces a la vez la misma reserva de plan devuelve sus cupos una sola vez', async () => {
    const { service, bookings, executeRaw } = build();
    bookings.push({ id: 11, store_id: 1, product_id: 200, status: 'confirmed', departure_id: 2, pax_adults: 2, pax_children: 0, product: {} });
    // Both requests read "confirmed" before either commits.
    const results = await Promise.allSettled([service.cancel(11), service.cancel(11)]);

    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: expect.any(ConflictException) });
    expect(executeRaw).toHaveBeenCalledTimes(1);
    expect(bookings[0].status).toBe('cancelled');
  });

  it('una reserva ya cancelada no se vuelve a cancelar ni devuelve cupos', async () => {
    const { service, bookings, executeRaw } = build();
    bookings.push({ id: 12, store_id: 1, product_id: 200, status: 'cancelled', departure_id: 2, pax_adults: 2, pax_children: 0, product: {} });
    await expect(service.cancel(12)).rejects.toBeInstanceOf(BadRequestException);
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('eliminar una reserva que otra petición acaba de cancelar no devuelve cupos', async () => {
    const { service, bookings, executeRaw, prisma } = build();
    bookings.push({ id: 13, store_id: 1, product_id: 200, status: 'pending', departure_id: 2, pax_adults: 2, pax_children: 0, product: {} });
    // The delete reads "pending", then a concurrent cancel commits before its transaction.
    prisma.$transaction.mockImplementationOnce(async (cb: any) => {
      bookings[0].status = 'cancelled';
      return cb(prisma);
    });
    await expect(service.deleteBooking(13)).rejects.toBeInstanceOf(BadRequestException);
    expect(executeRaw).not.toHaveBeenCalled();
    expect(bookings).toHaveLength(1);
  });

  it('un hold de un plan con cobro para reservar de la estación valida el grupo, guarda personas y salida y toma los cupos', async () => {
    const { service, bookings, servicePlans, prisma } = build({ prepay: true });
    const held = await service.hold({
      customer_id: 1, product_id: 300, date: '2099-02-10', start_time: '08:00', end_time: '16:00',
      departure_id: 2, pax_adults: 2, pax_children: 1,
    });

    expect(servicePlans.resolveBooking).toHaveBeenCalledWith(
      expect.objectContaining({ id: 300 }),
      expect.objectContaining({ departure_id: 2, pax_adults: 2, pax_children: 1 }),
    );
    expect(bookings[0]).toMatchObject({ departure_id: 2, pax_adults: 2, pax_children: 1 });
    expect(bookings[0].expires_at).toBeInstanceOf(Date);
    expect(servicePlans.reserveSeatsInTx).toHaveBeenCalledWith(prisma, { storeId: 1, productId: 300, departureId: 2, pax: 3 });
    expect(held).toMatchObject({ payment_path: '/pay/tok' });
  });

  it('un hold de plan por persona guarda en quoted_amount el total del plan antes del cobro para reservar (r2 P1-1)', async () => {
    const { service, bookings, servicePlans, prisma } = build({ prepay: true });
    servicePlans.resolveBooking.mockResolvedValueOnce({
      date: '2099-02-10', endDate: null, departureId: 2, paxAdults: 4, paxChildren: 0, totalPax: 4,
      price: 3_400_000, unitPrice: 850_000, priceMode: 'per_person', priceSource: 'base', departureTime: null,
    });
    await service.hold({
      customer_id: 1, product_id: 300, date: '2099-02-10', start_time: '08:00', end_time: '16:00',
      departure_id: 2, pax_adults: 4, pax_children: 0,
    });

    expect(bookings[0].quoted_amount).toBe(3_400_000);
    const quoteWrite = prisma.bookings.update.mock.calls.findIndex((c: any[]) => c[0].data.quoted_amount === 3_400_000);
    const startHold = (service as any).rentalPrepay.startHoldInTx;
    expect(prisma.bookings.update.mock.invocationCallOrder[quoteWrite]).toBeLessThan(startHold.mock.invocationCallOrder[0]);
  });

  it('un paquete con estación a tarifa de la estación (station_rate) no es plan en el hold: no resuelve grupo ni cupos (r2 P2-1)', async () => {
    const { service, servicePlans } = build({ prepay: true });
    await service.hold({ customer_id: 1, product_id: 301, date: '2099-02-10', start_time: '08:00', end_time: '16:00' });

    expect(servicePlans.resolveBooking).not.toHaveBeenCalled();
    expect(servicePlans.reserveSeatsInTx).not.toHaveBeenCalled();
  });

  it('un hold público de un plan sin paso de pago (sin estación) se rechaza antes de escribir: sin reserva ni cupos', async () => {
    const { service, bookings, servicePlans } = build();
    await expect(
      service.hold({
        customer_id: 1, product_id: 200, date: '2099-02-10', start_time: '08:00', end_time: '18:00',
        departure_id: 2, pax_adults: 2, pax_children: 1,
      }),
    ).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_029', message: 'Este plan se reserva desde el carrito de la tienda.' });
    expect(bookings).toHaveLength(0);
    expect(servicePlans.reserveSeatsInTx).not.toHaveBeenCalled();
  });

  it('un hold de un plan en estación sin cobro para reservar ni anticipo se revierte entero: sin reserva ni cupos', async () => {
    const { service, bookings } = build();
    await expect(
      service.hold({
        customer_id: 1, product_id: 300, date: '2099-02-10', start_time: '08:00', end_time: '16:00',
        departure_id: 2, pax_adults: 2, pax_children: 1,
      }),
    ).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_029' });
    expect(bookings).toHaveLength(0);
  });

  it('el checkout une un plan a la orden que ya cotizó: no crea otra orden, guarda personas y toma cupos', async () => {
    const { service, bookings, servicePlans, ordersService, prisma } = build();
    prisma.orders = { findFirst: jest.fn().mockResolvedValue({ id: 321 }) };
    await service.create({ ...planDto, order_id: 321 }, { checkoutPlanLine: true });

    expect(ordersService.create).not.toHaveBeenCalled();
    expect(bookings[0]).toMatchObject({ order_id: 321, departure_id: 2, pax_adults: 2, pax_children: 1 });
    expect(servicePlans.reserveSeatsInTx).toHaveBeenCalledWith(prisma, { storeId: 1, productId: 200, departureId: 2, pax: 3 });
  });

  it('paquete con variante: el plan se resuelve con el precio de la variante elegida', async () => {
    const { service, servicePlans } = build();
    await service.create({ ...planDto, skip_order_creation: true, product_variant_id: 71 }, { checkoutPlanLine: true });

    expect(servicePlans.resolveBooking).toHaveBeenCalledWith(
      expect.objectContaining({ id: 200 }),
      expect.objectContaining({ variant: expect.objectContaining({ id: 71, price_override: 1_200_000 }) }),
    );
  });

  it('variante por hora de un producto Paquete no entra al flujo de plan', async () => {
    const { service, servicePlans, bookings } = build();
    await service.create({ ...planDto, skip_order_creation: true, product_variant_id: 72 });

    expect(servicePlans.resolveBooking).not.toHaveBeenCalled();
    expect(servicePlans.reserveSeatsInTx).not.toHaveBeenCalled();
    expect(bookings[0]).toMatchObject({ departure_id: null, pax_adults: null });
  });

  it('el checkout reserva un plan con estación antes de su orden (skip_order_creation): guarda personas y toma cupos', async () => {
    const { service, bookings, servicePlans, ordersService } = build();
    await service.create({ ...planDto, skip_order_creation: true }, { checkoutPlanLine: true });

    expect(ordersService.create).not.toHaveBeenCalled();
    expect(bookings[0]).toMatchObject({ order_id: null, departure_id: 2, pax_adults: 2 });
    expect(servicePlans.reserveSeatsInTx).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['skip_order_creation', { skip_order_creation: true }],
    ['order_id de otra orden', { order_id: 321 }],
  ])('POST /store/reservations rechaza un plan con %s: sin reserva ni cupos (r2 P3-2)', async (_label, extra) => {
    const { service, bookings, servicePlans, ordersService, prisma } = build();
    prisma.orders = { findFirst: jest.fn().mockResolvedValue({ id: 321 }) };
    await expect(service.create({ ...planDto, ...extra })).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_030' });

    expect(bookings).toHaveLength(0);
    expect(ordersService.create).not.toHaveBeenCalled();
    expect(servicePlans.reserveSeatsInTx).not.toHaveBeenCalled();
  });

  it.each([
    ['plan sin estación', 200],
    ['plan con estación', 300],
  ])('POST /ecommerce/bookings rechaza un %s con SERVICE_PLAN_029: sin reserva, orden ni cupos (NO-GO #1519 P1-1)', async (_label, productId) => {
    const { service, bookings, servicePlans, ordersService } = build();
    await expect(
      service.create({ ...planDto, product_id: productId, channel: 'ecommerce' }, { storefrontDirect: true }),
    ).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_029', message: 'Este plan se reserva desde el carrito de la tienda.' });

    expect(bookings).toHaveLength(0);
    expect(ordersService.create).not.toHaveBeenCalled();
    expect(servicePlans.resolveBooking).not.toHaveBeenCalled();
    expect(servicePlans.reserveSeatsInTx).not.toHaveBeenCalled();
  });

  it('POST /ecommerce/bookings sigue creando la reserva de un servicio normal (NO-GO #1519 P1-1)', async () => {
    const { service, bookings, ordersService } = build();
    await service.create(
      { customer_id: 1, product_id: 100, date: '2099-02-10', start_time: '10:00', end_time: '11:00', channel: 'ecommerce' } as any,
      { storefrontDirect: true },
    );

    expect(bookings).toHaveLength(1);
    expect(ordersService.create).toHaveBeenCalledTimes(1);
  });

  it('un paquete por horas con salida con hora empieza a esa hora, termina al cumplir la duración y no es de varios días', async () => {
    const { service, bookings, servicePlans } = build();
    // Pasa Día de 8 horas: paquete sin días, duración en horas.
    (servicePlans.resolveBooking as jest.Mock).mockResolvedValueOnce({
      date: '2099-02-10', endDate: null, departureId: 2, paxAdults: 4, paxChildren: 0, totalPax: 4,
      price: 3_400_000, unitPrice: 850_000, priceMode: 'per_person', priceSource: 'base', departureTime: '07:30',
    });
    const prisma = (service as any).prisma;
    const hourlyPackage = { ...plan, id: 300, plan_duration_days: null, service_duration_minutes: 480, service_duration_unit: 'hours' };
    prisma.products.findFirst.mockImplementationOnce(() => Promise.resolve(hourlyPackage));

    await service.create({ customer_id: 1, product_id: 300, date: '2099-02-10', departure_id: 2, pax_adults: 4 } as any);

    expect(bookings[0]).toMatchObject({ start_time: '07:30', end_time: '15:30', end_date: null, departure_id: 2, pax_adults: 4 });
  });

  it('QUI-1123 r2: un paquete de agenda fija solo entra a la hora fija de su salida, aunque llegue otra hora', async () => {
    const { service, bookings, servicePlans } = build();
    (servicePlans.resolveBooking as jest.Mock).mockResolvedValueOnce({
      date: '2099-02-10', endDate: null, departureId: 2, paxAdults: 2, paxChildren: 0, totalPax: 2,
      price: 1_700_000, unitPrice: 850_000, priceMode: 'per_person', priceSource: 'base', departureTime: '07:30',
    });
    const prisma = (service as any).prisma;
    const hourlyPackage = { ...plan, id: 300, plan_duration_days: null, service_duration_minutes: 480, service_duration_unit: 'hours' };
    prisma.products.findFirst.mockImplementationOnce(() => Promise.resolve(hourlyPackage));

    await service.create({
      customer_id: 1, product_id: 300, date: '2099-02-10', departure_id: 2, pax_adults: 2,
      start_time: '13:00', end_time: '21:00',
    } as any);

    expect(bookings[0]).toMatchObject({ start_time: '07:30', end_time: '15:30', departure_id: 2 });
  });

  it('regresión: un servicio por horas sigue apartándose con hold', async () => {
    const { service, bookings } = build();
    await service.hold({ customer_id: 1, product_id: 100, date: '2099-02-10', start_time: '10:00', end_time: '11:00' });
    expect(bookings).toHaveLength(1);
  });

  describe('Ticket A: un paquete de varios días a fecha libre se reprograma con sus N × 24 h', () => {
    const dayBooking = (productId: number) => ({
      id: 12, store_id: 1, product_id: productId, customer_id: 1, provider_id: 5, status: 'confirmed', departure_id: null,
      pax_adults: 2, pax_children: 0, quoted_amount: 900_000, date: new Date('2099-12-10T00:00:00Z'),
      start_time: '09:00', end_time: '09:00', end_date: new Date('2099-12-12T00:00:00Z'), product: {},
    });

    it('reprogramar al 15 a las 14:00 lo deja del 15 14:00 al 17 14:00 y conserva personas y precio', async () => {
      const { service, bookings } = build();
      bookings.push(dayBooking(500));
      await service.reschedule(12, { date: '2099-12-15', start_time: '14:00', end_time: '23:59' } as any);
      expect(bookings[0]).toMatchObject({ start_time: '14:00', end_time: '14:00', pax_adults: 2, quoted_amount: 900_000 });
      expect(bookings[0].date.toISOString().slice(0, 10)).toBe('2099-12-15');
      expect(bookings[0].end_date.toISOString().slice(0, 10)).toBe('2099-12-17');
    });

    it('un paquete antiguo sin duración en minutos usa plan_duration_days (3 días)', async () => {
      const { service, bookings } = build();
      bookings.push(dayBooking(200));
      await service.reschedule(12, { date: '2099-12-15', start_time: '14:00', end_time: '15:00' } as any);
      expect(bookings[0]).toMatchObject({ start_time: '14:00', end_time: '14:00' });
      expect(bookings[0].end_date.toISOString().slice(0, 10)).toBe('2099-12-18');
    });

    it('revisa la agenda del profesional con el fin real (día y hora) y rechaza el choque sin mover la reserva', async () => {
      const { service, bookings } = build();
      bookings.push(dayBooking(500));
      const availability = (service as any).availabilityService;
      availability.isSlotAvailable.mockResolvedValueOnce(false);
      await expect(
        service.reschedule(12, { date: '2099-12-15', start_time: '14:00', end_time: '14:00' } as any),
      ).rejects.toThrow('El nuevo horario solicitado no está disponible');
      expect(availability.isSlotAvailable).toHaveBeenCalledWith(500, '2099-12-15', '14:00', '14:00', 5, 12, '2099-12-17');
      expect(bookings[0].date.toISOString().slice(0, 10)).toBe('2099-12-10');
    });

    it('tienda: la solicitud de reagenda guarda el fin a la hora de entrada', async () => {
      const { service, bookings, prisma } = build();
      bookings.push(dayBooking(500));
      const booking = await service.findOne(12);
      await service.requestReschedule(booking, { date: '2099-12-15', start_time: '14:00', end_time: '23:59' }, { requestedByCustomerId: 1 });
      expect(prisma.booking_reschedule_requests.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ requested_start_time: '14:00', requested_end_time: '14:00' }) }),
      );
    });
  });

  describe('r5 P1-1: paquete por horas a fecha libre se reagenda como en develop', () => {
    const freeBooking = () => ({
      id: 11, store_id: 1, product_id: 400, customer_id: 1, status: 'confirmed', departure_id: null,
      pax_adults: 4, pax_children: 1, quoted_amount: 400_000, date: new Date('2099-03-01T00:00:00Z'),
      start_time: '10:00', end_time: '12:00', product: {},
    });

    it('panel: mueve fecha y hora y conserva personas y precio', async () => {
      const { service, bookings, servicePlans } = build();
      bookings.push(freeBooking());
      await service.reschedule(11, { date: '2099-03-05', start_time: '14:00', end_time: '16:00' } as any);
      expect(bookings[0]).toMatchObject({
        start_time: '14:00', end_time: '16:00', pax_adults: 4, pax_children: 1, quoted_amount: 400_000,
      });
      expect(bookings[0].date.toISOString().slice(0, 10)).toBe('2099-03-05');
      expect(servicePlans.assertStoreOpenOn).toHaveBeenCalledWith(400, '2099-03-05');
    });

    it('revalida el día laborable: día cerrado → SERVICE_PLAN_028 y la reserva no cambia', async () => {
      const { service, bookings, servicePlans } = build();
      bookings.push(freeBooking());
      servicePlans.assertStoreOpenOn.mockRejectedValueOnce(
        Object.assign(new Error('closed'), { errorCode: 'SERVICE_PLAN_028' }),
      );
      await expect(
        service.reschedule(11, { date: '2099-03-06', start_time: '14:00', end_time: '16:00' } as any),
      ).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_028' });
      expect(bookings[0]).toMatchObject({ start_time: '10:00', end_time: '12:00' });
    });

    it('tienda: la solicitud de reagenda se crea para el paquete por horas', async () => {
      const { service, bookings, prisma } = build();
      bookings.push(freeBooking());
      const booking = await service.findOne(11);
      await service.requestReschedule(booking, { date: '2099-03-05', start_time: '14:00', end_time: '16:00' }, { requestedByCustomerId: 1 });
      expect(prisma.booking_reschedule_requests.create).toHaveBeenCalled();
    });

    it('un plan con evento sigue rechazado (panel y tienda)', async () => {
      const { service, bookings } = build();
      bookings.push({ ...freeBooking(), departure_id: 2 });
      await expect(
        service.reschedule(11, { date: '2099-03-05', start_time: '14:00', end_time: '16:00' } as any),
      ).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_016' });
      const booking = await service.findOne(11);
      await expect(
        service.requestReschedule(booking, { date: '2099-03-05', start_time: '14:00', end_time: '16:00' }, {}),
      ).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_016' });
    });
  });
});

// QUI-1060 (revisión) — punta a punta de servicio: la salida multi-día que ofrece
// `AvailabilityService.getAvailableSlots` (real) se reserva con `create()` sin 409,
// y la agenda filtrada solo con `date_from` trae las reservas de varios días en curso.
describe('ReservationsService — servicios de varios días con profesional (QUI-1060)', () => {
  // 2099-11-16 es lunes. Todos los días abiertos 08:00-18:00; Ana trabaja 09:00-18:00.
  const MON = '2099-11-16';
  const WED = '2099-11-18';
  const tour = {
    id: 300, store_id: 1, name: 'Expedición 2 días', base_price: '900000.00', is_on_sale: false, sale_price: null,
    track_inventory: false, requires_booking: true, requires_station: false, booking_mode: 'provider_required',
    service_duration_minutes: 2880, buffer_minutes: 0, usage_nature: null, is_ingredient: false, is_sellable: true,
    service_pricing_type: 'per_hour', plan_duration_days: null, plan_departure_mode: null, plan_min_pax: null, plan_max_pax: null,
  };
  const ana = { id: 5, store_id: 1, display_name: 'Ana', avatar_url: null, uses_store_hours: false, is_active: true };

  function build(existing: any[] = []) {
    const { AvailabilityService } = jest.requireActual('./availability.service');
    const { BusinessHoursService } = jest.requireActual('./business-hours/business-hours.service');
    const bookings: any[] = [...existing];
    const week = new Map([0, 1, 2, 3, 4, 5, 6].map((d) => [d, [{ start_time: '08:00', end_time: '18:00' }]]));
    const prisma: any = {
      products: { findFirst: jest.fn(({ where }: any) => Promise.resolve(where.id === tour.id ? tour : null)) },
      product_variants: { findFirst: jest.fn().mockResolvedValue(null) },
      service_providers: { findMany: jest.fn().mockResolvedValue([ana]) },
      provider_services: {
        findFirst: jest.fn().mockResolvedValue({ id: 1, provider: { id: 5, is_active: true } }),
        findMany: jest.fn().mockResolvedValue([{ provider: { id: 5, is_active: true } }]),
      },
      provider_schedules: {
        findMany: jest.fn().mockResolvedValue(
          [0, 1, 2, 3, 4, 5, 6].map((d) => ({ provider_id: 5, day_of_week: d, start_time: '09:00', end_time: '18:00', is_active: true })),
        ),
      },
      provider_exceptions: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue(null) },
      bookings: {
        findMany: jest.fn(() => Promise.resolve(bookings.map((b) => ({ ...b })))),
        findFirst: jest.fn(({ where }: any = {}) => {
          const found = where?.id ? bookings.find((b) => b.id === where.id) : null;
          return Promise.resolve(found ? { ...found } : null);
        }),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(({ data }: any) => {
          const created = { id: 999, ...data, product: { name: tour.name }, customer: { first_name: 'Lola', last_name: 'Pérez' } };
          bookings.push(created);
          return Promise.resolve({ ...created });
        }),
        update: jest.fn(({ where, data }: any) => {
          const target = bookings.find((b) => b.id === where.id);
          Object.assign(target, data);
          return Promise.resolve({ ...target });
        }),
      },
      tables: { updateMany: jest.fn() },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const hours: any = Object.assign(Object.create(BusinessHoursService.prototype), {
      prisma,
      loadStoreHours: jest.fn().mockResolvedValue(week),
      loadStoreWindows: jest.fn().mockResolvedValue(week),
    });
    const availability = new AvailabilityService(prisma, hours);
    const service = new ReservationsService(
      prisma,
      availability,
      { create: jest.fn().mockResolvedValue({ id: 555 }), update: jest.fn() } as any,
      { signUrl: jest.fn((u: string) => Promise.resolve(u)) } as any,
      { emit: jest.fn() } as any,
      { resolvePrice: jest.fn(() => ({ unitPrice: 900000 })) } as any,
      {} as any,
      {} as any,
      { record: jest.fn() } as any,
    );
    return { service, availability, prisma, bookings };
  }

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1, user_id: 1, organization_id: 1 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('P0-2: la salida que ofrece getAvailableSlots se reserva sin 409 y guarda su fecha de fin real', async () => {
    const { service, availability, bookings } = build();
    const [slot] = await availability.getAvailableSlots(tour.id, MON, MON);
    expect(slot).toMatchObject({ date: MON, start_time: '09:00', end_time: '09:00', end_date: WED });

    await expect(
      service.create({
        customer_id: 1,
        product_id: tour.id,
        provider_id: slot.available_providers[0].id,
        date: slot.date,
        start_time: slot.start_time,
        end_time: slot.end_time,
        end_date: slot.end_date,
      } as any),
    ).resolves.toBeDefined();
    expect(bookings[0]).toMatchObject({ provider_id: 5, start_time: '09:00', end_time: '09:00', end_date: new Date(WED) });
  });

  it('P0-2: sin end_date ni profesional elegido, la salida se valida y se guarda con su día de fin (D+2, no D+1)', async () => {
    const { service, availability, bookings } = build();
    const [slot] = await availability.getAvailableSlots(tour.id, MON, MON);
    await expect(
      service.create({ customer_id: 1, product_id: tour.id, date: slot.date, start_time: slot.start_time, end_time: slot.end_time } as any),
    ).resolves.toBeDefined();
    expect(bookings[0]).toMatchObject({ provider_id: 5, end_date: new Date(WED) });
  });

  it('P0-2: si el profesional ya tiene una reserva dentro del tramo, sigue respondiendo 409', async () => {
    const { service } = build([
      { id: 1, provider_id: 5, product_id: tour.id, date: new Date('2099-11-17'), end_date: null, start_time: '10:00', end_time: '11:00', status: 'confirmed' },
    ]);
    await expect(
      service.create({ customer_id: 1, product_id: tour.id, provider_id: 5, date: MON, start_time: '09:00', end_time: '09:00', end_date: WED } as any),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('ReservationsService.findAll — agenda con reservas de varios días (QUI-1060)', () => {
  function build() {
    const prisma: any = {
      bookings: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
    };
    const service = new ReservationsService(
      prisma, {} as any, {} as any, { signUrl: jest.fn() } as any, { emit: jest.fn() } as any,
      {} as any, {} as any, {} as any, { record: jest.fn() } as any,
    );
    return { service, prisma };
  }
  const whereOf = (prisma: any) => prisma.bookings.findMany.mock.calls[0][0].where;
  const running = (from: string) => ({ date: { lt: new Date(from) }, end_date: { gte: new Date(from) } });

  it('con date_from y date_to trae las que salen en el rango y las de varios días en curso', async () => {
    const { service, prisma } = build();
    await service.findAll({ date_from: '2026-11-18', date_to: '2026-11-18' } as any);
    expect(whereOf(prisma).OR).toEqual([
      { date: { gte: new Date('2026-11-18'), lte: new Date('2026-11-18') } },
      running('2026-11-18'),
    ]);
    expect(prisma.bookings.count).toHaveBeenCalledWith({ where: whereOf(prisma) });
  });

  it('P1-5: solo con date_from también trae las de varios días en curso', async () => {
    const { service, prisma } = build();
    await service.findAll({ date_from: '2026-11-18' } as any);
    expect(whereOf(prisma).OR).toEqual([{ date: { gte: new Date('2026-11-18') } }, running('2026-11-18')]);
  });

  it('solo con date_to filtra por día de salida (sin rama de en curso)', async () => {
    const { service, prisma } = build();
    await service.findAll({ date_to: '2026-11-18' } as any);
    expect(whereOf(prisma).OR).toEqual([{ date: { lte: new Date('2026-11-18') } }]);
  });

  it('combina la búsqueda y el rango en un AND sin pisar el OR de la búsqueda', async () => {
    const { service, prisma } = build();
    await service.findAll({ search: 'BKG', date_from: '2026-11-18', date_to: '2026-11-20' } as any);
    const where = whereOf(prisma);
    expect(where.OR).toBeUndefined();
    expect(where.AND).toEqual([
      { OR: [expect.objectContaining({ booking_number: expect.anything() }), expect.objectContaining({ notes: expect.anything() })] },
      { OR: [{ date: { gte: new Date('2026-11-18'), lte: new Date('2026-11-20') } }, running('2026-11-18')] },
    ]);
  });

  it('sin fechas no agrega filtro de fecha', async () => {
    const { service, prisma } = build();
    await service.findAll({} as any);
    expect(whereOf(prisma).OR).toBeUndefined();
    expect(whereOf(prisma).AND).toBeUndefined();
  });
});

describe('ReservationsService.resolvePanelRescheduleTimes — QUI-1090 r3 P2-2', () => {
  function build(product: Record<string, unknown>) {
    const prisma: any = {
      bookings: { findFirst: jest.fn().mockResolvedValue({ product_id: 3 }) },
      products: {
        findFirst: jest.fn().mockResolvedValue({
          service_duration_minutes: 2880,
          service_duration_unit: 'day',
          service_pricing_type: 'fixed',
          plan_duration_days: null,
          service_arrival_time: null,
          booking_mode: 'free_booking',
          requires_station: false,
          ...product,
        }),
      },
    };
    const service = new ReservationsService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      { record: jest.fn() } as any,
      {} as any,
    );
    return { service, prisma };
  }

  it('servicio de días sin horas: inicio = llegada y fin = inicio + duración (como al crear)', async () => {
    const { service } = build({ service_duration_minutes: 1440, service_arrival_time: '15:00' });
    const dto = await service.resolvePanelRescheduleTimes(7, { date: '2026-12-10' });
    expect(dto).toMatchObject({ date: '2026-12-10', start_time: '15:00', end_time: '15:00' });
  });

  it('servicio de días sin llegada: 00:00 + duración, nunca 23:59', async () => {
    const { service } = build({ service_duration_minutes: 2880 });
    const dto = await service.resolvePanelRescheduleTimes(7, { date: '2026-12-10' });
    expect(dto.start_time).toBe('00:00');
    expect(dto.end_time).toBe('00:00');
  });

  it('servicio por horas sin horas → 400 con mensaje humano', async () => {
    const { service } = build({ service_duration_minutes: 60, service_duration_unit: 'minute' });
    await expect(
      service.resolvePanelRescheduleTimes(7, { date: '2026-12-10' }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'SERVICE_BOOKING_START_TIME_001' }),
    });
  });

  it('con horas explícitas no consulta nada y las conserva', async () => {
    const { service, prisma } = build({});
    const dto = await service.resolvePanelRescheduleTimes(7, {
      date: '2026-12-10',
      start_time: '09:00',
      end_time: '10:00',
    });
    expect(dto).toMatchObject({ start_time: '09:00', end_time: '10:00' });
    expect(prisma.bookings.findFirst).not.toHaveBeenCalled();
  });
});

describe('ReservationsService — QUI-1167 reserva de una estación sin servicio', () => {
  // Rafael (6-dic, option B): every new booking needs a service; old bookings without one stay
  // readable, cancellable and confirmable. The clock is fixed at 10:00 in Bogotá on `day`.
  const NOW = new Date('2030-03-10T15:00:00Z');
  const day = '2030-03-10';
  const stationOnlyDto = { station_id: 3, date: day, start_time: '10:00', end_time: '12:00', customer_id: 5, channel: 'pos' } as any;

  function build(station: Record<string, unknown> | null = { id: 3, name: 'Cava 1', service_optional: true }) {
    const bookings: any[] = [];
    const prisma: any = {
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      service_stations: { findFirst: jest.fn().mockResolvedValue(station) },
      products: { findFirst: jest.fn().mockResolvedValue(null) },
      service_allocations: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      bookings: {
        findFirst: jest.fn(({ where }: any) => Promise.resolve(bookings.find((b) => b.id === where.id) ?? null)),
        create: jest.fn(({ data }: any) => {
          const row = { id: 40, ...data, customer: { first_name: 'Ana', last_name: 'Ruiz' }, product: null };
          bookings.push(row);
          return Promise.resolve({ ...row });
        }),
        updateMany: jest.fn(({ where, data }: any) => {
          const target = bookings.find((b) => b.id === where.id && b.status === where.status);
          if (!target) return Promise.resolve({ count: 0 });
          Object.assign(target, data);
          return Promise.resolve({ count: 1 });
        }),
        findUniqueOrThrow: jest.fn(({ where }: any) => Promise.resolve({ ...bookings.find((b) => b.id === where.id) })),
      },
      store_users: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      tables: { findFirst: jest.fn().mockResolvedValue({ id: 8 }) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const eventEmitter: any = { emit: jest.fn() };
    const availabilityService: any = { validateNoOverlapForCustomer: jest.fn().mockResolvedValue(undefined), isSlotAvailable: jest.fn() };
    const coordinator: any = { allocateBooking: jest.fn().mockResolvedValue({ id: 900, station_id: 3 }), releaseBooking: jest.fn() };
    const service = new ReservationsService(
      prisma, availabilityService, {} as any, { signUrl: jest.fn((u: string) => Promise.resolve(u)) } as any, eventEmitter,
      {} as any, {} as any, {} as any, { record: jest.fn() } as any, coordinator,
    );
    jest.spyOn(service as any, 'generateBookingNumber').mockResolvedValue('BKG-1');
    return { service, prisma, bookings, coordinator, eventEmitter, availabilityService };
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
    (RequestContextService.getContext as jest.Mock).mockReturnValue({ user_id: 1, store_id: 1, organization_id: 1 });
  });
  afterEach(() => jest.useRealTimers());

  it('decisión de Rafael (opción B): una reserva sin servicio se rechaza siempre con 400, para ahora o a futuro', async () => {
    const message = 'Para agendar una reserva elige un servicio. Para usar una estación sin servicio, ábrela desde Estaciones o el POS.';
    for (const when of [
      { start_time: '10:00', end_time: '12:00' }, // right now
      { start_time: '09:45', end_time: '11:00' }, // a moment ago
      { start_time: '16:00', end_time: '17:00' }, // later today
      { date: '2030-03-11' }, // tomorrow
      { date: '2030-04-01', start_time: '08:00' }, // another month
      { station_id: undefined }, // no station either
    ]) {
      const { service, prisma, coordinator, eventEmitter } = build();
      const err = await service.create({ ...stationOnlyDto, ...when }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).message).toBe(message);
      expect(prisma.service_stations.findFirst).not.toHaveBeenCalled();
      expect(prisma.bookings.create).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(coordinator.allocateBooking).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    }
  });

  it('la tienda en línea y el checkout de planes siempre exigen el servicio', async () => {
    const { service, prisma } = build();
    await expect(service.create(stationOnlyDto, { storefrontDirect: true })).rejects.toThrow('Elige el servicio que quieres reservar.');
    await expect(service.create(stationOnlyDto, { checkoutPlanLine: true })).rejects.toThrow('Elige el servicio que quieres reservar.');
    expect(prisma.service_stations.findFirst).not.toHaveBeenCalled();
    expect(prisma.bookings.create).not.toHaveBeenCalled();
  });

  it('una reserva vieja sin servicio se sigue leyendo', async () => {
    const { service, bookings } = build();
    bookings.push({ id: 44, store_id: 1, status: 'pending', product_id: null, product: null, customer: null, date: new Date(`${day}T00:00:00.000Z`), start_time: '10:00', end_time: '12:00' });
    await expect(service.findOne(44)).resolves.toMatchObject({ id: 44, product_id: null, status: 'pending' });
  });

  it('confirmar y cancelar una reserva sin servicio confirma y libera su estación como cualquier reserva de estación', async () => {
    const { service, prisma, bookings, coordinator } = build();
    bookings.push({ id: 41, store_id: 1, status: 'pending', product_id: null, product: null, date: new Date(`${day}T00:00:00.000Z`) });
    jest.spyOn(service, 'findOne').mockImplementation(async (id: number) => ({ ...bookings.find((b) => b.id === id) }) as any);
    prisma.service_allocations.findFirst.mockResolvedValue({ id: 900, expires_at: null });

    await (service as any).transition(41, 'confirmed');
    expect(prisma.products.findFirst).not.toHaveBeenCalled();
    expect(prisma.service_allocations.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 900 }, data: expect.objectContaining({ state: 'confirmed' }) }));

    await (service as any).transition(41, 'cancelled');
    expect(coordinator.releaseBooking).toHaveBeenCalledWith(prisma, 1, 41, 'cancelled');
  });

  it('no regresión: una reserva con servicio sin estación no toca asignaciones al confirmar', async () => {
    const { service, prisma, bookings, coordinator } = build();
    bookings.push({ id: 42, store_id: 1, status: 'pending', product_id: 10, date: new Date(`${day}T00:00:00.000Z`) });
    jest.spyOn(service, 'findOne').mockImplementation(async (id: number) => ({ ...bookings.find((b) => b.id === id) }) as any);
    prisma.products.findFirst.mockResolvedValue({ requires_station: false });
    await (service as any).transition(42, 'confirmed');
    expect(prisma.products.findFirst).toHaveBeenCalledWith({ where: { id: 10 }, select: { requires_station: true } });
    expect(prisma.service_allocations.findFirst).not.toHaveBeenCalled();
    await (service as any).transition(42, 'cancelled');
    expect(coordinator.releaseBooking).not.toHaveBeenCalled();
  });

  it('reprogramar o cambiar el responsable de una reserva sin servicio se rechaza con un mensaje claro', async () => {
    const { service, bookings } = build();
    bookings.push({ id: 43, store_id: 1, status: 'confirmed', product_id: null, provider_id: null });
    jest.spyOn(service, 'findOne').mockImplementation(async (id: number) => ({ ...bookings.find((b) => b.id === id) }) as any);
    const message = 'Esta reserva es solo de la estación (sin servicio): para cambiar la fecha, la hora o el responsable, cancélala y crea otra.';
    await expect(service.reschedule(43, { date: day, start_time: '14:00', end_time: '15:00' } as any)).rejects.toThrow(message);
    await expect(service.assignProvider(43, 7)).rejects.toThrow(message);
    await expect(service.resolvePanelRescheduleTimes(43, { date: day } as any)).rejects.toThrow(message);
  });
});
