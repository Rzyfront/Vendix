import { BookingProximityJob } from './booking-proximity.job';

describe('BookingProximityJob', () => {
  // En un minuto exacto: la ventana es de ±30 s y la cita guarda solo hh:mm.
  beforeEach(() => jest.useFakeTimers({ now: new Date('2026-12-02T15:00:00.000Z') }));
  afterEach(() => jest.useRealTimers());

  function buildJob(opts: {
    stores?: any[];
    bookings?: any[];
    existingProximityRows?: any[];
  } = {}) {
    const stores = opts.stores ?? [];
    const bookings = opts.bookings ?? [];
    const existingProximityRows = opts.existingProximityRows ?? [];

    const prisma = {
      stores: {
        findMany: jest.fn().mockResolvedValue(stores),
      },
      bookings: {
        findMany: jest.fn().mockResolvedValue(bookings),
      },
      proximity_notification_log: {
        findFirst: jest.fn().mockResolvedValue(existingProximityRows[0] ?? null),
        create: jest.fn().mockResolvedValue({}),
      },
    } as any;

    const eventEmitter = {
      emit: jest.fn(),
    } as any;

    const job = new BookingProximityJob(prisma, eventEmitter);
    return { job, prisma, eventEmitter };
  }

  function makeStore(id: number, settings: any = {}) {
    return {
      id,
      is_active: true,
      timezone: 'UTC',
      store_settings: { settings },
    };
  }

  function makeBooking(
    id: number,
    start_time: string,
    overrides: Partial<any> = {},
  ) {
    return {
      id,
      booking_number: `BKG-${id}`,
      store_id: 1,
      customer_id: 100,
      product_id: 1,
      provider_id: 1,
      status: 'confirmed',
      date: new Date(),
      start_time,
      end_time: '11:00',
      customer: {
        first_name: 'Juan',
        last_name: 'Pérez',
        email: 'juan@test.com',
        phone: '+573001234567',
      },
      product: { name: 'Corte' },
      ...overrides,
    };
  }

  it('uses the default proximity windows [30,15,5] when store has no override', async () => {
    const { job, eventEmitter } = buildJob({
      stores: [makeStore(1, {})],
      bookings: [],
    });
    await job.handleBookingProximity();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('sin citas hoy no lee los ajustes de ninguna tienda (QUI-1439)', async () => {
    const { job, prisma } = buildJob({ stores: [makeStore(1, {})] });
    await job.handleBookingProximity();
    expect(prisma.stores.findMany).not.toHaveBeenCalled();
  });

  it('cada tienda solo avisa sus propias citas (QUI-1439)', async () => {
    const start = new Date(Date.now() + 5 * 60_000);
    const at = start.toISOString().slice(11, 16);
    const date = new Date(`${start.toISOString().slice(0, 10)}T00:00:00Z`);
    const settings = { appointments: { proximity_minutes: [5] } };
    const { job, eventEmitter, prisma } = buildJob({
      stores: [
        makeStore(1, settings),
        makeStore(2, settings),
      ],
      bookings: [
        makeBooking(1, at, { date }),
        makeBooking(2, at, { date, store_id: 2 }),
      ],
    });
    await job.handleBookingProximity();
    expect(prisma.stores.findMany.mock.calls[0][0].where).toEqual({ id: { in: [1, 2] } });
    expect(
      eventEmitter.emit.mock.calls.map(([, e]: any) => [e.store_id, e.booking_id]),
    ).toEqual([[1, 1], [2, 2]]);
  });

  it('skips cancelled bookings', async () => {
    const store = makeStore(1, { appointments: { proximity_minutes: [5] } });
    const now = new Date();
    const isoNow = now.toISOString().slice(0, 10);
    const booking = makeBooking(1, '08:00', {
      status: 'cancelled',
      date: new Date(`${isoNow}T00:00:00Z`),
    });
    const { job, eventEmitter } = buildJob({
      stores: [store],
      bookings: [booking],
    });
    await job.handleBookingProximity();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('emits appointment.upcoming once and writes a dedup row', async () => {
    // Pick a booking that falls inside the T-5 window.
    const now = new Date();
    const start = new Date(now.getTime() + 5 * 60_000);
    const hh = String(start.getUTCHours()).padStart(2, '0');
    const mm = String(start.getUTCMinutes()).padStart(2, '0');

    const store = makeStore(1, { appointments: { proximity_minutes: [5] } });
    const isoDay = now.toISOString().slice(0, 10);
    const booking = makeBooking(1, `${hh}:${mm}`, {
      date: new Date(`${isoDay}T00:00:00Z`),
    });
    const { job, eventEmitter, prisma } = buildJob({
      stores: [store],
      bookings: [booking],
      existingProximityRows: [], // not yet sent
    });

    await job.handleBookingProximity();

    expect(prisma.proximity_notification_log.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        booking_id: 1,
        proximity_minutes: 5,
        channel: 'in_app',
      }),
    });
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'appointment.upcoming',
      expect.objectContaining({
        booking_id: 1,
        proximity_minutes: 5,
      }),
    );
  });

  it('does NOT re-emit when the proximity row already exists', async () => {
    const now = new Date();
    const start = new Date(now.getTime() + 5 * 60_000);
    const hh = String(start.getUTCHours()).padStart(2, '0');
    const mm = String(start.getUTCMinutes()).padStart(2, '0');
    const isoDay = now.toISOString().slice(0, 10);

    const store = makeStore(1, { appointments: { proximity_minutes: [5] } });
    const booking = makeBooking(1, `${hh}:${mm}`, {
      date: new Date(`${isoDay}T00:00:00Z`),
    });
    const { job, eventEmitter, prisma } = buildJob({
      stores: [store],
      bookings: [booking],
      existingProximityRows: [{ id: 999 }], // already sent
    });

    await job.handleBookingProximity();

    expect(prisma.proximity_notification_log.create).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  describe('hora de la tienda (QUI-1500)', () => {
    /** Corre la tarea cada minuto con el filtro de fechas y el registro reales. */
    async function sentBetween(
      timezone: string,
      booking: { date: string; start_time: string; end_time: string },
      from: string,
      to: string,
    ) {
      const row = makeBooking(1, booking.start_time, {
        end_time: booking.end_time,
        date: new Date(`${booking.date}T00:00:00.000Z`),
      });
      const { job, prisma, eventEmitter } = buildJob({
        stores: [{ ...makeStore(1), timezone }],
      });
      const logs: any[] = [];
      prisma.bookings.findMany.mockImplementation(async ({ where }: any) =>
        row.date >= where.date.gte && row.date <= where.date.lte ? [row] : [],
      );
      prisma.proximity_notification_log.findFirst.mockImplementation(
        async ({ where }: any) =>
          logs.find((l) => l.proximity_minutes === where.proximity_minutes) ?? null,
      );
      prisma.proximity_notification_log.create.mockImplementation(
        async ({ data }: any) => logs.push(data),
      );
      const sent: Array<[number, string]> = [];
      eventEmitter.emit.mockImplementation((_: string, e: any) =>
        sent.push([e.proximity_minutes, new Date().toISOString().slice(0, 16)]),
      );
      for (let t = Date.parse(from); t <= Date.parse(to); t += 60_000) {
        jest.setSystemTime(t);
        await job.handleBookingProximity();
      }
      return sent;
    }

    it('cita a las 8 p. m. en Colombia: salen sus avisos, una vez cada uno', async () => {
      expect(
        await sentBetween(
          'America/Bogota',
          { date: '2026-12-02', start_time: '20:00', end_time: '21:00' },
          '2026-12-02T23:00:00Z',
          '2026-12-03T02:00:00Z',
        ),
      ).toEqual([
        [30, '2026-12-03T00:30'],
        [15, '2026-12-03T00:45'],
        [5, '2026-12-03T00:55'],
      ]);
    });

    it('cita a las 12:10 a. m.: los avisos salen desde la noche anterior', async () => {
      expect(
        await sentBetween(
          'America/Bogota',
          { date: '2026-12-03', start_time: '00:10', end_time: '01:00' },
          '2026-12-03T04:00:00Z',
          '2026-12-03T06:00:00Z',
        ),
      ).toEqual([
        [30, '2026-12-03T04:40'],
        [15, '2026-12-03T04:55'],
        [5, '2026-12-03T05:05'],
      ]);
    });

    it.each([
      ['America/Bogota', '05:00', '2026-12-02T09:30'],
      ['America/Mexico_City', '20:00', '2026-12-03T01:30'],
      ['Europe/Madrid', '00:30', '2026-12-01T23:00'],
      ['Pacific/Kiritimati', '08:00', '2026-12-01T17:30'],
      ['Pacific/Pago_Pago', '23:00', '2026-12-03T09:30'],
    ])('en %s una cita a las %s recibe el aviso de 30 minutos', async (tz, start_time, expected) => {
      const sent = await sentBetween(
        tz,
        { date: '2026-12-02', start_time, end_time: '23:59' },
        `${expected.slice(0, 13)}:00:00Z`,
        `${expected}:00Z`,
      );
      expect(sent).toEqual([[30, expected]]);
    });
  });
});
