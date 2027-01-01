import { ReservationsService } from './reservations.service';

jest.mock('../notifications/notifications.service', () => ({ NotificationsService: class {} }));

const DAY = 1440;

/** QUI-1413: a booking of a station keeps the length it was made and paid with when it is moved. */
describe('Reprogramar una reserva de estación conserva su duración (QUI-1413)', () => {
  const saved = (over: Record<string, unknown> = {}) => ({
    date: new Date('2030-01-10T00:00:00.000Z'),
    end_date: null,
    start_time: '15:00',
    end_time: '18:00',
    is_open_ended: false,
    ...over,
  });
  const days = (end: string) => saved({ end_date: new Date(`${end}T00:00:00.000Z`), end_time: '15:00' });

  function build(booking: Record<string, unknown>, serviceMinutes: number, terms: unknown = { product_id: 10, duration_minutes: 60, rules: {} }) {
    const product = {
      requires_station: true,
      booking_mode: 'free_booking',
      rental_pricing_mode: 'station_rate',
      service_duration_minutes: serviceMinutes,
    };
    const tx = {
      bookings: { update: jest.fn(async ({ data }: any) => ({ id: 7, store_id: 3, ...data })) },
      service_allocations: { findFirst: jest.fn().mockResolvedValue({ station_id: 4, provider_id: null }) },
      booking_reschedule_requests: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      booking_reminder_logs: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
    const prisma = {
      products: { findFirst: jest.fn().mockResolvedValue(product) },
      service_allocations: { findFirst: jest.fn().mockResolvedValue({ station_id: 4, station_terms: terms, booking }) },
      booking_reschedule_requests: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }: any) => ({ id: 9, ...data })),
        findUnique: jest.fn(),
      },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const service = new ReservationsService(
      prisma as any, {} as any, {} as any, {} as any, { emit: jest.fn() } as any, {} as any, {} as any, {} as any, {} as any,
    ) as any;
    const slots = { isSlotAvailable: jest.fn().mockResolvedValue(true), validateNoOverlapForCustomer: jest.fn() };
    const coordinator = { releaseBooking: jest.fn(), allocateBooking: jest.fn().mockResolvedValue({ id: 1 }) };
    service.availabilityService = slots;
    service.allocationCoordinator = coordinator;
    jest.spyOn(service, 'assertNotBeforeStoreToday').mockResolvedValue(undefined);
    jest.spyOn(service, 'announceBookingTable').mockReturnValue(undefined);
    jest.spyOn(service, 'mapBooking').mockImplementation((row: unknown) => row);
    const row = { id: 7, store_id: 3, product_id: 10, product_variant_id: null, provider_id: null, customer_id: 5, status: 'confirmed' };
    jest.spyOn(service, 'findOne').mockResolvedValue(row);
    return { service, prisma, tx, slots, coordinator, row };
  }
  afterEach(() => jest.restoreAllMocks());

  const cases: Array<[string, Record<string, unknown>, number, string, string | null]> = [
    ['2 días → la estación pasa a 1 día', days('2030-01-12'), DAY, '15:00', '2030-02-03'],
    ['1 día → la estación pasa a 2 días', days('2030-01-11'), 2 * DAY, '15:00', '2030-02-02'],
    ['2 días → la estación pasa a 1 hora', days('2030-01-12'), 60, '15:00', '2030-02-03'],
    ['3 horas → la estación pasa a 1 día', saved(), DAY, '18:00', null],
    ['2 días sin cambios', days('2030-01-12'), 2 * DAY, '15:00', '2030-02-03'],
  ];

  it.each(cases)('directa: %s', async (_name, booking, today, endTime, endDate) => {
    const { service, tx, slots, coordinator, row } = build(booking, today);
    await service.rescheduleDirectPath(7, row, { date: '2030-02-01', start_time: '15:00', end_time: endTime });
    expect(tx.bookings.update.mock.calls[0][0].data).toMatchObject({ end_time: endTime, end_date: endDate ? new Date(endDate) : null });
    expect(coordinator.allocateBooking.mock.calls[0][1]).toMatchObject({ endTime, endDate });
    expect(slots.isSlotAvailable.mock.calls[0].slice(-1)).toEqual([endDate]);
  });

  it.each(cases)('solicitud y aprobación: %s', async (_name, booking, today, endTime, endDate) => {
    const { service, prisma, tx, slots, row } = build(booking, today);
    await service.requestReschedule(row, { date: '2030-02-01', start_time: '15:00', end_time: endTime }, {});
    expect(prisma.booking_reschedule_requests.create.mock.calls[0][0].data).toMatchObject({ requested_end_time: endTime });
    expect(slots.isSlotAvailable.mock.calls[0].slice(-1)).toEqual([endDate]);

    prisma.booking_reschedule_requests.findUnique.mockResolvedValue({
      id: 9, booking_id: 7, status: 'pending',
      requested_date: new Date('2030-02-01T00:00:00.000Z'), requested_start_time: '15:00', requested_end_time: endTime,
    });
    await service.approveRescheduleRequest(9, { decidedByUserId: 1 });
    expect(tx.bookings.update.mock.calls[0][0].data).toMatchObject({ end_time: endTime, end_date: endDate ? new Date(endDate) : null });
  });

  it('una reserva sin condiciones guardadas sigue la duración de su servicio, como antes', async () => {
    const { service, tx, row } = build(days('2030-01-12'), DAY, null);
    await service.rescheduleDirectPath(7, row, { date: '2030-02-01', start_time: '15:00', end_time: '15:00' });
    expect(tx.bookings.update.mock.calls[0][0].data.end_date).toEqual(new Date('2030-02-02'));
  });
});
