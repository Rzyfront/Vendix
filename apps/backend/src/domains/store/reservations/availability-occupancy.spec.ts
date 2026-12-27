import { ValidationPipe } from '@nestjs/common';
import { AvailabilityService } from './availability.service';
import { AvailabilityQueryDto } from './dto/availability-query.dto';
import { BusinessHoursService } from './business-hours/business-hours.service';
import { ProvidersService } from './providers/providers.service';
import { matchesWhere } from '../../../testing/prisma-where-matcher';

/**
 * QUI-1151 / QUI-1157 / QUI-1100 — what occupies a professional or a station.
 *
 * `bookings.findMany` and `service_allocations.findMany` are answered by an
 * in-memory evaluator of the REAL `where` each query builds, with SQL's NULL
 * rule (a NULL column never matches a comparison), so a query that forgets the
 * occupancy clause or keeps the old product scope returns the row and fails.
 */

// 2026-08-17 is a Monday.
const MON = '2026-08-17';
const monDate = new Date(`${MON}T00:00:00.000Z`);
const ANA = { id: 5, display_name: 'Ana', avatar_url: null };

type BookingRow = {
  id: number;
  provider_id: number;
  product_id: number;
  status: string;
  start_time: string;
  end_time: string;
  order_id?: number | null;
  order_state?: string;
  date?: Date;
  end_date?: Date | null;
};

function bookingRow(b: BookingRow) {
  return {
    date: monDate,
    end_date: null,
    order_id: null,
    ...b,
    order: b.order_id ? { state: b.order_state ?? 'created' } : null,
  };
}

function buildService(opts: {
  product?: Record<string, unknown>;
  bookings?: BookingRow[];
  allocations?: any[];
  stations?: any[];
}) {
  const hours = new Map([[1, [{ start_time: '00:00', end_time: '23:59' }]]]);
  const businessHoursService = {
    loadStoreHours: jest.fn().mockResolvedValue(hours),
    loadStoreWindows: jest.fn().mockResolvedValue(hours),
  } as any;
  const product = {
    id: 10,
    store_id: 1,
    booking_mode: 'provider_required',
    requires_station: false,
    service_duration_minutes: 60,
    buffer_minutes: 0,
    ...opts.product,
  };
  const bookingRows = (opts.bookings ?? []).map(bookingRow);
  const prisma: any = {
    products: { findFirst: jest.fn().mockResolvedValue(product) },
    product_variants: { findFirst: jest.fn().mockResolvedValue(null) },
    service_providers: {
      findMany: jest.fn().mockResolvedValue([ANA]),
      findFirst: jest.fn().mockResolvedValue({ id: ANA.id, store_id: 1, uses_store_hours: false }),
    },
    provider_schedules: {
      findMany: jest.fn().mockResolvedValue([
        { provider_id: 5, day_of_week: 1, start_time: '08:00', end_time: '12:00', is_active: true },
      ]),
    },
    provider_exceptions: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    provider_services: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
    bookings: {
      findMany: jest.fn(async ({ where }: any) => bookingRows.filter((row) => matchesWhere(row, where))),
      count: jest.fn().mockResolvedValue(0),
    },
    store_settings: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    service_station_services: {
      findMany: jest.fn().mockResolvedValue((opts.stations ?? []).map((s) => ({ station_id: s.id }))),
    },
    service_stations: { findMany: jest.fn().mockResolvedValue(opts.stations ?? []) },
    service_station_providers: {
      findMany: jest.fn().mockResolvedValue((opts.stations ?? []).map((s) => ({ station_id: s.id, provider_id: 5 }))),
    },
    // The station works the same Monday window as the provider (no block = no slot).
    service_station_schedules: {
      findMany: jest.fn().mockResolvedValue(
        (opts.stations ?? []).map((s) => ({ station_id: s.id, weekday: 1, start_time: '08:00', end_time: '12:00', is_active: true })),
      ),
    },
    service_station_exceptions: { findMany: jest.fn().mockResolvedValue([]) },
    service_allocations: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn(async ({ where }: any) => (opts.allocations ?? []).filter((row) => matchesWhere(row, where))),
    },
  };
  const hoursService = Object.assign(businessHoursService, {
    prisma,
    loadProviderBlocks: BusinessHoursService.prototype.loadProviderBlocks,
  }) as unknown as BusinessHoursService;
  return {
    service: new AvailabilityService(prisma, hoursService, new ProvidersService(prisma, hoursService)),
    prisma,
  };
}

