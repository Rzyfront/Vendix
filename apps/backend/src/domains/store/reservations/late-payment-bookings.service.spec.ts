import {
  LATE_PAYMENT_BOOKING_UNAVAILABLE_EVENT,
  LATE_PAYMENT_ORDER_ALERTED_KEY,
  LATE_PAYMENT_ORDER_NOT_REOPENED_EVENT,
  LATE_PAYMENT_UNAVAILABLE_KEY,
  LatePaymentBookingsService,
  lateUnavailableBookingIds,
} from './late-payment-bookings.service';

/**
 * «El pago gana siempre» (#1512): Wompi approved payment 8 on order 300
 * (Ana Ruiz) after its plan booking 12 (event 40, 2 + 1 people) was released.
 */
function build(options: {
  orderState?: string;
  bookingStatus?: string;
  departureId?: number | null;
  requiresStation?: boolean;
  seats?: 'free' | 'full';
  slotFree?: boolean;
  previousStation?: number | null;
  /** Cancelled bookings of the order (default: only 12). */
  cancelledIds?: number[];
  /** Bookings the order history says an automatic path released (default: [12]). */
  released?: number[];
  providerId?: number | null;
  /** Other live bookings of the provider in the same slot, counted inside the transaction. */
  providerBooked?: number;
  timezone?: string;
  /** Live order lines (`cart-<id>` of each booking is 1000 + booking id; default: only 12's line). */
  activeLines?: number[];
} = {}) {
  let bookingStatus = options.bookingStatus ?? 'cancelled';
  const cancelledIds = options.cancelledIds ?? [12];
  const released = options.released ?? [12];
  let gatewayResponse: Record<string, unknown> = { status: 'APPROVED' };
  const bookingRow = () => ({
    id: 12,
    booking_number: 'RSV-12',
    product_id: 50,
    product_variant_id: null,
    provider_id: options.providerId ?? null,
    date: new Date('2026-12-20T00:00:00Z'),
    start_time: '08:00',
    end_time: '17:00',
    end_date: null,
    departure_id: options.departureId === undefined ? 40 : options.departureId,
    pax_adults: 2,
    pax_children: 1,
    product: { name: 'Tour Cocora', requires_station: !!options.requiresStation },
    customer_id: 70,
    customer: { first_name: 'Ana', last_name: 'Ruiz' },
  });
  /** Commits of the reactivation transaction, to prove an event is emitted after one. */
  let commits = 0;
  const tx = {
    bookings: {
      updateMany: jest.fn(async ({ where, data }: any) => {
        if (bookingStatus !== where.status) return { count: 0 };
        bookingStatus = data.status;
        return { count: 1 };
      }),
      count: jest.fn(async () => options.providerBooked ?? 0),
    },
    service_allocations: {
      findFirst: jest.fn(async () =>
        options.previousStation === null ? null : { station_id: options.previousStation ?? 5 },
      ),
    },
  };
  const prisma = {
    orders: {
      findFirst: jest.fn(async () => ({
        id: 300,
        order_number: 'ORD-300',
        state: options.orderState ?? 'processing',
        users: { first_name: 'Ana', last_name: 'Ruiz' },
        bookings: bookingStatus === 'cancelled'
          ? cancelledIds.map((id) => ({ id, cart_item_id: `cart-${1000 + id}`, product_id: 50, product_variant_id: null }))
          : [],
        order_items: (options.activeLines ?? [1012]).map((id) => ({ id, product_id: 50, product_variant_id: null })),
      })),
    },
    order_events: {
      // One `bookings_auto_released` row (job B2 or automatic order cancel).
      findMany: jest.fn(async () => (released.length ? [{ payload: { booking_ids: released, reason: 'abandoned_plan_booking' } }] : [])),
    },
    store_settings: {
      findFirst: jest.fn(async () => ({ settings: {}, stores: { timezone: options.timezone ?? 'America/Bogota' } })),
    },
    bookings: {
      findFirst: jest.fn(async ({ where }: any): Promise<ReturnType<typeof bookingRow>> => {
        // Summary read for an alert (any status).
        if (where.status === undefined) return { ...bookingRow(), id: where.id, booking_number: `RSV-${where.id}` };
        return (bookingStatus === where.status ? bookingRow() : null) as ReturnType<typeof bookingRow>;
      }),
    },
    payments: {
      findFirst: jest.fn(async () => ({ gateway_response: gatewayResponse })),
      update: jest.fn(async ({ data }: any) => {
        gatewayResponse = data.gateway_response;
        return {};
      }),
    },
    $transaction: jest.fn(async (cb: any) => {
      const before = bookingStatus;
      try {
        const result = await cb(tx);
        commits += 1;
        return result;
      } catch (error) {
        bookingStatus = before; // rollback
        throw error;
      }
    }),
  };
  const eventEmitter = { emit: jest.fn() };
  const availability = { isSlotAvailable: jest.fn(async () => options.slotFree ?? true) };
  const allocationCoordinator = { allocateBooking: jest.fn(async () => ({ id: 77 })) };
  const servicePlans = {
    reserveSeatsInTx: jest.fn(async () => {
      if (options.seats === 'full') throw new Error('SERVICE_PLAN_008');
    }),
  };
  const runner = { runInStoreContext: jest.fn((_store: number, cb: () => unknown) => cb()) };
  const service = new LatePaymentBookingsService(
    prisma as any,
    runner as any,
    eventEmitter as any,
    availability as any,
    allocationCoordinator as any,
    servicePlans as any,
  );
  const event = { store_id: 3, order_id: 300, payment_id: 8, order_reopened: true };
  return {
    service,
    event,
    prisma,
    tx,
    eventEmitter,
    availability,
    allocationCoordinator,
    servicePlans,
    status: () => bookingStatus,
    payment: () => gatewayResponse,
    commits: () => commits,
  };
}

