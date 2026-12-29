import { BookingRemindersJob } from './booking-reminders.job';

/**
 * QUI-1090 (r2-P2-2): a booking by date without an arrival time is stored at
 * 00:00. It gets no sub-day reminder (1h would fire at 23:00 the night before)
 * and the reminders it does get say «sin hora», never «00:00».
 */
describe('BookingRemindersJob · reservas sin hora (QUI-1090)', () => {
  // Midnight of Dec 2 in the store (America/Bogota by default, UTC-5).
  const NOW = new Date('2026-12-02T05:00:00.000Z');

  const DATE_ONLY_PRODUCT = {
    name: 'Tour 2 días',
    service_pricing_type: 'per_session',
    service_duration_minutes: 2880,
    service_duration_unit: 'day',
    plan_duration_days: null,
    booking_mode: 'free_booking',
    requires_station: false,
    service_arrival_time: null,
  };
  const HOURLY_PRODUCT = {
    ...DATE_ONLY_PRODUCT,
    name: 'Masaje',
    service_duration_minutes: 60,
    service_duration_unit: 'minute',
  };

  function build(booking: Record<string, unknown>) {
    const prisma = {
      stores: {
        findMany: jest.fn().mockResolvedValue([{ id: 7, store_settings: null }]),
      },
      bookings: {
        findMany: jest.fn().mockResolvedValue([booking]),
        groupBy: jest.fn().mockResolvedValue([{ store_id: 7 }]),
      },
      booking_reminder_logs: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({}),
      },
    };
    const emitter = { emit: jest.fn() };
    const job = new BookingRemindersJob(prisma as any, emitter as any);
    return { job, prisma, emitter };
  }

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
  });
  afterEach(() => jest.useRealTimers());

  it('no envía el recordatorio de 1 h a una reserva sin hora (guardada a las 00:00)', async () => {
    // 23:00 the night before: the 00:00 booking is inside the 1h window.
    jest.setSystemTime(new Date('2026-12-02T04:00:00.000Z'));
    const { job, emitter } = build({
      id: 1,
      booking_number: 'B-1',
      date: new Date('2026-12-02T00:00:00.000Z'),
      start_time: '00:00',
      end_time: '01:00',
      customer: null,
      product: DATE_ONLY_PRODUCT,
    });
    await job.handleBookingReminders();
    expect(emitter.emit).not.toHaveBeenCalled();
  });

  it('sin reservas cerca no lee los ajustes de ninguna tienda (QUI-1439)', async () => {
    const { job, prisma } = build({});
    prisma.bookings.groupBy.mockResolvedValue([]);
    await job.handleBookingReminders();
    expect(prisma.stores.findMany).not.toHaveBeenCalled();
  });

  it('el primer filtro cubre los días que busca cada regla (QUI-1439)', async () => {
    const { job, prisma } = build({ id: 5, start_time: '10:00', product: HOURLY_PRODUCT });
    prisma.bookings.findMany.mockResolvedValue([]);
    await job.handleBookingReminders();
    const { date } = prisma.bookings.groupBy.mock.calls[0][0].where;
    expect(prisma.bookings.findMany).toHaveBeenCalled();
    for (const [args] of prisma.bookings.findMany.mock.calls) {
      expect(args.where.date.gte.getTime()).toBeGreaterThanOrEqual(date.gte.getTime());
      expect(args.where.date.lte.getTime()).toBeLessThanOrEqual(date.lte.getTime());
    }
  });

  it('el de 24 h sí sale y dice «sin hora» en vez de 00:00', async () => {
    const { job, emitter } = build({
      id: 2,
      booking_number: 'B-2',
      date: new Date('2026-12-03T00:00:00.000Z'),
      start_time: '00:00',
      end_time: '01:00',
      customer: null,
      product: DATE_ONLY_PRODUCT,
    });
    await job.handleBookingReminders();
    expect(emitter.emit).toHaveBeenCalledTimes(1);
    expect(emitter.emit).toHaveBeenCalledWith(
      'booking.reminder',
      expect.objectContaining({ time_before: '24h', start_time: 'sin hora', without_time: true }),
    );
  });

  it('r3-P3-2: una reserva de fecha creada con hora explícita conserva su recordatorio de 1 h', async () => {
    const { job, emitter } = build({
      id: 4,
      booking_number: 'B-4',
      date: new Date('2026-12-02T00:00:00.000Z'),
      start_time: '01:00',
      end_time: '02:00',
      customer: null,
      product: DATE_ONLY_PRODUCT,
    });
    await job.handleBookingReminders();
    expect(emitter.emit).toHaveBeenCalledWith(
      'booking.reminder',
      expect.objectContaining({ time_before: '1h', start_time: '01:00', without_time: false }),
    );
  });

  it('un servicio por horas conserva su recordatorio de 1 h con la hora', async () => {
    const { job, emitter } = build({
      id: 3,
      booking_number: 'B-3',
      date: new Date('2026-12-02T00:00:00.000Z'),
      start_time: '01:00',
      end_time: '02:00',
      customer: null,
      product: HOURLY_PRODUCT,
    });
    await job.handleBookingReminders();
    expect(emitter.emit).toHaveBeenCalledWith(
      'booking.reminder',
      expect.objectContaining({ time_before: '1h', start_time: '01:00', without_time: false }),
    );
  });
});