const slotAt = (slots: any[], start: string) => slots.find((slot) => slot.start_time === start);

describe('AvailabilityService — qué ocupa la agenda (QUI-1151, QUI-1157, QUI-1100)', () => {
  describe('QUI-1157 — un profesional ocupado no aparece libre a esa hora', () => {
    it('una cita de OTRO servicio a las 08:00 lo ocupa a esa hora; sigue libre a las 09:00', async () => {
      const { service } = buildService({
        bookings: [{ id: 1, provider_id: 5, product_id: 99, status: 'confirmed', start_time: '08:00', end_time: '09:00' }],
      });

      const slots = await service.getAvailableSlots(10, MON, MON);

      expect(slotAt(slots, '08:00')).toMatchObject({ is_booked: true, total_available: 0, available_providers: [] });
      expect(slotAt(slots, '09:00')).toMatchObject({ is_booked: false, total_available: 1, available_providers: [ANA] });
    });

    it('la lista de profesionales libres para una hora excluye al ocupado en otro servicio', async () => {
      const { service } = buildService({
        bookings: [{ id: 1, provider_id: 5, product_id: 99, status: 'confirmed', start_time: '08:30', end_time: '09:30' }],
      });

      await expect(service.getAvailableProvidersForSlot(10, MON, '08:00', '09:00')).resolves.toEqual([]);
      await expect(service.getAvailableProvidersForSlot(10, MON, '10:00', '11:00')).resolves.toEqual([ANA]);
    });

    it('la cita que solo toca el final del servicio también lo ocupa (toda la duración)', async () => {
      const { service } = buildService({
        product: { service_duration_minutes: 120 },
        bookings: [{ id: 1, provider_id: 5, product_id: 99, status: 'pending', start_time: '09:30', end_time: '10:00' }],
      });

      await expect(service.getAvailableProvidersForSlot(10, MON, '08:00', '10:00')).resolves.toEqual([]);
      const slots = await service.getAvailableSlots(10, MON, MON);
      expect(slotAt(slots, '08:00')).toMatchObject({ is_booked: true, total_available: 0 });
      expect(slotAt(slots, '10:00')).toMatchObject({ is_booked: false, total_available: 1 });
    });
  });

  describe('QUI-1151 — una reserva cancelada o de una orden cancelada no ocupa', () => {
    const cancelledOrder: BookingRow = {
      id: 1, provider_id: 5, product_id: 10, status: 'confirmed', start_time: '08:00', end_time: '09:00',
      order_id: 70, order_state: 'cancelled',
    };

    it('la reserva activa de una orden cancelada deja libre al profesional en la rejilla', async () => {
      const { service } = buildService({ bookings: [cancelledOrder] });

      const slots = await service.getAvailableSlots(10, MON, MON);

      expect(slotAt(slots, '08:00')).toMatchObject({ is_booked: false, available_providers: [ANA] });
    });

    it('agendar o reagendar a esa hora pasa la validación (isSlotAvailable)', async () => {
      const { service } = buildService({ bookings: [cancelledOrder] });

      await expect(service.isSlotAvailable(10, MON, '08:00', '09:00', 5)).resolves.toBe(true);
      await expect(service.isSlotAvailable(10, MON, '08:00', '09:00')).resolves.toBe(true);
      await expect(service.getAvailableProvidersForSlot(10, MON, '08:00', '09:00')).resolves.toEqual([ANA]);
    });

    it('una reserva cancelada tampoco ocupa', async () => {
      const { service } = buildService({
        bookings: [{ ...cancelledOrder, status: 'cancelled', order_id: null }],
      });

      await expect(service.isSlotAvailable(10, MON, '08:00', '09:00', 5)).resolves.toBe(true);
    });

    it('una reserva sin orden y una de orden viva siguen ocupando', async () => {
      const { service } = buildService({
        bookings: [
          { ...cancelledOrder, order_id: null },
          { ...cancelledOrder, id: 2, start_time: '10:00', end_time: '11:00', order_state: 'pending_payment' },
        ],
      });

      await expect(service.isSlotAvailable(10, MON, '08:00', '09:00', 5)).resolves.toBe(false);
      await expect(service.isSlotAvailable(10, MON, '10:00', '11:00', 5)).resolves.toBe(false);
      const slots = await service.getAvailableSlots(10, MON, MON);
      expect(slotAt(slots, '08:00')).toMatchObject({ is_booked: true });
      expect(slotAt(slots, '10:00')).toMatchObject({ is_booked: true });
    });

    it('las fechas del profesional no listan la reserva de una orden cancelada', async () => {
      const { service } = buildService({ bookings: [cancelledOrder] });

      const dates = await service.getProviderDatesWithBookings(5, MON, MON);

      expect(dates[0]).toMatchObject({ date: MON, booking_count: 0, bookings: [] });
    });

    it('con estación: la asignación de una reserva de orden cancelada no ocupa la estación', async () => {
      const allocation = (booking: any) => ({
        store_id: 1,
        station_id: 3,
        provider_id: 5,
        state: 'confirmed',
        expires_at: null,
        start_at: new Date(`${MON}T13:00:00.000Z`),
        end_at: new Date(`${MON}T14:00:00.000Z`),
        booking_id: booking ? 1 : null,
        booking,
      });
      const station = { product: { requires_station: true }, stations: [{ id: 3, name: 'Sala 3', capacity: 1 }] };

      const freed = buildService({
        ...station,
        allocations: [allocation({ status: 'confirmed', order_id: 70, order: { state: 'cancelled' } })],
      });
      const busy = buildService({
        ...station,
        allocations: [allocation({ status: 'confirmed', order_id: 71, order: { state: 'created' } })],
      });
      const walkIn = buildService({ ...station, allocations: [allocation(null)] });

      const freedSlots = await freed.service.getAvailableSlots(10, MON, MON);
      const busySlots = await busy.service.getAvailableSlots(10, MON, MON);
      const walkInSlots = await walkIn.service.getAvailableSlots(10, MON, MON);

      // Bogotá (UTC-5): 13:00Z is 08:00 local.
      expect(slotAt(freedSlots, '08:00')).toMatchObject({ is_booked: false });
      expect(slotAt(busySlots, '08:00')).toMatchObject({ is_booked: true });
      expect(slotAt(walkInSlots, '08:00')).toMatchObject({ is_booked: true });
    });
  });

  describe('QUI-1100 — reprogramar ofrece solo horarios libres y conserva el actual', () => {
    const own: BookingRow = { id: 77, provider_id: 5, product_id: 10, status: 'confirmed', start_time: '08:00', end_time: '09:00' };
    const other: BookingRow = { id: 78, provider_id: 5, product_id: 10, status: 'confirmed', start_time: '10:00', end_time: '11:00' };

    it('include_booked=false + exclude_booking_id: el horario propio sigue libre y el de otra cita no aparece', async () => {
      const { service } = buildService({ bookings: [own, other] });

      const slots = await service.getAvailableSlots(10, MON, MON, {
        provider_id: 5,
        include_booked: false,
        exclude_booking_id: 77,
      });

      // QUI-1123 r3: an entry every 30 min; 09:30, 10:00 and 10:30 cross the other booking.
      expect(slots.map((slot) => slot.start_time)).toEqual(['08:00', '08:30', '09:00', '11:00']);
      expect(slots.every((slot) => slot.is_booked === false)).toBe(true);
    });

    it('sin exclude_booking_id (reserva nueva) la cita propia sigue ocupando y la franja completa no cambia', async () => {
      const { service } = buildService({ bookings: [own, other] });

      const slots = await service.getAvailableSlots(10, MON, MON, { provider_id: 5 });

      // QUI-1123 r3: an entry every 30 min; every entry that crosses a booking stays booked.
      expect(slots.map((slot) => [slot.start_time, slot.is_booked])).toEqual([
        ['08:00', true],
        ['08:30', true],
        ['09:00', false],
        ['09:30', true],
        ['10:00', true],
        ['10:30', true],
        ['11:00', false],
      ]);
    });

    it('con estación: la asignación de la propia reserva no ocupa; la de una sesión (walk-in) sigue ocupando', async () => {
      const allocation = (bookingId: number | null) => ({
        store_id: 1,
        station_id: 3,
        provider_id: 5,
        state: 'confirmed',
        expires_at: null,
        start_at: new Date(`${MON}T13:00:00.000Z`),
        end_at: new Date(`${MON}T14:00:00.000Z`),
        booking_id: bookingId,
        booking: bookingId ? { status: 'confirmed', order_id: null, order: null } : null,
      });
      const station = { product: { requires_station: true }, stations: [{ id: 3, name: 'Sala 3', capacity: 1 }] };

      const own = buildService({ ...station, allocations: [allocation(77)] });
      const walkIn = buildService({ ...station, allocations: [allocation(null)] });
      const options = { provider_id: 5, include_booked: false, exclude_booking_id: 77 };

      // Bogotá (UTC-5): 13:00Z is 08:00 local.
      const ownSlots = await own.service.getAvailableSlots(10, MON, MON, options);
      const walkInSlots = await walkIn.service.getAvailableSlots(10, MON, MON, options);

      expect(slotAt(ownSlots, '08:00')).toMatchObject({ is_booked: false });
      expect(slotAt(walkInSlots, '08:00')).toBeUndefined();
    });
  });

  describe('QUI-1100 — el día de la reserva que se reprograma no figura lleno', () => {
    // A tour that fills the professional's whole window (08:00-12:00) by itself.
    const tour = { service_duration_minutes: 240 };
    const ownTour: BookingRow = { id: 77, provider_id: 5, product_id: 10, status: 'confirmed', start_time: '08:00', end_time: '12:00' };

    it('con exclude_booking_id el conteo de horarios libres ignora la propia reserva; la lista del día la conserva', async () => {
      const { service } = buildService({ product: tour, bookings: [ownTour] });

      const [day] = await service.getProviderDatesWithBookings(5, MON, MON, 10, 77);

      expect(day).toMatchObject({ date: MON, has_schedule: true, available_slot_count: 1, booking_count: 1 });
      expect(day.bookings.map((b) => b.id)).toEqual([77]);
    });

    it('sin exclude_booking_id (fechas para una reserva nueva) el día sigue lleno como antes', async () => {
      const { service } = buildService({ product: tour, bookings: [ownTour] });

      const [day] = await service.getProviderDatesWithBookings(5, MON, MON, 10);

      expect(day).toMatchObject({ date: MON, has_schedule: true, available_slot_count: 0, booking_count: 1 });
    });

    it('la cita de otra reserva sigue ocupando aunque se excluya la propia', async () => {
      const { service } = buildService({
        bookings: [
          { id: 77, provider_id: 5, product_id: 10, status: 'confirmed', start_time: '08:00', end_time: '10:00' },
          { id: 78, provider_id: 5, product_id: 10, status: 'confirmed', start_time: '10:00', end_time: '12:00' },
        ],
      });

      const [withExclusion] = await service.getProviderDatesWithBookings(5, MON, MON, 10, 77);
      const [withoutExclusion] = await service.getProviderDatesWithBookings(5, MON, MON, 10);

      // 60 min service, an entry every 30 min (QUI-1123 r3): 08:00, 08:30 and 09:00 free up;
      // 09:30 .. 11:00 stay with the other booking.
      expect(withExclusion.available_slot_count).toBe(3);
      expect(withoutExclusion.available_slot_count).toBe(0);
    });
  });

  describe('QUI-1100 — include_booked llega tal cual por el ValidationPipe global', () => {
    // Same options as main.ts: `enableImplicitConversion` turns 'false' into true
    // BEFORE a @Transform that reads `value`; a bare plainToInstance would not.
    const pipe = new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
      transformOptions: { enableImplicitConversion: true },
    });
    const parse = (query: Record<string, string>): Promise<AvailabilityQueryDto> =>
      pipe.transform(query, { type: 'query', metatype: AvailabilityQueryDto });

    it("include_booked='false' es false (antes llegaba true y el modal recibía los ocupados)", async () => {
      await expect(parse({ date_from: MON, date_to: MON, include_booked: 'false' })).resolves.toMatchObject({
        include_booked: false,
      });
    });

    it("include_booked='true' es true y sin el parámetro queda sin definir (ecommerce y reserva nueva)", async () => {
      await expect(parse({ date_from: MON, date_to: MON, include_booked: 'true' })).resolves.toMatchObject({
        include_booked: true,
      });
      const absent = await parse({ date_from: MON, date_to: MON });
      expect(absent.include_booked).toBeUndefined();
      expect(absent.exclude_booking_id).toBeUndefined();
    });

    it('exclude_booking_id llega como número', async () => {
      await expect(parse({ date_from: MON, date_to: MON, exclude_booking_id: '77' })).resolves.toMatchObject({
        exclude_booking_id: 77,
      });
    });
  });
});

