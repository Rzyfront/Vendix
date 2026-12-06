import { AvailabilityService } from './availability.service';
import { BusinessHoursService } from './business-hours/business-hours.service';
import { ProvidersService } from './providers/providers.service';
import { peakOverlap } from './service-slot-capacity.util';
import { matchesWhere } from '../../../testing/prisma-where-matcher';

/**
 * Ticket B (agenda híbrida) — a service booked without a professional (free
 * with seats, or hybrid) only offers and accepts the hours where it still has
 * a seat; the booking being rescheduled keeps its own time. A hybrid service
 * with a chosen professional follows that professional's agenda (QUI-1168
 * simultaneous services included). A free service without seats is unchanged.
 *
 * `bookings.findMany` answers with an in-memory evaluator of the real `where`.
 */

// 2026-08-17 is a Monday.
const MON = '2026-08-17';
const monDate = new Date(`${MON}T00:00:00.000Z`);
const ANA = { id: 5, display_name: 'Ana', avatar_url: null };

type BookingRow = {
  id: number;
  product_id: number;
  start_time: string;
  end_time: string;
  provider_id?: number | null;
  status?: string;
};

function buildService(opts: { product?: Record<string, unknown>; bookings?: BookingRow[]; provider?: Record<string, unknown> }) {
  // The store opens Monday 08:00-12:00.
  const hours = new Map([[1, [{ start_time: '08:00', end_time: '12:00' }]]]);
  const businessHoursService = {
    loadStoreHours: jest.fn().mockResolvedValue(hours),
    loadStoreWindows: jest.fn().mockResolvedValue(hours),
  } as any;
  const product = {
    id: 10,
    store_id: 1,
    booking_mode: 'free_booking',
    booking_slot_capacity: 1,
    requires_station: false,
    service_duration_minutes: 60,
    buffer_minutes: 0,
    service_duration_unit: 'minute',
    service_pricing_type: null,
    plan_duration_days: null,
    service_arrival_time: null,
    ...opts.product,
  };
  const provider = { ...ANA, ...opts.provider };
  const rows = (opts.bookings ?? []).map((b) => ({
    date: monDate,
    end_date: null,
    order_id: null,
    order: null,
    status: 'confirmed',
    provider_id: null,
    ...b,
  }));
  const prisma: any = {
    products: { findFirst: jest.fn().mockResolvedValue(product) },
    product_variants: { findFirst: jest.fn().mockResolvedValue(null) },
    service_providers: {
      findMany: jest.fn(async ({ where }: any) =>
        where?.allows_concurrent_services === true && provider.allows_concurrent_services !== true ? [] : [provider],
      ),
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
      findMany: jest.fn(async ({ where }: any) => rows.filter((row) => matchesWhere(row, where))),
      count: jest.fn().mockResolvedValue(0),
    },
    store_settings: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
    },
  };
  const hoursService = Object.assign(businessHoursService, {
    prisma,
    loadProviderBlocks: BusinessHoursService.prototype.loadProviderBlocks,
  }) as unknown as BusinessHoursService;
  return { service: new AvailabilityService(prisma, hoursService, new ProvidersService(prisma, hoursService)), prisma };
}

const starts = (slots: Array<{ start_time: string }>) => slots.map((slot) => slot.start_time);
const gridStarts = (slots: Array<{ start_time: string; total_available: number }>) =>
  starts(slots.filter((slot) => slot.total_available > 0)).filter((time) => time.endsWith(':00'));

// Criterio del ticket: servicio libre de 60 min con capacidad 1, cita A lunes 08:00 y B lunes 10:00.
const A: BookingRow = { id: 1, product_id: 10, start_time: '08:00', end_time: '09:00' };
const B: BookingRow = { id: 2, product_id: 10, start_time: '10:00', end_time: '11:00' };