/**
 * QUI-1500: la cita guarda día y hora de la tienda, sin zona. Los instantes van
 * en UTC para que la prueba no dependa de la zona de la máquina.
 */
describe('BookingRemindersJob · hora de la tienda (QUI-1500)', () => {
  const settings = (time_before: string, general = {}) => ({
    settings: {
      general,
      reservations: { reminders: [{ time_before, channels: ['email', 'push'], enabled: true }] },
    },
  });

  /** Base en memoria: aplica el filtro de fechas y el registro de enviados. */
  function build(
    store: { timezone?: string | null; store_settings: unknown },
    booking: { date: string; start_time: string; end_time: string },
    logs: Array<{ booking_id: number; reminder_key: string; channel: string }> = [],
  ) {
    const row = {
      id: 1,
      store_id: 7,
      booking_number: 'B-1',
      customer: null,
      product: null,
      ...booking,
      date: new Date(`${booking.date}T00:00:00.000Z`),
    };
    const matches = ({ where }: any) =>
      row.date >= where.date.gte && row.date <= where.date.lte ? [row] : [];
    const prisma = {
      stores: { findMany: jest.fn().mockResolvedValue([{ id: 7, ...store }]) },
      bookings: {
        findMany: jest.fn(async (args: any) => matches(args)),
        groupBy: jest.fn(async (args: any) => matches(args).map((b) => ({ store_id: b.store_id }))),
      },
      booking_reminder_logs: {
        findFirst: jest.fn(
          async ({ where }: any) =>
            logs.find((l) => l.booking_id === where.booking_id && l.reminder_key === where.reminder_key) ?? null,
        ),
        create: jest.fn(async ({ data }: any) => logs.push(data)),
      },
    };
    const sent: string[] = [];
    const emitter = { emit: jest.fn(() => sent.push(new Date().toISOString())) };
    return { job: new BookingRemindersJob(prisma as any, emitter as any), sent };
  }

  /** Corre la tarea cada 5 minutos entre dos instantes, como el servidor. */
  async function runBetween(job: BookingRemindersJob, from: string, to: string) {
    for (let t = Date.parse(from); t <= Date.parse(to); t += 5 * 60_000) {
      jest.setSystemTime(t);
      await job.handleBookingReminders();
    }
  }

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('cita a las 3 p. m. con aviso de 2 horas: sale una sola vez, a la 1 p. m.', async () => {
    const { job, sent } = build(
      { timezone: 'America/Bogota', store_settings: settings('2h') },
      { date: '2026-12-02', start_time: '15:00', end_time: '16:00' },
    );
    await runBetween(job, '2026-12-02T05:00:00Z', '2026-12-03T05:00:00Z');
    expect(sent).toEqual(['2026-12-02T18:00:00.000Z']);
  });

  it('cita a las 8 p. m. con aviso de 1 hora: sale a las 7 p. m., cuando en UTC ya es mañana', async () => {
    const { job, sent } = build(
      { timezone: 'America/Bogota', store_settings: settings('1h') },
      { date: '2026-12-02', start_time: '20:00', end_time: '21:00' },
    );
    await runBetween(job, '2026-12-02T05:00:00Z', '2026-12-03T05:00:00Z');
    expect(sent).toEqual(['2026-12-03T00:00:00.000Z']);
  });

  it.each([
    ['America/Mexico_City', '2026-12-02T19:00:00.000Z'],
    ['Europe/Madrid', '2026-12-02T12:00:00.000Z'],
    ['Pacific/Kiritimati', '2026-12-01T23:00:00.000Z'],
    ['Pacific/Pago_Pago', '2026-12-03T00:00:00.000Z'],
  ])('en %s también sale a la 1 p. m. de la tienda', async (timezone, expected) => {
    const { job, sent } = build(
      { timezone, store_settings: settings('2h') },
      { date: '2026-12-02', start_time: '15:00', end_time: '16:00' },
    );
    await runBetween(job, '2026-12-01T12:00:00Z', '2026-12-03T12:00:00Z');
    expect(sent).toEqual([expected]);
  });

  it('sin zona en la tienda usa la de sus ajustes, y una zona inválida usa Colombia', async () => {
    const booking = { date: '2026-12-02', start_time: '15:00', end_time: '16:00' };
    const fromSettings = build(
      { timezone: null, store_settings: settings('2h', { timezone: 'America/Mexico_City' }) },
      booking,
    );
    await runBetween(fromSettings.job, '2026-12-02T05:00:00Z', '2026-12-03T05:00:00Z');
    expect(fromSettings.sent).toEqual(['2026-12-02T19:00:00.000Z']);

    const invalid = build({ timezone: 'No/Existe', store_settings: settings('2h') }, booking);
    await runBetween(invalid.job, '2026-12-02T05:00:00Z', '2026-12-03T05:00:00Z');
    expect(invalid.sent).toEqual(['2026-12-02T18:00:00.000Z']);
  });

  it('al publicar: si la versión anterior ya lo envió 5 horas antes, no se repite', async () => {
    const { job, sent } = build(
      { timezone: 'America/Bogota', store_settings: settings('2h') },
      { date: '2026-12-02', start_time: '15:00', end_time: '16:00' },
      [{ booking_id: 1, reminder_key: '2h', channel: 'email' }],
    );
    await runBetween(job, '2026-12-02T14:00:00Z', '2026-12-03T05:00:00Z');
    expect(sent).toEqual([]);
  });
});