describe('PR #1701 r2 — a package of N days keeps its guide busy N × 24 h', () => {
  const SUN = new Date('2026-08-16T00:00:00.000Z');
  const TUE = new Date('2026-08-18T00:00:00.000Z');

  it('an appointment of the guide on day 2 of an existing 2-day package is rejected', async () => {
    // Package Sun 16 09:00 → Tue 18 09:00 (Ana); Monday 17 is its day 2.
    const tour = { id: 1, provider_id: 5, product_id: 99, status: 'confirmed', date: SUN, end_date: TUE, start_time: '09:00', end_time: '09:00' };
    const { service } = buildService({ bookings: [tour] });
    await expect(service.isSlotAvailable(10, MON, '10:00', '11:00', 5)).resolves.toBe(false);

    const { service: free } = buildService({ bookings: [] });
    await expect(free.isSlotAvailable(10, MON, '10:00', '11:00', 5)).resolves.toBe(true);
  });

  it('the package checks only the guide bookings over its real span, not the working hours', async () => {
    // Entry at 00:00 (no arrival time) is outside Ana's 08:00-12:00: still free.
    const { service } = buildService({ bookings: [] });
    await expect(service.isProviderFreeForSpan(5, 10, MON, '00:00', '00:00', undefined, '2026-08-19')).resolves.toBe(true);
    await expect(service.getProvidersFreeForSpan(10, MON, '00:00', '00:00', undefined, '2026-08-19')).resolves.toEqual([ANA]);

    // An appointment on Tue 18 (day 2) blocks it; a package ending at the appointment start does not.
    const appointment = { id: 2, provider_id: 5, product_id: 10, status: 'confirmed', date: TUE, start_time: '10:00', end_time: '11:00' };
    const { service: busy } = buildService({ bookings: [appointment] });
    await expect(busy.isProviderFreeForSpan(5, 10, MON, '09:00', '09:00', undefined, '2026-08-19')).resolves.toBe(false);
    await expect(busy.getProvidersFreeForSpan(10, MON, '09:00', '09:00', undefined, '2026-08-19')).resolves.toEqual([]);
    await expect(busy.isProviderFreeForSpan(5, 10, '2026-08-16', '10:00', '10:00', undefined, '2026-08-18')).resolves.toBe(true);
  });
});
