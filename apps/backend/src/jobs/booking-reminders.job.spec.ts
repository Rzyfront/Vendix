import { BookingRemindersJob } from './booking-reminders.job';

/**
 * QUI-1090 (r2-P2-2): a booking by date without an arrival time is stored at
 * 00:00. It gets no sub-day reminder (1h would fire at 23:00 the night before)
 * and the reminders it does get say «sin hora», never «00:00».
 */
describe('BookingRemindersJob · reservas sin hora (QUI-1090)', () => {
  // The job parses date + start_time in local time: anchor «now» at local midnight.
  const NOW = new Date(2026, 11, 2, 0, 0, 0);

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
    jest.setSystemTime(new Date(2026, 11, 1, 23, 0, 0));
    const { job, emitter } = build({
      id: 1,
      booking_number: 'B-1',
      date: new Date('2026-12-02T00:00:00.000Z'),
      start_time: '00:00',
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