const BOOKING_CONFIRMED_EVENT = 'booking.confirmed';

function emitted(ctx: ReturnType<typeof build>): string[] {
  return ctx.eventEmitter.emit.mock.calls.map((call: unknown[]) => call[0] as string);
}

describe('LatePaymentBookingsService («el pago gana siempre»)', () => {
  it('free event seats: the released booking comes back confirmed, taking its seats conditionally', async () => {
    const ctx = build({ seats: 'free' });

    await expect(ctx.service.recover(ctx.event)).resolves.toEqual({ 12: 'reactivated' });

    expect(ctx.status()).toBe('confirmed');
    expect(ctx.servicePlans.reserveSeatsInTx).toHaveBeenCalledWith(ctx.tx, {
      storeId: 3,
      productId: 50,
      departureId: 40,
      pax: 3,
    });
    expect(emitted(ctx)).toEqual([BOOKING_CONFIRMED_EVENT]);
    expect(ctx.prisma.payments.update).not.toHaveBeenCalled();
  });

  it('seats already taken: the booking stays cancelled, the admin is alerted and the payment remembers it for the customer', async () => {
    const ctx = build({ seats: 'full' });

    await expect(ctx.service.recover(ctx.event)).resolves.toEqual({ 12: 'unavailable' });

    expect(ctx.status()).toBe('cancelled');
    expect(ctx.eventEmitter.emit).toHaveBeenCalledWith(LATE_PAYMENT_BOOKING_UNAVAILABLE_EVENT, {
      store_id: 3,
      order_id: 300,
      order_number: 'ORD-300',
      payment_id: 8,
      booking_id: 12,
      booking_number: 'RSV-12',
      customer_name: 'Ana Ruiz',
      service_name: 'Tour Cocora',
      date: '2026-12-20',
      start_time: '08:00',
    });
    expect(ctx.payment()).toEqual({ status: 'APPROVED', [LATE_PAYMENT_UNAVAILABLE_KEY]: [12] });
  });

  it('repeated delivery with the seats still taken: one alert only', async () => {
    const ctx = build({ seats: 'full' });
    await ctx.service.recover(ctx.event);
    await ctx.service.recover(ctx.event);

    expect(ctx.eventEmitter.emit).toHaveBeenCalledTimes(1);
    expect(ctx.payment()[LATE_PAYMENT_UNAVAILABLE_KEY]).toEqual([12]);
  });

  it('a normal service whose provider slot was taken is reported as unavailable without touching the booking', async () => {
    const ctx = build({ departureId: null, slotFree: false });

    await expect(ctx.service.recover(ctx.event)).resolves.toEqual({ 12: 'unavailable' });

    expect(ctx.availability.isSlotAvailable).toHaveBeenCalledWith(50, '2026-12-20', '08:00', '17:00', undefined, 12, null);
    expect(ctx.tx.bookings.updateMany).not.toHaveBeenCalled();
    expect(ctx.eventEmitter.emit).toHaveBeenCalledWith(LATE_PAYMENT_BOOKING_UNAVAILABLE_EVENT, expect.objectContaining({ booking_id: 12 }));
  });

  it('a station booking takes its previous station back', async () => {
    const ctx = build({ departureId: null, requiresStation: true });

    await expect(ctx.service.recover(ctx.event)).resolves.toEqual({ 12: 'reactivated' });

    expect(ctx.allocationCoordinator.allocateBooking).toHaveBeenCalledWith(
      ctx.tx,
      expect.objectContaining({ storeId: 3, bookingId: 12, stationId: 5, date: '2026-12-20', excludeBookingId: 12 }),
    );
  });

  it('repeated delivery: with the booking already back nothing is claimed, alerted or written again', async () => {
    const ctx = build({ seats: 'free' });
    await ctx.service.recover(ctx.event);
    ctx.servicePlans.reserveSeatsInTx.mockClear();
    ctx.eventEmitter.emit.mockClear(); // the first delivery emitted booking.confirmed

    await expect(ctx.service.recover(ctx.event)).resolves.toEqual({});

    expect(ctx.servicePlans.reserveSeatsInTx).not.toHaveBeenCalled();
    expect(ctx.eventEmitter.emit).not.toHaveBeenCalled();
    expect(ctx.prisma.payments.update).not.toHaveBeenCalled();
  });

  it('an order that stayed cancelled only alerts the admin (no booking is claimed)', async () => {
    const ctx = build({ orderState: 'cancelled' });

    await ctx.service.recover({ ...ctx.event, order_reopened: false });

    expect(ctx.tx.bookings.updateMany).not.toHaveBeenCalled();
    expect(ctx.eventEmitter.emit).toHaveBeenCalledWith(LATE_PAYMENT_ORDER_NOT_REOPENED_EVENT, {
      store_id: 3,
      order_id: 300,
      order_number: 'ORD-300',
      payment_id: 8,
      customer_name: 'Ana Ruiz',
    });
    expect(ctx.payment()[LATE_PAYMENT_UNAVAILABLE_KEY]).toEqual([12]);
    expect(ctx.payment()[LATE_PAYMENT_ORDER_ALERTED_KEY]).toBe(true);

    // A replayed approval on the same still-cancelled order does not alert again.
    await ctx.service.recover({ ...ctx.event, order_reopened: false });
    expect(ctx.eventEmitter.emit).toHaveBeenCalledTimes(1);
  });

  it('the event handler never throws: the money already entered', async () => {
    const ctx = build();
    ctx.prisma.orders.findFirst.mockRejectedValueOnce(new Error('db down'));

    await expect(ctx.service.handle(ctx.event)).resolves.toBeUndefined();
  });

  it('the customer view only reads bookings marked on a settled payment', () => {
    expect([
      ...lateUnavailableBookingIds([
        { state: 'succeeded', gateway_response: { [LATE_PAYMENT_UNAVAILABLE_KEY]: [12, 13] } },
        { state: 'failed', gateway_response: { [LATE_PAYMENT_UNAVAILABLE_KEY]: [99] } },
        { state: 'succeeded', gateway_response: null },
      ]),
    ]).toEqual([12, 13]);
  });

  it('an appointment whose day already passed is not brought back: the admin is alerted', async () => {
    const ctx = build({ departureId: null });
    ctx.prisma.bookings.findFirst.mockImplementationOnce(async () => ({
      ...(await ctx.prisma.bookings.findFirst.getMockImplementation()!({ where: { status: 'cancelled' } })),
      date: new Date('2020-01-10T00:00:00Z'),
    }));

    await expect(ctx.service.recover(ctx.event)).resolves.toEqual({ 12: 'unavailable' });

    expect(ctx.availability.isSlotAvailable).not.toHaveBeenCalled();
    expect(ctx.tx.bookings.updateMany).not.toHaveBeenCalled();
    expect(ctx.eventEmitter.emit).toHaveBeenCalledWith(LATE_PAYMENT_BOOKING_UNAVAILABLE_EVENT, expect.objectContaining({ date: '2020-01-10' }));
  });
  describe('only bookings released by an automatic path come back (1512-r1 P1-1)', () => {
    it('a booking released by the 30-minute job comes back with the late payment', async () => {
      const ctx = build({ seats: 'free', released: [12] });

      await expect(ctx.service.recover(ctx.event)).resolves.toEqual({ 12: 'reactivated' });

      expect(ctx.prisma.order_events.findMany).toHaveBeenCalledWith({
        where: { order_id: 300, event_type: 'bookings_auto_released' },
        select: { payload: true },
      });
      expect(ctx.status()).toBe('confirmed');
    });

    it('a booking removed from the order with PUT /items stays cancelled when the payment is approved', async () => {
      // 12 released by the job; 13 removed by the cashier in the order editor (no history row).
      const ctx = build({ seats: 'free', cancelledIds: [12, 13], released: [12] });

      await expect(ctx.service.recover(ctx.event)).resolves.toEqual({ 12: 'reactivated' });

      expect(ctx.prisma.bookings.findFirst).toHaveBeenCalledTimes(1);
      expect(ctx.prisma.bookings.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 12 }) }));
      expect(ctx.tx.bookings.updateMany).toHaveBeenCalledTimes(1);
      expect(ctx.eventEmitter.emit).toHaveBeenCalledTimes(1);
      expect(ctx.eventEmitter.emit).toHaveBeenCalledWith(BOOKING_CONFIRMED_EVENT, expect.objectContaining({ booking_id: 12 }));
    });

    it('a booking the team cancelled while its line is still sold stays cancelled and the admin is alerted once (1512-r2 P1-1)', async () => {
      const ctx = build({ seats: 'free', released: [] });

      await expect(ctx.service.recover(ctx.event)).resolves.toEqual({ 12: 'unavailable' });

      expect(ctx.status()).toBe('cancelled');
      expect(ctx.tx.bookings.updateMany).not.toHaveBeenCalled();
      expect(ctx.servicePlans.reserveSeatsInTx).not.toHaveBeenCalled();
      expect(ctx.eventEmitter.emit).toHaveBeenCalledWith(LATE_PAYMENT_BOOKING_UNAVAILABLE_EVENT, {
        store_id: 3,
        order_id: 300,
        order_number: 'ORD-300',
        payment_id: 8,
        booking_id: 12,
        booking_number: 'RSV-12',
        customer_name: 'Ana Ruiz',
        service_name: 'Tour Cocora',
        date: '2026-12-20',
        start_time: '08:00',
        reason: 'cancelled_by_team',
      });
      // The customer view says «la tienda te contactará».
      expect(ctx.payment()[LATE_PAYMENT_UNAVAILABLE_KEY]).toEqual([12]);

      // A repeated webhook does not alert again.
      await ctx.service.recover(ctx.event);
      expect(ctx.eventEmitter.emit).toHaveBeenCalledTimes(1);
    });

    it('a booking cancelled on purpose whose line was removed from the order: nothing claimed, alerted or written', async () => {
      const ctx = build({ seats: 'free', released: [], activeLines: [] });

      await expect(ctx.service.recover(ctx.event)).resolves.toEqual({});

      expect(ctx.status()).toBe('cancelled');
      expect(ctx.prisma.bookings.findFirst).not.toHaveBeenCalled();
      expect(ctx.tx.bookings.updateMany).not.toHaveBeenCalled();
      expect(ctx.eventEmitter.emit).not.toHaveBeenCalled();
      expect(ctx.prisma.payments.update).not.toHaveBeenCalled();
    });

    it('an order with one released and one team-cancelled booking: the released one comes back, the other is alerted', async () => {
      const ctx = build({ seats: 'free', cancelledIds: [12, 13], released: [12], activeLines: [1012, 1013] });

      await expect(ctx.service.recover(ctx.event)).resolves.toEqual({ 12: 'reactivated', 13: 'unavailable' });

      expect(ctx.tx.bookings.updateMany).toHaveBeenCalledTimes(1);
      expect(emitted(ctx)).toEqual([BOOKING_CONFIRMED_EVENT, LATE_PAYMENT_BOOKING_UNAVAILABLE_EVENT]);
      expect(ctx.eventEmitter.emit).toHaveBeenLastCalledWith(
        LATE_PAYMENT_BOOKING_UNAVAILABLE_EVENT,
        expect.objectContaining({ booking_id: 13, booking_number: 'RSV-13', reason: 'cancelled_by_team' }),
      );
    });

    it('an order the admin cancelled (not reopened): the booking stays cancelled and the admin is alerted (caso b)', async () => {
      const ctx = build({ orderState: 'cancelled', released: [] });

      await ctx.service.recover({ ...ctx.event, order_reopened: false });

      expect(ctx.status()).toBe('cancelled');
      expect(ctx.tx.bookings.updateMany).not.toHaveBeenCalled();
      expect(emitted(ctx)).toEqual([LATE_PAYMENT_ORDER_NOT_REOPENED_EVENT]);
      expect(ctx.payment()[LATE_PAYMENT_ORDER_ALERTED_KEY]).toBe(true);
    });

    it('an order that stayed cancelled only marks the automatically released bookings for the customer', async () => {
      const ctx = build({ orderState: 'cancelled', cancelledIds: [12, 13], released: [12] });

      await ctx.service.recover({ ...ctx.event, order_reopened: false });

      expect(ctx.payment()[LATE_PAYMENT_UNAVAILABLE_KEY]).toEqual([12]);
      expect(ctx.eventEmitter.emit).toHaveBeenCalledWith(LATE_PAYMENT_ORDER_NOT_REOPENED_EVENT, expect.objectContaining({ order_id: 300 }));
    });
  });

  describe('provider slot recounted inside the serializable transaction (1512-r1 P2-1)', () => {
    it('a booking that took the provider slot after the availability check wins: unavailable and rolled back', async () => {
      const ctx = build({ departureId: null, providerId: 7, providerBooked: 1 });

      await expect(ctx.service.recover(ctx.event)).resolves.toEqual({ 12: 'unavailable' });

      expect(ctx.tx.bookings.count).toHaveBeenCalledWith({
        where: {
          id: { not: 12 },
          store_id: 3,
          provider_id: 7,
          date: new Date('2026-12-20T00:00:00Z'),
          start_time: '08:00',
          end_time: '17:00',
          status: { notIn: ['cancelled'] },
          // QUI-1151: a booking of a cancelled order does not hold the slot.
          AND: [{ OR: [{ order_id: null }, { order: { is: { state: { not: 'cancelled' } } } }] }],
        },
      });
      expect(ctx.status()).toBe('cancelled');
      expect(ctx.eventEmitter.emit).toHaveBeenCalledWith(LATE_PAYMENT_BOOKING_UNAVAILABLE_EVENT, expect.objectContaining({ booking_id: 12 }));
    });

    it('a free provider slot is claimed in a Serializable transaction', async () => {
      const ctx = build({ departureId: null, providerId: 7, providerBooked: 0 });

      await expect(ctx.service.recover(ctx.event)).resolves.toEqual({ 12: 'reactivated' });

      expect(ctx.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable' });
    });

    it('a serialization failure (P2034) is reported as unavailable, never thrown', async () => {
      const ctx = build({ departureId: null, providerId: 7 });
      ctx.prisma.$transaction.mockRejectedValueOnce(Object.assign(new Error('write conflict'), { code: 'P2034' }));

      await expect(ctx.service.recover(ctx.event)).resolves.toEqual({ 12: 'unavailable' });

      expect(ctx.status()).toBe('cancelled');
      expect(ctx.eventEmitter.emit).toHaveBeenCalledWith(LATE_PAYMENT_BOOKING_UNAVAILABLE_EVENT, expect.objectContaining({ booking_id: 12 }));
    });
  });

  describe('«day already passed» uses the store business day (1512-r1 P3-1)', () => {
    afterEach(() => jest.useRealTimers());

    function bookedOn(ctx: ReturnType<typeof build>, isoDate: string) {
      ctx.prisma.bookings.findFirst.mockImplementationOnce(async () => ({
        ...(await ctx.prisma.bookings.findFirst.getMockImplementation()!({ where: { status: 'cancelled' } })),
        date: new Date(`${isoDate}T00:00:00Z`),
      }));
    }

    it('at 8 p.m. in Bogotá (already tomorrow in UTC) a booking for today is still recovered', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-21T01:00:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
      const ctx = build({ seats: 'free' });
      bookedOn(ctx, '2026-12-20');

      await expect(ctx.service.recover(ctx.event)).resolves.toEqual({ 12: 'reactivated' });
    });

    it('the next store day, the booking of yesterday is not recovered', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-21T06:00:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
      const ctx = build({ seats: 'free' });
      bookedOn(ctx, '2026-12-20');

      await expect(ctx.service.recover(ctx.event)).resolves.toEqual({ 12: 'unavailable' });
      expect(ctx.tx.bookings.updateMany).not.toHaveBeenCalled();
    });
  });
  describe('a reactivated booking behaves like a normal confirmed booking (#1512 rule 2A)', () => {
    it('reactivation emits booking.confirmed once, after the commit, with the booking data', async () => {
      const ctx = build({ seats: 'free' });
      let committedAtEmit = -1;
      let statusAtEmit = '';
      ctx.eventEmitter.emit.mockImplementation(() => {
        committedAtEmit = ctx.commits();
        statusAtEmit = ctx.status();
      });

      await expect(ctx.service.recover(ctx.event)).resolves.toEqual({ 12: 'reactivated' });

      expect(ctx.eventEmitter.emit).toHaveBeenCalledTimes(1);
      expect(ctx.eventEmitter.emit).toHaveBeenCalledWith(BOOKING_CONFIRMED_EVENT, {
        store_id: 3,
        booking_id: 12,
        booking_number: 'RSV-12',
        product_id: 50,
        customer_id: 70,
        customer_name: 'Ana Ruiz',
        service_name: 'Tour Cocora',
        date: '2026-12-20',
        start_time: '08:00',
      });
      expect(committedAtEmit).toBe(1);
      expect(statusAtEmit).toBe('confirmed');
    });

    it('a booking that was not reactivated never emits booking.confirmed', async () => {
      const ctx = build({ seats: 'full' });

      await expect(ctx.service.recover(ctx.event)).resolves.toEqual({ 12: 'unavailable' });

      expect(emitted(ctx)).toEqual([LATE_PAYMENT_BOOKING_UNAVAILABLE_EVENT]);
    });

    it('a claim rolled back inside the transaction never emits booking.confirmed', async () => {
      const ctx = build({ departureId: null, providerId: 9, providerBooked: 1 });

      await expect(ctx.service.recover(ctx.event)).resolves.toEqual({ 12: 'unavailable' });

      expect(ctx.status()).toBe('cancelled');
      expect(emitted(ctx)).not.toContain(BOOKING_CONFIRMED_EVENT);
    });

    it('a repeated webhook does not emit booking.confirmed again', async () => {
      const ctx = build({ seats: 'free' });

      await ctx.service.recover(ctx.event);
      await ctx.service.recover(ctx.event);

      expect(emitted(ctx)).toEqual([BOOKING_CONFIRMED_EVENT]);
    });

    it('webhook and payment return at the same time: booking.confirmed only once', async () => {
      const ctx = build({ seats: 'free' });

      const outcomes = await Promise.all([ctx.service.recover(ctx.event), ctx.service.recover(ctx.event)]);

      expect(outcomes.map((o) => o[12])).toEqual(expect.arrayContaining(['reactivated', 'skipped']));
      expect(emitted(ctx)).toEqual([BOOKING_CONFIRMED_EVENT]);
    });

    it('a failing listener never stops the recovery (the money already entered)', async () => {
      const ctx = build({ seats: 'free' });
      ctx.eventEmitter.emit.mockImplementation(() => {
        throw new Error('listener down');
      });

      await expect(ctx.service.recover(ctx.event)).resolves.toEqual({ 12: 'reactivated' });
      expect(ctx.status()).toBe('confirmed');
    });
  });
});