describe('Ticket B — agenda híbrida: reprogramar y agendar validando cupos y profesionales', () => {
  describe('servicio libre con capacidad 1', () => {
    it('reagendar A ofrece 08:00 (actual), 09:00 y 11:00, no 10:00', async () => {
      const { service } = buildService({ bookings: [A, B] });

      const slots = await service.getAvailableSlots(10, MON, MON, { exclude_booking_id: A.id, include_booked: false });

      expect(gridStarts(slots)).toEqual(['08:00', '09:00', '11:00']);
      expect(starts(slots)).not.toContain('10:00');
      expect(slots.find((slot) => slot.start_time === '09:00')).toMatchObject({
        total_available: 1,
        total_capacity: 1,
        booked_count: 0,
        is_booked: false,
      });
      expect(slots.some((slot) => slot.unlimited)).toBe(false);
    });

    it('sin excluir la cita, su propia hora (08:00) se ve llena', async () => {
      const { service } = buildService({ bookings: [A, B] });

      const slots = await service.getAvailableSlots(10, MON, MON);

      expect(slots.find((slot) => slot.start_time === '08:00')).toMatchObject({ total_available: 0, is_booked: true });
      expect(slots.find((slot) => slot.start_time === '10:00')).toMatchObject({ total_available: 0, is_booked: true });
    });

    it('guardar: 10:00 se rechaza, 08:00 (su hora actual) y 09:00 pasan al reagendar A', async () => {
      const { service } = buildService({ bookings: [A, B] });

      await expect(service.isSlotAvailable(10, MON, '10:00', '11:00', undefined, A.id)).resolves.toBe(false);
      await expect(service.isSlotAvailable(10, MON, '08:00', '09:00', undefined, A.id)).resolves.toBe(true);
      await expect(service.isSlotAvailable(10, MON, '09:00', '10:00', undefined, A.id)).resolves.toBe(true);
    });

    it('guardar fuera del horario de atención se rechaza', async () => {
      const { service } = buildService({ bookings: [] });

      await expect(service.isSlotAvailable(10, MON, '13:00', '14:00')).resolves.toBe(false);
    });

    it('una reserva cancelada no ocupa el cupo', async () => {
      const { service } = buildService({ bookings: [{ ...B, status: 'cancelled' }] });

      await expect(service.isSlotAvailable(10, MON, '10:00', '11:00')).resolves.toBe(true);
    });

    it('con capacidad 2 una segunda cita a la misma hora cabe; la tercera no', async () => {
      const { service } = buildService({ product: { booking_slot_capacity: 2 }, bookings: [B] });
      await expect(service.isSlotAvailable(10, MON, '10:00', '11:00')).resolves.toBe(true);

      const full = buildService({ product: { booking_slot_capacity: 2 }, bookings: [B, { ...B, id: 3 }] });
      await expect(full.service.isSlotAvailable(10, MON, '10:00', '11:00')).resolves.toBe(false);
    });
  });

  describe('servicios existentes sin cambios', () => {
    it('reserva libre sin capacidad: las citas no restan horas y guardar siempre pasa', async () => {
      const { service } = buildService({ product: { booking_slot_capacity: null }, bookings: [A, B] });

      const slots = await service.getAvailableSlots(10, MON, MON, { include_booked: false });

      expect(gridStarts(slots)).toEqual(['08:00', '09:00', '10:00', '11:00']);
      expect(slots.every((slot) => slot.unlimited === true)).toBe(true);
      await expect(service.isSlotAvailable(10, MON, '10:00', '11:00')).resolves.toBe(true);
    });

    it('con profesional obligatorio sigue validando la agenda del profesional', async () => {
      const { service } = buildService({
        product: { booking_mode: 'provider_required', booking_slot_capacity: null },
        bookings: [{ ...B, provider_id: 5 }],
      });

      await expect(service.isSlotAvailable(10, MON, '10:00', '11:00')).resolves.toBe(false);
      await expect(service.isSlotAvailable(10, MON, '09:00', '10:00')).resolves.toBe(true);
    });
  });

  describe('servicio híbrido', () => {
    it('sin profesional valida la capacidad del servicio y lista quién está libre en cada hora', async () => {
      const { service } = buildService({
        product: { booking_mode: 'hybrid', booking_slot_capacity: 1 },
        bookings: [B, { id: 3, product_id: 99, provider_id: 5, start_time: '09:00', end_time: '10:00' }],
      });

      const slots = await service.getAvailableSlots(10, MON, MON, { include_booked: false });

      expect(gridStarts(slots)).toEqual(['08:00', '09:00', '11:00']);
      expect(slots.find((slot) => slot.start_time === '08:00')?.available_providers).toEqual([ANA]);
      // Ana is busy with another service at 09:00: the hour stays (seat free), without her.
      expect(slots.find((slot) => slot.start_time === '09:00')?.available_providers).toEqual([]);
      await expect(service.isSlotAvailable(10, MON, '10:00', '11:00')).resolves.toBe(false);
      await expect(service.isSlotAvailable(10, MON, '11:00', '12:00')).resolves.toBe(true);
    });

    it('con profesional elegido valida su agenda (no la capacidad del servicio)', async () => {
      const { service } = buildService({
        product: { booking_mode: 'hybrid', booking_slot_capacity: 1 },
        bookings: [B, { id: 3, product_id: 99, provider_id: 5, start_time: '09:00', end_time: '10:00' }],
      });

      await expect(service.isSlotAvailable(10, MON, '09:00', '10:00', ANA.id)).resolves.toBe(false);
      await expect(service.isSlotAvailable(10, MON, '08:00', '09:00', ANA.id)).resolves.toBe(true);
      const slots = await service.getAvailableSlots(10, MON, MON, { provider_id: ANA.id, include_booked: false });
      expect(starts(slots)).not.toContain('09:00');
      expect(slots.every((slot) => slot.available_providers.every((p) => p.id === ANA.id))).toBe(true);
    });

    it('sin capacidad configurada y sin profesional no limita cupos, pero sí el horario de atención', async () => {
      const { service } = buildService({ product: { booking_mode: 'hybrid', booking_slot_capacity: null }, bookings: [B] });

      await expect(service.isSlotAvailable(10, MON, '10:00', '11:00')).resolves.toBe(true);
      await expect(service.isSlotAvailable(10, MON, '13:00', '14:00')).resolves.toBe(false);
    });

    it('QUI-1168: un profesional con simultáneos puede tener dos citas a la misma hora', async () => {
      const { service } = buildService({
        product: { booking_mode: 'hybrid' },
        provider: { allows_concurrent_services: true },
        bookings: [{ ...B, provider_id: 5 }],
      });

      await expect(service.isSlotAvailable(10, MON, '10:00', '11:00', ANA.id)).resolves.toBe(true);
    });

    it('QUI-1168: sin simultáneos, la misma hora se bloquea', async () => {
      const { service } = buildService({
        product: { booking_mode: 'hybrid' },
        provider: { allows_concurrent_services: false },
        bookings: [{ ...B, provider_id: 5 }],
      });

      await expect(service.isSlotAvailable(10, MON, '10:00', '11:00', ANA.id)).resolves.toBe(false);
    });
  });

  describe('peakOverlap', () => {
    it('cuenta las citas a la vez, no las que tocan la franja', () => {
      const slot = { startMin: 480, endMin: 540 };
      expect(peakOverlap([{ startMin: 480, endMin: 510 }, { startMin: 510, endMin: 540 }], slot)).toBe(1);
      expect(peakOverlap([{ startMin: 480, endMin: 540 }, { startMin: 500, endMin: 520 }], slot)).toBe(2);
      expect(peakOverlap([{ startMin: 540, endMin: 600 }], slot)).toBe(0);
    });
  });
});
