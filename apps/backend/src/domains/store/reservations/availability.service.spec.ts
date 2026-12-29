import { NotFoundException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { AvailabilityService, AvailabilitySlot } from './availability.service';
import { BusinessHoursService } from './business-hours/business-hours.service';
import { ProvidersService } from './providers/providers.service';

/**
 * Parte 1: the REAL provider-blocks reader (`loadProviderBlocks`) over the
 * mocked prisma and the mocked store windows, so every spec exercises the one
 * reader the service uses in production.
 */
function withProviderBlocks(hours: object, prisma: unknown): BusinessHoursService {
  return Object.assign(hours, {
    prisma,
    loadProviderBlocks: BusinessHoursService.prototype.loadProviderBlocks,
  }) as unknown as BusinessHoursService;
}

describe('AvailabilityService — business hours integration', () => {
  function buildService(opts: {
    storeHours?: Array<{
      day_of_week: number;
      start_time: string;
      end_time: string;
      is_active?: boolean;
    }>;
    products?: any[];
    providers?: any[];
    schedules?: any[];
    bookings?: any[];
    variants?: any[];
    exception?: any;
  }) {
    const storeHours = opts.storeHours ?? [];
    const businessHoursService = {
      loadStoreHours: jest.fn().mockResolvedValue(
        new Map(
          storeHours
            .filter((r) => r.is_active !== false)
            .map((r) => [
              r.day_of_week,
              [{ start_time: r.start_time, end_time: r.end_time }],
            ]),
        ),
      ),
      // Mirror of loadStoreHours but in the multi-window shape consumed
      // by the availability service after the split-shift fix. Tests that
      // only pass a single row per day still work because each day
      // collapses to a single-element array.
      loadStoreWindows: jest.fn().mockResolvedValue(
        (() => {
          const out = new Map<
            number,
            Array<{ start_time: string; end_time: string }>
          >();
          for (const r of storeHours) {
            if (r.is_active === false) continue;
            const list = out.get(r.day_of_week) ?? [];
            list.push({ start_time: r.start_time, end_time: r.end_time });
            out.set(r.day_of_week, list);
          }
          return out;
        })(),
      ),
    } as any;

    const prisma: any = {
      products: {
        findFirst: jest.fn(({ where }: any) =>
          Promise.resolve(
            opts.products?.find((p) => p.id === where.id) ?? null,
          ),
        ),
      },
      product_variants: {
        findFirst: jest.fn(({ where }: any) =>
          Promise.resolve(
            opts.variants?.find((v) => v.id === where.id && v.product_id === where.product_id) ?? null,
          ),
        ),
      },
      service_providers: {
        findMany: jest.fn().mockResolvedValue(opts.providers ?? []),
      },
      provider_schedules: {
        findMany: jest.fn().mockResolvedValue(opts.schedules ?? []),
        findFirst: jest.fn(({ where }: any) =>
          Promise.resolve(
            opts.schedules?.find(
              (s) =>
                s.provider_id === where.provider_id &&
                s.day_of_week === where.day_of_week,
            ) ?? null,
          ),
        ),
      },
      provider_exceptions: {
        findMany: jest.fn().mockResolvedValue(opts.exception ? [opts.exception] : []),
        findFirst: jest.fn(({ where }: any) =>
          Promise.resolve(
            opts.exception?.provider_id === where.provider_id &&
              new Date(opts.exception?.date).toISOString().split('T')[0] ===
                where.date.toISOString().split('T')[0]
              ? opts.exception
              : null,
          ),
        ),
      },
      bookings: {
        findMany: jest.fn().mockResolvedValue(opts.bookings ?? []),
        count: jest.fn().mockResolvedValue(0),
      },
      provider_services: {
        findFirst: jest.fn().mockResolvedValue({ id: 1 }),
      },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
      },
    };

    const hoursService = withProviderBlocks(businessHoursService, prisma);
    return {
      service: new AvailabilityService(prisma, hoursService, new ProvidersService(prisma, hoursService)),
      prisma,
      businessHoursService,
    };
  }

  it('isSlotAvailable returns false when the store has no business hours row for the day', async () => {
    // Store configured hours only on Monday; Tuesday is closed.
    // (Previously this test inadvertently included `day_of_week: 2` in
    // storeHours, which contradicted the "Tuesday is closed" comment and
    // made the slot overlap with the configured window. After the
    // multi-window refactor, the test data matches the intent.)
    const { service } = buildService({
      storeHours: [
        { day_of_week: 1, start_time: '09:00', end_time: '18:00' },
      ],
      products: [{ id: 10, store_id: 1, booking_mode: 'provider_specific' }],
      providers: [{ id: 5, display_name: 'Ana', avatar_url: null }],
      schedules: [
        // Tuesday is configured for the provider (10:00-14:00) but the
        // store is "closed" Tuesday because there's no business_hours row.
        { provider_id: 5, day_of_week: 2, start_time: '10:00', end_time: '14:00', is_active: true },
      ],
    });
    const tuesday = '2026-08-18'; // 2026-08-18 is a Tuesday.
    const available = await service.isSlotAvailable(
      10,
      tuesday,
      '11:00',
      '12:00',
      5,
    );
    expect(available).toBe(false);
  });

  it('isSlotAvailable returns true when provider and store windows overlap', async () => {
    const { service } = buildService({
      storeHours: [
        { day_of_week: 2, start_time: '09:00', end_time: '18:00' },
      ],
      products: [{ id: 10, store_id: 1, booking_mode: 'provider_specific' }],
      providers: [{ id: 5, display_name: 'Ana' }],
      schedules: [
        { provider_id: 5, day_of_week: 2, start_time: '10:00', end_time: '14:00', is_active: true },
      ],
    });
    const tuesday = '2026-08-18';
    const available = await service.isSlotAvailable(
      10,
      tuesday,
      '11:00',
      '12:00',
      5,
    );
    expect(available).toBe(true);
  });

  it('isSlotAvailable rejects slots outside the store window even when provider is free', async () => {
    const { service } = buildService({
      storeHours: [
        { day_of_week: 2, start_time: '09:00', end_time: '13:00' }, // store closes at 13
      ],
      products: [{ id: 10, store_id: 1, booking_mode: 'provider_specific' }],
      providers: [{ id: 5, display_name: 'Ana' }],
      schedules: [
        { provider_id: 5, day_of_week: 2, start_time: '09:00', end_time: '18:00', is_active: true },
      ],
    });
    const tuesday = '2026-08-18';
    // The provider says they're free until 18, but the store closes at 13 → reject.
    const available = await service.isSlotAvailable(
      10,
      tuesday,
      '14:00',
      '15:00',
      5,
    );
    expect(available).toBe(false);
  });

  it('un producto sin estación acepta un rango de 90 días', async () => {
    const { service } = buildService({
      products: [{ id: 10, store_id: 1, booking_mode: 'provider_specific', requires_station: false }],
    });
    await expect(service.getAvailableSlots(10, '2026-08-01', '2026-10-30')).resolves.toBeDefined();
  });

  it('un producto con estación rechaza un rango mayor a 62 días', async () => {
    const { service } = buildService({
      products: [{ id: 10, store_id: 1, booking_mode: 'provider_specific', requires_station: true }],
    });
    await expect(service.getAvailableSlots(10, '2026-08-01', '2026-10-30')).rejects.toThrow(/62/);
  });

  it('variante inválida: 400 solo con estación; sin estación se ignora (contrato anterior)', async () => {
    const station = buildService({
      products: [{ id: 10, store_id: 1, booking_mode: 'provider_specific', requires_station: true }],
      variants: [],
    });
    await expect(
      station.service.getAvailableSlots(10, '2026-08-01', '2026-08-10', { product_variant_id: 99 }),
    ).rejects.toThrow(/variante/);

    const open = buildService({
      products: [{ id: 10, store_id: 1, booking_mode: 'provider_specific', requires_station: false }],
      variants: [],
    });
    await expect(
      open.service.getAvailableSlots(10, '2026-08-01', '2026-08-10', { product_variant_id: 99 }),
    ).resolves.toBeDefined();
  });

  // QUI-1154 — a Saturday or Sunday enabled in the store hours offers slots.
  // 2027-01-09 is a Saturday, 2027-01-10 a Sunday and 2027-01-11 a Monday. The
  // store settings keep the Mon-Fri `working_days` default (no UI edits it).
  describe('QUI-1154 — sábado y domingo habilitados en el horario', () => {
    const SAT = '2027-01-09';
    const SUN = '2027-01-10';
    const MON = '2027-01-11';
    const freeService = {
      id: 10,
      store_id: 1,
      booking_mode: 'free_booking',
      requires_station: false,
      service_duration_minutes: 60,
      buffer_minutes: 0,
    };
    const hoursOn = (days: number[]) =>
      days.map((d) => ({ day_of_week: d, start_time: '08:00', end_time: '10:00' }));

    it('reserva libre: ofrece horas el sábado y el domingo habilitados en el horario', async () => {
      const { service } = buildService({
        products: [freeService],
        storeHours: hoursOn([0, 1, 2, 3, 4, 5, 6]),
      });
      const slots = await service.getAvailableSlots(10, SAT, SUN);
      // QUI-1123 r3: every service enters every 30 min (60 min included).
      expect(slots.map((s) => `${s.date} ${s.start_time}-${s.end_time}`)).toEqual([
        `${SAT} 08:00-09:00`,
        `${SAT} 08:30-09:30`,
        `${SAT} 09:00-10:00`,
        `${SUN} 08:00-09:00`,
        `${SUN} 08:30-09:30`,
        `${SUN} 09:00-10:00`,
      ]);
    });

    it('reserva libre: un día deshabilitado en el horario no se ofrece', async () => {
      const { service } = buildService({
        products: [freeService],
        storeHours: hoursOn([1, 2, 3, 4, 5, 6]), // Sunday closed
      });
      const slots = await service.getAvailableSlots(10, SAT, MON);
      expect([...new Set(slots.map((s) => s.date))]).toEqual([SAT, MON]);
    });

    it('reserva libre: una tienda sin horario configurado conserva lun-vie 08:00-18:00', async () => {
      const { service } = buildService({ products: [freeService] });
      const slots = await service.getAvailableSlots(10, SAT, MON);
      expect([...new Set(slots.map((s) => s.date))]).toEqual([MON]);
      expect(slots[0]).toMatchObject({ start_time: '08:00', end_time: '09:00' });
      // QUI-1123 r3: 60 min every 30 min, still ending by 18:00 (08:00 .. 17:00).
      expect(slots).toHaveLength(19);
      expect(slots[slots.length - 1]).toMatchObject({ start_time: '17:00', end_time: '18:00' });
    });

    it('con profesional: el sábado y el domingo del horario se ofrecen y la cita pasa la validación', async () => {
      const { service } = buildService({
        products: [{ ...freeService, booking_mode: 'provider_required' }],
        storeHours: hoursOn([0, 1, 2, 3, 4, 5, 6]),
        providers: [{ id: 5, display_name: 'Ana', avatar_url: null }],
        schedules: hoursOn([0, 6]).map((r) => ({ ...r, provider_id: 5, is_active: true })),
      });
      const slots = await service.getAvailableSlots(10, SAT, SUN);
      // QUI-1123 r3: every service enters every 30 min (60 min included).
      expect(slots.filter((s) => s.total_available > 0).map((s) => `${s.date} ${s.start_time}`)).toEqual([
        `${SAT} 08:00`,
        `${SAT} 08:30`,
        `${SAT} 09:00`,
        `${SUN} 08:00`,
        `${SUN} 08:30`,
        `${SUN} 09:00`,
      ]);
      await expect(service.isSlotAvailable(10, SUN, '08:00', '09:00', 5)).resolves.toBe(true);
    });
  });
});

describe('AvailabilityService — provider_required never returns generic slots (QUI-969)', () => {
  function buildService(opts: {
    products?: any[];
    providers?: any[];
    schedules?: any[];
    bookings?: any[];
  }) {
    const businessHoursService = {
      // Store open all day Monday so the provider window is the only bound.
      loadStoreHours: jest.fn().mockResolvedValue(
        new Map([[1, [{ start_time: '00:00', end_time: '23:59' }]]]),
      ),
      loadStoreWindows: jest.fn().mockResolvedValue(
        new Map([[1, [{ start_time: '00:00', end_time: '23:59' }]]]),
      ),
    } as any;
    const prisma: any = {
      products: {
        findFirst: jest.fn(({ where }: any) =>
          Promise.resolve(
            opts.products?.find((p) => p.id === where.id) ?? null,
          ),
        ),
      },
      service_providers: {
        findMany: jest.fn().mockResolvedValue(opts.providers ?? []),
      },
      provider_schedules: {
        findMany: jest.fn().mockResolvedValue(opts.schedules ?? []),
      },
      provider_exceptions: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      bookings: {
        findMany: jest.fn().mockResolvedValue(opts.bookings ?? []),
        count: jest.fn().mockResolvedValue(0),
      },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
      },
    };
    const hoursService = withProviderBlocks(businessHoursService, prisma);
    return {
      service: new AvailabilityService(prisma, hoursService, new ProvidersService(prisma, hoursService)),
      prisma,
    };
  }

  const REQUIRED = {
    id: 10,
    store_id: 1,
    booking_mode: 'provider_required',
    requires_station: false,
    service_duration_minutes: 60,
    buffer_minutes: 0,
  };

  it('returns [] when providers have no schedules (no phantom store-hour slots)', async () => {
    const { service } = buildService({
      products: [REQUIRED],
      providers: [{ id: 5, display_name: 'Ana', avatar_url: null }],
      schedules: [],
    });
    // Monday — inside default working days, so the old generic
    // fallback would have emitted store-hour slots here.
    const slots = await service.getAvailableSlots(10, '2026-08-17', '2026-08-17');
    expect(slots).toEqual([]);
  });

  it('returns [] when no active provider offers the service', async () => {
    const { service } = buildService({
      products: [REQUIRED],
      providers: [],
    });
    const slots = await service.getAvailableSlots(10, '2026-08-17', '2026-08-17');
    expect(slots).toEqual([]);
  });

  it('keeps generic slots for free_booking (10 fixed capacity)', async () => {
    const { service } = buildService({
      products: [{ ...REQUIRED, booking_mode: 'free_booking' }],
      providers: [],
    });
    const slots = await service.getAvailableSlots(10, '2026-08-17', '2026-08-17');
    expect(slots.length).toBeGreaterThan(0);
    expect(slots[0].available_providers).toEqual([]);
    expect(slots[0].total_available).toBe(10);
  });

  it('QUI-1090 B5: reserva libre — 50 reservas a la misma hora no descuentan la rejilla', async () => {
    const fifty = Array.from({ length: 50 }, () => ({
      date: new Date('2026-08-17T00:00:00.000Z'),
      end_date: null,
      start_time: '08:00',
      end_time: '09:00',
      provider_id: null,
    }));
    const empty = buildService({ products: [{ ...REQUIRED, booking_mode: 'free_booking' }] });
    const busy = buildService({ products: [{ ...REQUIRED, booking_mode: 'free_booking' }], bookings: fifty });
    const before = await empty.service.getAvailableSlots(10, '2026-08-17', '2026-08-17');
    const after = await busy.service.getAvailableSlots(10, '2026-08-17', '2026-08-17');
    expect(after).toEqual(before);
    expect(after.find((slot) => slot.start_time === '08:00')?.total_available).toBe(10);
    expect(busy.prisma.bookings.findMany).not.toHaveBeenCalled();
  });

  it('QUI-1090 S9: las franjas de reserva libre van marcadas unlimited; con profesional no', async () => {
    const free = buildService({ products: [{ ...REQUIRED, booking_mode: 'free_booking' }] });
    const freeSlots = await free.service.getAvailableSlots(10, '2026-08-17', '2026-08-17');
    expect(freeSlots.length).toBeGreaterThan(0);
    expect(freeSlots.every((slot) => slot.unlimited === true)).toBe(true);

    const withProvider = buildService({
      products: [REQUIRED],
      providers: [{ id: 5, display_name: 'Ana', avatar_url: null }],
      schedules: [{ provider_id: 5, day_of_week: 1, start_time: '08:00', end_time: '10:00', is_active: true }],
    });
    const providerSlots = await withProvider.service.getAvailableSlots(10, '2026-08-17', '2026-08-17');
    expect(providerSlots.length).toBeGreaterThan(0);
    expect(providerSlots.some((slot) => 'unlimited' in slot)).toBe(false);
  });

  it('QUI-1090 B5: el calendario de HOY no resta reservas en reserva libre (solo las franjas pasadas)', async () => {
    const fifty = Array.from({ length: 50 }, () => ({
      date: new Date('2026-08-17T00:00:00.000Z'),
      end_date: null,
      start_time: '08:00',
      end_time: '09:00',
    }));
    const { service, prisma } = buildService({ products: [{ ...REQUIRED, booking_mode: 'free_booking' }], bookings: fifty });
    const coverage = [{ startMin: 8 * 60, endMin: 10 * 60 }];
    const count = await (service as any).computeDaySlotsUnscoped(prisma, { id: 10, store_id: 1 }, '2026-08-17', 1, coverage, undefined, '00:00');
    // QUI-1123 r3: 60 min every 30 min in 08:00-10:00 → 08:00, 08:30, 09:00.
    expect(count).toBe(3);
    expect(prisma.bookings.findMany).not.toHaveBeenCalled();
  });

  it('QUI-1090 B5: con profesional, la franja ocupada sigue bloqueada', async () => {
    const { service } = buildService({
      products: [REQUIRED],
      providers: [{ id: 5, display_name: 'Ana', avatar_url: null }],
      schedules: [{ provider_id: 5, day_of_week: 1, start_time: '08:00', end_time: '10:00', is_active: true }],
      bookings: [{ date: new Date('2026-08-17T00:00:00.000Z'), end_date: null, start_time: '08:00', end_time: '09:00', provider_id: 5 }],
    });
    const slots = await service.getAvailableSlots(10, '2026-08-17', '2026-08-17');
    const byStart = Object.fromEntries(slots.map((slot) => [slot.start_time, slot]));
    expect(byStart['08:00']).toMatchObject({ total_available: 0, is_booked: true });
    expect(byStart['09:00']).toMatchObject({ total_available: 1, is_booked: false });
  });

  it('still returns provider slots when a schedule covers the day', async () => {
    const { service } = buildService({
      products: [REQUIRED],
      providers: [{ id: 5, display_name: 'Ana', avatar_url: null }],
      schedules: [
        { provider_id: 5, day_of_week: 1, start_time: '08:00', end_time: '12:00', is_active: true },
      ],
    });
    const slots = await service.getAvailableSlots(10, '2026-08-17', '2026-08-17');
    expect(slots.length).toBeGreaterThan(0);
    expect(slots[0].available_providers).toEqual([
      { id: 5, display_name: 'Ana', avatar_url: null },
    ]);
  });
});

describe('AvailabilityService — free_booking longer than the open day (multi-day tours hotfix)', () => {
  // Travelty Go shape: Mon-Thu 09:00-19:00, tours of 600..7200 minutes.
  function buildService(product: any) {
    const hours = new Map(
      [1, 2, 3, 4].map((d) => [d, [{ start_time: '09:00', end_time: '19:00' }]]),
    );
    const businessHoursService = {
      loadStoreHours: jest.fn().mockResolvedValue(hours),
      loadStoreWindows: jest.fn().mockResolvedValue(hours),
    } as any;
    const prisma: any = {
      products: { findFirst: jest.fn().mockResolvedValue(product) },
      bookings: { findMany: jest.fn().mockResolvedValue([]) },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
      },
    };
    const hoursService = withProviderBlocks(businessHoursService, prisma);
    return new AvailabilityService(prisma, hoursService, new ProvidersService(prisma, hoursService));
  }
  const tour = (minutes: number) => ({
    id: 10,
    store_id: 131,
    booking_mode: 'free_booking',
    requires_station: false,
    service_duration_minutes: minutes,
    buffer_minutes: 0,
  });

  it('offers ONE departure per open day at opening time for a 2880 min tour, ending start + duration', async () => {
    const service = buildService(tour(2880));
    // 2026-08-17 is Monday; Mon-Thu open.
    const slots = await service.getAvailableSlots(10, '2026-08-17', '2026-08-20');
    expect(slots).toEqual([
      { date: '2026-08-17', start_time: '09:00', end_time: '09:00', end_date: '2026-08-19', available_providers: [], total_available: 10, unlimited: true, arrival_time: null },
      { date: '2026-08-18', start_time: '09:00', end_time: '09:00', end_date: '2026-08-20', available_providers: [], total_available: 10, unlimited: true, arrival_time: null },
      { date: '2026-08-19', start_time: '09:00', end_time: '09:00', end_date: '2026-08-21', available_providers: [], total_available: 10, unlimited: true, arrival_time: null },
      { date: '2026-08-20', start_time: '09:00', end_time: '09:00', end_date: '2026-08-22', available_providers: [], total_available: 10, unlimited: true, arrival_time: null },
    ]);
  });

  it('QUI-1090 B6: cada fecha de un servicio de días informa la hora de llegada', async () => {
    const service = buildService({ ...tour(2880), service_arrival_time: '07:30', plan_duration_days: null });
    const slots = await service.getAvailableSlots(10, '2026-08-17', '2026-08-17');
    expect(slots.map((slot) => [slot.date, slot.arrival_time])).toEqual([['2026-08-17', '07:30']]);
  });

  it('QUI-1090 B6: un servicio de horas no lleva arrival_time', async () => {
    const service = buildService({ ...tour(300), service_arrival_time: '07:30' });
    const slots = await service.getAvailableSlots(10, '2026-08-17', '2026-08-17');
    expect(slots.every((slot) => !('arrival_time' in slot))).toBe(true);
  });

  it('QUI-1155: a 720 min tour gets an entry every 30 min; each runs 12 h, past the closing time', async () => {
    const service = buildService(tour(720));
    const slots = await service.getAvailableSlots(10, '2026-08-17', '2026-08-17');
    expect(slots).toHaveLength(20); // 09:00 .. 18:30
    expect(slots[0]).toEqual(
      { date: '2026-08-17', start_time: '09:00', end_time: '21:00', available_providers: [], total_available: 10, unlimited: true },
    );
    expect(slots.find((s) => s.start_time === '15:00')).toMatchObject({ end_time: '03:00', end_date: '2026-08-18' });
  });

  // QUI-1123 r2 (Rafael): without provider the entry is free for every service longer
  // than an hour. Before, a 5 h tour only had 09:00 and 14:00 (its own-duration grid).
  it('QUI-1123 r2: a 300 min tour without provider enters every 30 min and runs past the closing', async () => {
    const service = buildService(tour(300));
    const slots = await service.getAvailableSlots(10, '2026-08-17', '2026-08-17');
    expect(slots).toHaveLength(20); // 09:00 .. 18:30
    expect(slots[0]).toMatchObject({ start_time: '09:00', end_time: '14:00' });
    expect(slots[1]).toMatchObject({ start_time: '09:30', end_time: '14:30' });
    expect(slots[slots.length - 1]).toMatchObject({ start_time: '18:30', end_time: '23:30' });
    expect(slots.every((s) => s.total_available > 0)).toBe(true);
  });

  it('QUI-1123 r2: a 10 h tour without provider enters every 30 min of the store hours', async () => {
    const service = buildService(tour(600));
    const slots = await service.getAvailableSlots(10, '2026-08-17', '2026-08-17');
    expect(slots.map((s) => s.start_time)).toEqual([
      '09:00', '09:30', '10:00', '10:30', '11:00', '11:30', '12:00', '12:30', '13:00', '13:30',
      '14:00', '14:30', '15:00', '15:30', '16:00', '16:30', '17:00', '17:30', '18:00', '18:30',
    ]);
    // 17:30 + 10 h ends 03:30 of the next day.
    expect(slots.find((s) => s.start_time === '17:30')).toMatchObject({ end_time: '03:30', end_date: '2026-08-18' });
    // A closed day offers nothing (Friday is not in the store hours).
    await expect(service.getAvailableSlots(10, '2026-08-21', '2026-08-21')).resolves.toEqual([]);
  });

  it('QUI-1123 r2: a package with free agenda (on_demand, by hours) enters every 30 min like a service', async () => {
    const service = buildService({
      ...tour(480),
      service_pricing_type: 'package',
      service_duration_unit: 'hour',
      plan_duration_days: null,
      plan_departure_mode: 'on_demand',
    });
    const slots = await service.getAvailableSlots(10, '2026-08-17', '2026-08-17');
    expect(slots).toHaveLength(20); // 09:00 .. 18:30
    expect(slots.find((s) => s.start_time === '13:30')).toMatchObject({ end_time: '21:30' });
  });

  // QUI-1123 r3 (Rafael): every service enters every 30 min, 60 min included; one of an
  // hour or less still ends inside the store hours (last entry 18:00 → 19:00).
  it('QUI-1123 r3: a 60 min service without provider enters every 30 min inside the store hours', async () => {
    const service = buildService(tour(60));
    const slots = await service.getAvailableSlots(10, '2026-08-17', '2026-08-17');
    expect(slots.map((s) => s.start_time)).toEqual([
      '09:00', '09:30', '10:00', '10:30', '11:00', '11:30', '12:00', '12:30', '13:00', '13:30',
      '14:00', '14:30', '15:00', '15:30', '16:00', '16:30', '17:00', '17:30', '18:00',
    ]);
    expect(slots[slots.length - 1]).toMatchObject({ start_time: '18:00', end_time: '19:00' });
    expect(slots.some((s) => s.end_date)).toBe(false);
  });
});

describe('AvailabilityService — horarios nocturnos (S21)', () => {
  // 2026-11-13 is a Friday, 2026-11-14 a Saturday.
  const FRIDAY = '2026-11-13';
  const SATURDAY = '2026-11-14';

  function buildService(opts: {
    product?: any;
    storeHours?: Array<{ day_of_week: number; start_time: string; end_time: string }>;
    providers?: any[];
    schedules?: any[];
    bookings?: any[];
    stations?: any[];
    stationProviders?: Array<{ station_id: number; provider_id: number }>;
    stationSchedules?: any[];
    allocations?: any[];
  }) {
    const hours = new Map<number, Array<{ start_time: string; end_time: string }>>();
    for (const r of opts.storeHours ?? []) {
      const list = hours.get(r.day_of_week) ?? [];
      list.push({ start_time: r.start_time, end_time: r.end_time });
      hours.set(r.day_of_week, list);
    }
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
    const prisma: any = {
      products: { findFirst: jest.fn().mockResolvedValue(product) },
      product_variants: { findFirst: jest.fn().mockResolvedValue(null) },
      service_providers: {
        findMany: jest.fn().mockResolvedValue(opts.providers ?? []),
        // QUI-1038: las fechas del profesional validan primero que sea de la tienda.
        findFirst: jest.fn(async ({ where }: any) => {
          const found = (opts.providers ?? []).find((p: any) => p.id === where?.id);
          return found ? { id: found.id, store_id: 1, uses_store_hours: true } : null;
        }),
      },
      provider_schedules: { findMany: jest.fn().mockResolvedValue(opts.schedules ?? []) },
      provider_exceptions: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      bookings: { findMany: jest.fn().mockResolvedValue(opts.bookings ?? []), count: jest.fn() },
      provider_services: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue({
          settings: { availability: { working_days: [0, 1, 2, 3, 4, 5, 6] } },
        }),
      },
      service_station_services: {
        findMany: jest.fn().mockResolvedValue((opts.stations ?? []).map((s) => ({ station_id: s.id }))),
      },
      service_stations: { findMany: jest.fn().mockResolvedValue(opts.stations ?? []) },
      service_station_providers: { findMany: jest.fn().mockResolvedValue(opts.stationProviders ?? []) },
      service_station_schedules: { findMany: jest.fn().mockResolvedValue(opts.stationSchedules ?? []) },
      service_station_exceptions: { findMany: jest.fn().mockResolvedValue([]) },
      service_allocations: { findMany: jest.fn().mockResolvedValue(opts.allocations ?? []), findFirst: jest.fn().mockResolvedValue(null) },
    };
    const hoursService = withProviderBlocks(businessHoursService, prisma);
    return { service: new AvailabilityService(prisma, hoursService, new ProvidersService(prisma, hoursService)), prisma };
  }

  const nightStore = [{ day_of_week: 5, start_time: '18:00', end_time: '03:00' }];
  const nightProvider = [
    { provider_id: 5, day_of_week: 5, start_time: '20:00', end_time: '03:00', is_active: true },
  ];
  const ana = [{ id: 5, display_name: 'Ana', avatar_url: null }];

  it('offers slots that cross midnight, dated by the day they start, with end_date', async () => {
    const { service } = buildService({ storeHours: nightStore, providers: ana, schedules: nightProvider });
    const slots = await service.getAvailableSlots(10, FRIDAY, SATURDAY);
    const by = (date: string, start: string) => slots.find((s) => s.date === date && s.start_time === start);

    expect(by(FRIDAY, '20:00')).toMatchObject({ end_time: '21:00', total_available: 1 });
    expect(by(FRIDAY, '20:00')?.end_date).toBeUndefined();
    expect(by(FRIDAY, '23:00')).toMatchObject({ end_time: '00:00', end_date: SATURDAY });
    expect(by(SATURDAY, '00:00')).toMatchObject({ end_time: '01:00', total_available: 1 });
    expect(by(SATURDAY, '02:00')).toMatchObject({ end_time: '03:00' });
    expect(by(SATURDAY, '03:00')).toBeUndefined();
  });

  it('emits the post-midnight spill slots of the Friday block on the requested Saturday', async () => {
    const { service } = buildService({ storeHours: nightStore, providers: ana, schedules: nightProvider });
    const slots = await service.getAvailableSlots(10, SATURDAY, SATURDAY);
    // Friday's block still produces its Saturday-morning slots (A5 spill); QUI-1123 r3:
    // an entry every 30 min.
    expect(slots.map((s) => s.start_time)).toEqual(['00:00', '00:30', '01:00', '01:30', '02:00']);
    expect(slots.every((s) => s.date === SATURDAY)).toBe(true);
  });

  it('marks an overnight booking as busy on both sides of midnight', async () => {
    const { service } = buildService({
      storeHours: nightStore,
      providers: ana,
      schedules: nightProvider,
      bookings: [
        { provider_id: 5, date: new Date(`${FRIDAY}T00:00:00.000Z`), end_date: new Date(`${SATURDAY}T00:00:00.000Z`), start_time: '23:00', end_time: '01:00' },
      ],
    });
    const slots = await service.getAvailableSlots(10, FRIDAY, SATURDAY);
    const by = (date: string, start: string) => slots.find((s) => s.date === date && s.start_time === start);
    expect(by(FRIDAY, '22:00')?.is_booked).toBe(false);
    expect(by(FRIDAY, '23:00')?.is_booked).toBe(true);
    expect(by(SATURDAY, '00:00')?.is_booked).toBe(true);
    expect(by(SATURDAY, '01:00')?.is_booked).toBe(false);
  });

  // QUI-972: the reschedule modal must know whether the professional has real
  // slots for the service duration, not only blocks on that day.
  describe('QUI-972 — provider dates report the usable slots for the service', () => {
    const MONDAY = '2026-11-16';

    it('counts the free slots per date when product_id is given', async () => {
      const { service } = buildService({
        storeHours: [{ day_of_week: 1, start_time: '08:00', end_time: '18:00' }],
        providers: ana,
        schedules: [{ provider_id: 5, day_of_week: 1, start_time: '08:00', end_time: '10:00', is_active: true }],
      });
      const days = await service.getProviderDatesWithBookings(5, MONDAY, MONDAY, 10);
      // QUI-1123 r3: 60 min entering every 30 min in 08:00-10:00 → 08:00, 08:30, 09:00.
      expect(days).toEqual([
        expect.objectContaining({ date: MONDAY, has_schedule: true, available_slot_count: 3 }),
      ]);
    });

    it('reports zero slots when the blocks are shorter than the service (08:00-08:30, 60 min)', async () => {
      const { service } = buildService({
        storeHours: [{ day_of_week: 1, start_time: '08:00', end_time: '18:00' }],
        providers: ana,
        schedules: [{ provider_id: 5, day_of_week: 1, start_time: '08:00', end_time: '08:30', is_active: true }],
      });
      const days = await service.getProviderDatesWithBookings(5, MONDAY, MONDAY, 10);
      expect(days).toEqual([
        expect.objectContaining({ date: MONDAY, has_schedule: true, available_slot_count: 0 }),
      ]);
    });

    it('keeps the previous shape (no available_slot_count) without product_id', async () => {
      const { service } = buildService({
        storeHours: [{ day_of_week: 1, start_time: '08:00', end_time: '18:00' }],
        providers: ana,
        schedules: [{ provider_id: 5, day_of_week: 1, start_time: '08:00', end_time: '10:00', is_active: true }],
      });
      const days = await service.getProviderDatesWithBookings(5, MONDAY, MONDAY);
      expect(days[0]).not.toHaveProperty('available_slot_count');
      expect(days[0]).toMatchObject({ date: MONDAY, has_schedule: true });
    });
  });

  // QUI-1123 r3: a 60 min service enters every 30 min, always inside the provider's block.
  it('keeps the daytime grid inside the block, an entry every 30 min (no end_date)', async () => {
    const { service } = buildService({
      storeHours: [{ day_of_week: 1, start_time: '08:00', end_time: '18:00' }],
      providers: ana,
      schedules: [{ provider_id: 5, day_of_week: 1, start_time: '08:00', end_time: '12:00', is_active: true }],
    });
    const slots = await service.getAvailableSlots(10, '2026-11-16', '2026-11-16');
    expect(slots.map((s) => [s.start_time, s.end_time])).toEqual([
      ['08:00', '09:00'],
      ['08:30', '09:30'],
      ['09:00', '10:00'],
      ['09:30', '10:30'],
      ['10:00', '11:00'],
      ['10:30', '11:30'],
      ['11:00', '12:00'],
    ]);
    expect(slots.some((s) => s.end_date)).toBe(false);
  });

  // QUI-1060 — servicio de 2+ días CON profesional: antes la rejilla no cabía en
  // la jornada y la pantalla decía "No hay horarios disponibles".
  // QUI-1155: la primera entrada es la apertura de su jornada y siguen cada 30 min.
  it('QUI-1060 / QUI-1155: un servicio de 2880 min con profesional ofrece entradas desde que abre su jornada', async () => {
    const { service } = buildService({
      product: { service_duration_minutes: 2880 },
      storeHours: [{ day_of_week: 1, start_time: '08:00', end_time: '18:00' }],
      providers: ana,
      schedules: [{ provider_id: 5, day_of_week: 1, start_time: '09:00', end_time: '18:00', is_active: true }],
    });
    const slots = await service.getAvailableSlots(10, '2026-11-16', '2026-11-16');
    expect(slots).toHaveLength(18); // 09:00 .. 17:30
    expect(slots[slots.length - 1]).toMatchObject({ start_time: '17:30', end_time: '17:30', end_date: '2026-11-18' });
    expect(slots[0]).toMatchObject({
      date: '2026-11-16',
      start_time: '09:00',
      end_time: '09:00',
      end_date: '2026-11-18',
    });
    expect(slots[0].available_providers.map((p) => p.id)).toEqual([5]);
  });

  // QUI-1123 r2: a service longer than an hour enters every 30 min (before: 08:00 and
  // 10:00), always inside the provider's schedule — never past 12:00.
  it('QUI-1060 / QUI-1123 r2: un servicio de 2 h que cabe en el día entra cada 30 min dentro del horario', async () => {
    const { service } = buildService({
      product: { service_duration_minutes: 120 },
      storeHours: [{ day_of_week: 1, start_time: '08:00', end_time: '12:00' }],
      providers: ana,
      schedules: [{ provider_id: 5, day_of_week: 1, start_time: '08:00', end_time: '12:00', is_active: true }],
    });
    const slots = await service.getAvailableSlots(10, '2026-11-16', '2026-11-16');
    expect(slots.map((s) => `${s.start_time}-${s.end_time}`)).toEqual([
      '08:00-10:00', '08:30-10:30', '09:00-11:00', '09:30-11:30', '10:00-12:00',
    ]);
    expect(slots.some((s) => s.end_date)).toBe(false);
  });

  describe('QUI-1123 r2 — entrada cada 30 min con profesional (respeta su horario)', () => {
    const MONDAY = '2026-11-16';

    it('un tour de 10 h con profesional de 07:00 a 18:00 solo ofrece entradas que caben en su horario', async () => {
      const { service } = buildService({
        product: { service_duration_minutes: 600 },
        storeHours: [{ day_of_week: 1, start_time: '06:00', end_time: '22:00' }],
        providers: ana,
        schedules: [{ provider_id: 5, day_of_week: 1, start_time: '07:00', end_time: '18:00', is_active: true }],
      });
      const slots = await service.getAvailableSlots(10, MONDAY, MONDAY);
      expect(slots.map((s) => `${s.start_time}-${s.end_time}`)).toEqual(['07:00-17:00', '07:30-17:30', '08:00-18:00']);
      await expect(service.isSlotAvailable(10, MONDAY, '08:30', '18:30', 5)).resolves.toBe(false);
    });

    it('una cita del profesional ocupa las entradas que la cruzan, con su buffer, y 10:15 de develop sigue', async () => {
      const { service } = buildService({
        product: { service_duration_minutes: 120, buffer_minutes: 15 },
        storeHours: [{ day_of_week: 1, start_time: '08:00', end_time: '14:00' }],
        providers: ana,
        schedules: [{ provider_id: 5, day_of_week: 1, start_time: '08:00', end_time: '14:00', is_active: true }],
        bookings: [{ provider_id: 5, date: new Date(`${MONDAY}T00:00:00.000Z`), end_date: null, start_time: '08:00', end_time: '10:00' }],
      });
      const slots = await service.getAvailableSlots(10, MONDAY, MONDAY);
      const free = slots.filter((s) => !s.is_booked).map((s) => s.start_time);
      // 10:00 (a 30 min step entry) would leave no buffer after the 08:00-10:00 booking;
      // 10:15, the entry develop offered (grid 120 + 15), keeps its previous check (QUI-1123 r4).
      expect(free).toEqual(['10:15', '10:30', '11:00', '11:30', '12:00']);
      expect(slots.filter((s) => s.is_booked).map((s) => s.start_time)).toEqual(['08:00', '08:30', '09:00', '09:30', '10:00']);
    });
  });

  // QUI-1168 — proveedor que atiende servicios simultáneos (opt-in en su disponibilidad).
  describe('QUI-1168 — proveedor con servicios simultáneos', () => {
    const MONDAY = '2026-11-16';
    const busyAt8 = [{ provider_id: 5, date: new Date(`${MONDAY}T00:00:00.000Z`), end_date: null, start_time: '08:00', end_time: '10:00' }];
    const build = (providers: any[]) =>
      buildService({
        product: { service_duration_minutes: 120 },
        storeHours: [{ day_of_week: 1, start_time: '08:00', end_time: '12:00' }],
        providers,
        schedules: [{ provider_id: 5, day_of_week: 1, start_time: '08:00', end_time: '12:00', is_active: true }],
        bookings: busyAt8,
      });

    it('encendido: se ofrece a la misma hora aunque ya tenga una cita, y la creación lo acepta', async () => {
      const { service } = build([{ ...ana[0], allows_concurrent_services: true }]);
      const slots = await service.getAvailableSlots(10, MONDAY, MONDAY);
      expect(slots.find((s) => s.start_time === '08:00')).toMatchObject({ is_booked: false, total_available: 1 });
      expect(slots.every((s) => !s.is_booked)).toBe(true);
      await expect(service.isSlotAvailable(10, MONDAY, '08:00', '10:00', 5)).resolves.toBe(true);
    });

    it('encendido: sigue respetando su horario', async () => {
      const { service } = build([{ ...ana[0], allows_concurrent_services: true }]);
      const slots = await service.getAvailableSlots(10, MONDAY, MONDAY);
      expect(slots.map((s) => s.start_time)).toEqual(['08:00', '08:30', '09:00', '09:30', '10:00']);
      await expect(service.isSlotAvailable(10, MONDAY, '11:00', '13:00', 5)).resolves.toBe(false);
    });

    it('apagado (por defecto): se sigue rechazando el cruce (no regresión)', async () => {
      for (const providers of [ana, [{ ...ana[0], allows_concurrent_services: false }]]) {
        const { service } = build(providers);
        const slots = await service.getAvailableSlots(10, MONDAY, MONDAY);
        expect(slots.find((s) => s.start_time === '08:00')).toMatchObject({ is_booked: true, total_available: 0 });
        await expect(service.isSlotAvailable(10, MONDAY, '08:00', '10:00', 5)).resolves.toBe(false);
        await expect(service.isSlotAvailable(10, MONDAY, '10:00', '12:00', 5)).resolves.toBe(true);
      }
    });
  });

  // QUI-1060 (revisión) — servicios de varios días: la creación acepta la salida que
  // ofrece la disponibilidad, las reservas de varios días ya iniciadas ocupan al
  // profesional y un profesional libre deja el horario disponible.
  describe('QUI-1060 — servicios de varios días (revisión)', () => {
    // 2026-11-14 sábado, 2026-11-16 lunes, 2026-11-17 martes, 2026-11-18 miércoles.
    const MON = '2026-11-16';
    const TUE = '2026-11-17';
    const WED = '2026-11-18';
    const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
    const everyDay = (start: string, end: string) =>
      [0, 1, 2, 3, 4, 5, 6].map((d) => ({ day_of_week: d, start_time: start, end_time: end }));
    const anaEveryDay = everyDay('09:00', '18:00').map((r) => ({ ...r, provider_id: 5, is_active: true }));
    const beto = { id: 6, display_name: 'Beto', avatar_url: null };

    /** In-memory `bookings.findMany` that honors the date window of the real query (OR included). */
    const dayOf = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
    const matchesDates = (row: any, cond: any): boolean => {
      if (cond.date) {
        const d = dayOf(row.date);
        if (cond.date.gte && d < dayOf(cond.date.gte)) return false;
        if (cond.date.lte && d > dayOf(cond.date.lte)) return false;
        if (cond.date.lt && !(d < dayOf(cond.date.lt))) return false;
      }
      if (cond.end_date) {
        if (!row.end_date) return false;
        if (cond.end_date.gte && dayOf(row.end_date) < dayOf(cond.end_date.gte)) return false;
      }
      return true;
    };
    const honorDates = (prisma: any, rows: any[]) => {
      prisma.bookings.findMany.mockImplementation(({ where }: any) =>
        Promise.resolve(
          rows.filter((row) => {
            if (typeof where.provider_id === 'number' && row.provider_id !== where.provider_id) return false;
            if (where.provider_id?.in && !where.provider_id.in.includes(row.provider_id)) return false;
            return where.OR ? where.OR.some((c: any) => matchesDates(row, c)) : matchesDates(row, where);
          }),
        ),
      );
    };

    it('P0-3: una reserva de 3 días iniciada antes del rango ocupa al profesional en los días siguientes', async () => {
      const running = { provider_id: 5, date: day(MON), end_date: day('2026-11-19'), start_time: '09:00', end_time: '09:00' };
      const { service, prisma } = buildService({
        product: { service_duration_minutes: 120 },
        storeHours: everyDay('08:00', '18:00'),
        providers: ana,
        schedules: anaEveryDay,
      });
      honorDates(prisma, [running]);
      const slots = await service.getAvailableSlots(10, WED, WED);
      expect(slots.length).toBeGreaterThan(0);
      expect(slots.every((s) => s.is_booked && s.total_available === 0)).toBe(true);
      // The query itself asks for the multi-day bookings that started earlier.
      expect(prisma.bookings.findMany.mock.calls[0][0].where.OR).toEqual(
        expect.arrayContaining([{ date: { lt: day(TUE) }, end_date: { gte: day(TUE) } }]),
      );
    });

    it('P0-3: una reserva que empieza dentro del tramo de la salida multi-día la bloquea', async () => {
      const later = { provider_id: 5, date: day(WED), end_date: null, start_time: '08:00', end_time: '10:00' };
      const { service, prisma } = buildService({
        product: { service_duration_minutes: 2880 },
        storeHours: everyDay('08:00', '18:00'),
        providers: ana,
        schedules: anaEveryDay,
      });
      honorDates(prisma, [later]);
      const slots = await service.getAvailableSlots(10, MON, MON);
      // QUI-1155: every entry (09:00 .. 17:30) runs 48 h and reaches Wednesday 08:00-10:00.
      expect(slots).toHaveLength(18);
      expect(slots[0]).toEqual(
        expect.objectContaining({ date: MON, start_time: '09:00', end_date: WED, is_booked: true, total_available: 0 }),
      );
      expect(slots.every((s) => s.is_booked && s.total_available === 0)).toBe(true);
      await expect(service.getAvailableSlots(10, MON, MON, { include_booked: false })).resolves.toEqual([]);
    });

    it('P1-4: si el primer profesional está ocupado y el segundo libre, el horario queda disponible', async () => {
      const { service } = buildService({
        storeHours: [{ day_of_week: 1, start_time: '08:00', end_time: '18:00' }],
        providers: [...ana, beto],
        schedules: [
          { provider_id: 5, day_of_week: 1, start_time: '08:00', end_time: '10:00', is_active: true },
          { provider_id: 6, day_of_week: 1, start_time: '08:00', end_time: '10:00', is_active: true },
        ],
        bookings: [{ provider_id: 5, date: day(MON), end_date: null, start_time: '08:00', end_time: '09:00' }],
      });
      const slots = await service.getAvailableSlots(10, MON, MON);
      expect(slots.find((s) => s.start_time === '08:00')).toMatchObject({
        is_booked: false,
        total_available: 1,
        available_providers: [{ id: 6, display_name: 'Beto', avatar_url: null }],
      });
      const free = await service.getAvailableSlots(10, MON, MON, { include_booked: false });
      expect(free.find((s) => s.start_time === '08:00')).toBeDefined();
    });

    it('P1-4: lo mismo en la salida multi-día', async () => {
      const { service } = buildService({
        product: { service_duration_minutes: 2880 },
        storeHours: everyDay('08:00', '18:00'),
        providers: [...ana, beto],
        schedules: [...anaEveryDay, ...anaEveryDay.map((r) => ({ ...r, provider_id: 6 }))],
        bookings: [{ provider_id: 5, date: day(TUE), end_date: null, start_time: '10:00', end_time: '11:00' }],
      });
      const [slot] = await service.getAvailableSlots(10, MON, MON);
      expect(slot).toMatchObject({ is_booked: false, total_available: 1 });
      expect(slot.available_providers.map((p) => p.id)).toEqual([6]);
    });

    it('P0-2: la salida multi-día que ofrece la disponibilidad pasa la validación de creación', async () => {
      const { service } = buildService({
        product: { service_duration_minutes: 2880 },
        storeHours: everyDay('08:00', '18:00'),
        providers: ana,
        schedules: anaEveryDay,
      });
      const [slot] = await service.getAvailableSlots(10, MON, MON);
      expect(slot).toMatchObject({ start_time: '09:00', end_time: '09:00', end_date: WED });
      await expect(
        service.isSlotAvailable(10, slot.date, slot.start_time, slot.end_time, 5, undefined, slot.end_date),
      ).resolves.toBe(true);
      // Without a provider chosen ("cualquiera") too.
      await expect(
        service.isSlotAvailable(10, slot.date, slot.start_time, slot.end_time, undefined, undefined, slot.end_date),
      ).resolves.toBe(true);
    });

    it('P0-2: rechaza la salida multi-día si el profesional tiene una reserva en medio o si sale fuera de su jornada', async () => {
      const { service } = buildService({
        product: { service_duration_minutes: 2880 },
        storeHours: everyDay('08:00', '18:00'),
        providers: ana,
        schedules: anaEveryDay,
        bookings: [{ provider_id: 5, date: day(TUE), end_date: null, start_time: '10:00', end_time: '11:00' }],
      });
      await expect(service.isSlotAvailable(10, MON, '09:00', '09:00', 5, undefined, WED)).resolves.toBe(false);
      const free = buildService({
        product: { service_duration_minutes: 2880 },
        storeHours: everyDay('08:00', '18:00'),
        providers: ana,
        schedules: anaEveryDay,
      }).service;
      // 07:00 is before Ana starts (09:00) and before the store opens.
      await expect(free.isSlotAvailable(10, MON, '07:00', '07:00', 5, undefined, WED)).resolves.toBe(false);
      // A short service that runs past the block keeps being rejected (no multi-day relief).
      await expect(free.isSlotAvailable(10, MON, '17:30', '18:30', 5)).resolves.toBe(false);
    });

    it('P0-2: el calendario marca con cupo el día de la salida multi-día (con profesional)', async () => {
      const { service, prisma } = buildService({
        product: { service_duration_minutes: 2880 },
        storeHours: everyDay('08:00', '18:00'),
        providers: ana,
        schedules: anaEveryDay,
      });
      prisma.withoutScope = jest.fn(() => prisma);
      const days = await service.getDayAvailabilityOverview(10, MON, MON);
      // QUI-1155: one entry every 30 min from 09:00 to 17:30.
      expect(days).toEqual([{ date: MON, has_slots: true, slots_count: 18 }]);
    });

    it('QUI-1090 S9: en reserva libre el calendario marca unlimited (cuenta franjas, no cupos)', async () => {
      const { service, prisma } = buildService({
        product: { booking_mode: 'free_booking', service_duration_minutes: 60 },
        storeHours: everyDay('08:00', '10:00'),
      });
      prisma.withoutScope = jest.fn(() => prisma);
      const days = await service.getDayAvailabilityOverview(10, MON, MON);
      expect(days).toEqual([expect.objectContaining({ date: MON, has_slots: true, unlimited: true })]);
    });

    it('QUI-1090 P2-3: reserva libre CON estación no marca unlimited (las estaciones tienen capacidad)', async () => {
      const { service, prisma } = buildService({
        product: { booking_mode: 'free_booking', requires_station: true, service_duration_minutes: 60 },
        storeHours: everyDay('08:00', '10:00'),
      });
      prisma.withoutScope = jest.fn(() => prisma);
      jest
        .spyOn(service, 'getAvailableSlots')
        .mockResolvedValue([{ date: MON, start_time: '08:00', end_time: '09:00', station_id: 3 } as any]);
      const days = await service.getDayAvailabilityOverview(10, MON, MON);
      expect(days).toEqual([{ date: MON, has_slots: true, slots_count: 1 }]);
      expect(days[0]).not.toHaveProperty('unlimited');
    });

    it('QUI-1090 T2: en reserva libre slots_count depende solo del horario (3 reservas no lo cambian; día cerrado sigue cerrado)', async () => {
      // Abierto solo los lunes 08:00–10:00: MON abre, TUE está cerrado por horario.
      const storeHours = [{ day_of_week: 1, start_time: '08:00', end_time: '10:00' }];
      const three = [0, 1, 2].map(() => ({ provider_id: null, date: day(MON), end_date: null, start_time: '08:00', end_time: '09:00' }));
      const overview = async (bookings: any[]) => {
        const { service, prisma } = buildService({
          product: { booking_mode: 'free_booking', service_duration_minutes: 60 },
          storeHours,
          bookings,
        });
        prisma.withoutScope = jest.fn(() => prisma);
        return service.getDayAvailabilityOverview(10, MON, TUE);
      };
      const empty = await overview([]);
      const busy = await overview(three);
      expect(busy).toEqual(empty);
      expect(busy).toEqual([
        // QUI-1123 r3: 08:00, 08:30 and 09:00 (an entry every 30 min).
        { date: MON, has_slots: true, slots_count: 3, unlimited: true },
        { date: TUE, has_slots: false, slots_count: 0, unlimited: true },
      ]);
    });

    it('P2-6: un servicio de exactamente 24 h ofrece su salida y la creación la acepta', async () => {
      const { service } = buildService({
        product: { service_duration_minutes: 1440 },
        storeHours: everyDay('08:00', '18:00'),
        providers: ana,
        schedules: anaEveryDay,
      });
      const slots = await service.getAvailableSlots(10, MON, MON);
      expect(slots).toHaveLength(18); // QUI-1155: 09:00 .. 17:30
      expect(slots[0]).toEqual(
        expect.objectContaining({ date: MON, start_time: '09:00', end_time: '09:00', end_date: TUE, total_available: 1 }),
      );
      expect(slots.every((s) => s.end_date === TUE && s.end_time === s.start_time)).toBe(true);
      await expect(service.isSlotAvailable(10, MON, '09:00', '09:00', 5, undefined, TUE)).resolves.toBe(true);
      await expect(service.isSlotAvailable(10, MON, '09:00', '09:00', 5)).resolves.toBe(true);
    });

    it('P0-2/P0-3 con estación: ofrece la salida multi-día y una reserva de varios días ya iniciada la ocupa', async () => {
      const stationSetup = {
        product: { requires_station: true, booking_mode: 'provider_required', service_duration_minutes: 2880 },
        storeHours: everyDay('08:00', '18:00'),
        providers: ana,
        schedules: anaEveryDay,
        stations: [{ id: 3, name: 'Sala 3', capacity: 1 }],
        stationProviders: [{ station_id: 3, provider_id: 5 }],
        stationSchedules: [0, 1, 2, 3, 4, 5, 6].map((d) => ({ station_id: 3, weekday: d, start_time: '09:00', end_time: '18:00', is_active: true })),
      };
      const { service } = buildService(stationSetup);
      const free = await service.getAvailableSlots(10, MON, MON);
      expect(free).toHaveLength(18); // QUI-1155: 09:00 .. 17:30
      expect(free[0]).toEqual(
        expect.objectContaining({ station_id: 3, date: MON, start_time: '09:00', end_date: WED, total_available: 1, is_booked: false }),
      );

      const busy = buildService(stationSetup);
      honorDates(busy.prisma, [
        { provider_id: 5, date: day('2026-11-14'), end_date: day(TUE), start_time: '09:00', end_time: '12:00' },
      ]);
      const slots = await busy.service.getAvailableSlots(10, MON, MON);
      expect(slots).toHaveLength(18);
      expect(slots.every((s) => s.station_id === 3 && s.is_booked && s.total_available === 0)).toBe(true);
    });

    it('P0-3: el modal de reagendar lista la reserva de varios días en cada día que cubre', async () => {
      const { service, prisma } = buildService({ providers: ana, schedules: anaEveryDay });
      honorDates(prisma, [
        { id: 77, provider_id: 5, date: day(MON), end_date: day('2026-11-19'), start_time: '09:00', end_time: '09:00', status: 'confirmed' },
      ]);
      const days = await service.getProviderDatesWithBookings(5, TUE, WED);
      expect(days.map((d) => [d.date, d.booking_count])).toEqual([[TUE, 1], [WED, 1]]);
    });
  });

  describe('isSlotAvailable', () => {
    const build = () => buildService({ storeHours: nightStore, providers: ana, schedules: nightProvider });

    it('accepts 23:00-01:00 on Friday', async () => {
      await expect(build().service.isSlotAvailable(10, FRIDAY, '23:00', '01:00', 5)).resolves.toBe(true);
    });

    it('accepts 01:00-02:00 on Saturday through the Friday spill (A5)', async () => {
      await expect(build().service.isSlotAvailable(10, SATURDAY, '01:00', '02:00', 5)).resolves.toBe(true);
    });

    it('rejects a slot that runs past the block end', async () => {
      await expect(build().service.isSlotAvailable(10, FRIDAY, '23:00', '04:00', 5)).resolves.toBe(false);
    });

    it('rejects 01:00 Saturday when Friday has only a daytime block', async () => {
      const { service } = buildService({
        storeHours: [{ day_of_week: 5, start_time: '09:00', end_time: '18:00' }, { day_of_week: 6, start_time: '00:00', end_time: '10:00' }],
        providers: ana,
        schedules: [{ provider_id: 5, day_of_week: 5, start_time: '09:00', end_time: '18:00', is_active: true }],
      });
      await expect(service.isSlotAvailable(10, SATURDAY, '01:00', '02:00', 5)).resolves.toBe(false);
    });

    it('rejects when an overnight booking overlaps the slot after midnight', async () => {
      const { service } = buildService({
        storeHours: nightStore,
        providers: ana,
        schedules: nightProvider,
        bookings: [
          { provider_id: 5, date: new Date(`${FRIDAY}T00:00:00.000Z`), end_date: new Date(`${SATURDAY}T00:00:00.000Z`), start_time: '23:00', end_time: '01:00' },
        ],
      });
      await expect(service.isSlotAvailable(10, SATURDAY, '00:00', '01:00', 5)).resolves.toBe(false);
      await expect(service.isSlotAvailable(10, SATURDAY, '01:00', '02:00', 5)).resolves.toBe(true);
    });
  });

  describe('24 h continuas (consecutive 24 h days)', () => {
    // 2026-11-16 is a Monday, 2026-11-17 a Tuesday.
    const MONDAY = '2026-11-16';
    const TUESDAY = '2026-11-17';
    const fullDay = (day: number) => ({ day_of_week: day, start_time: '00:00', end_time: '00:00' });
    const fullDayProvider = (day: number) => ({ provider_id: 5, ...fullDay(day), is_active: true });

    it('offers a slot that starts on Monday and ends on Tuesday, once, dated Monday', async () => {
      const { service } = buildService({
        product: { service_duration_minutes: 50 },
        storeHours: [fullDay(1), fullDay(2)],
        providers: ana,
        schedules: [fullDayProvider(1), fullDayProvider(2)],
      });
      const slots = await service.getAvailableSlots(10, MONDAY, TUESDAY);
      const crossing = slots.filter((s) => s.end_date);
      // QUI-1123 r4: the crossing entry of develop (23:20, grid of 50 min) plus the one of
      // the 30 min step (23:30), each once and dated Monday.
      expect(crossing).toEqual([
        expect.objectContaining({ date: MONDAY, start_time: '23:20', end_time: '00:10', end_date: TUESDAY }),
        expect.objectContaining({ date: MONDAY, start_time: '23:30', end_time: '00:20', end_date: TUESDAY }),
      ]);
      // Tuesday's own grid starts again at 00:00 and its slots are not dated Monday.
      expect(slots.find((s) => s.date === TUESDAY && s.start_time === '00:00')).toBeDefined();
      const keys = slots.map((s) => `${s.date}|${s.start_time}`);
      expect(new Set(keys).size).toBe(keys.length);
    });

    it('keeps the Monday grid inside the day when Tuesday is closed', async () => {
      const { service } = buildService({
        product: { service_duration_minutes: 50 },
        storeHours: [fullDay(1), fullDay(2)],
        providers: ana,
        schedules: [fullDayProvider(1)],
      });
      const slots = await service.getAvailableSlots(10, MONDAY, MONDAY);
      expect(slots.some((s) => s.end_date)).toBe(false);
      // QUI-1123 r3: an entry every 30 min; the last one that ends inside Monday.
      expect(slots[slots.length - 1]).toMatchObject({ start_time: '23:00', end_time: '23:50' });
    });

    it('accepts a 23:00-01:00 booking when the provider works 24 h on both days', async () => {
      const { service } = buildService({
        storeHours: [fullDay(1), fullDay(2)],
        providers: ana,
        schedules: [fullDayProvider(1), fullDayProvider(2)],
      });
      await expect(service.isSlotAvailable(10, MONDAY, '23:00', '01:00', 5)).resolves.toBe(true);
    });

    it('rejects it when the provider does not work Tuesday', async () => {
      const { service } = buildService({
        storeHours: [fullDay(1), fullDay(2)],
        providers: ana,
        schedules: [fullDayProvider(1)],
      });
      await expect(service.isSlotAvailable(10, MONDAY, '23:00', '01:00', 5)).resolves.toBe(false);
    });

    it('rejects it when the provider has a Tuesday 00:30 booking (overlap across midnight)', async () => {
      const { service } = buildService({
        storeHours: [fullDay(1), fullDay(2)],
        providers: ana,
        schedules: [fullDayProvider(1), fullDayProvider(2)],
        bookings: [
          { provider_id: 5, date: new Date(`${TUESDAY}T00:00:00.000Z`), end_date: null, start_time: '00:30', end_time: '01:30' },
        ],
      });
      await expect(service.isSlotAvailable(10, MONDAY, '23:00', '01:00', 5)).resolves.toBe(false);
      await expect(service.isSlotAvailable(10, MONDAY, '22:00', '23:00', 5)).resolves.toBe(true);
    });

    it('joins a 17:00-04:00 night shift with a Tuesday block starting at 04:00', async () => {
      const { service } = buildService({
        storeHours: [
          { day_of_week: 1, start_time: '17:00', end_time: '04:00' },
          { day_of_week: 2, start_time: '04:00', end_time: '12:00' },
        ],
        providers: ana,
        schedules: [
          { provider_id: 5, day_of_week: 1, start_time: '17:00', end_time: '04:00', is_active: true },
          { provider_id: 5, day_of_week: 2, start_time: '04:00', end_time: '12:00', is_active: true },
        ],
      });
      await expect(service.isSlotAvailable(10, TUESDAY, '03:00', '05:00', 5)).resolves.toBe(true);
    });

    it('free booking: a 24 h store offers the crossing slot too', async () => {
      const { service } = buildService({
        product: { booking_mode: 'free_booking', service_duration_minutes: 50 },
        storeHours: [fullDay(1), fullDay(2)],
      });
      const slots = await service.getAvailableSlots(10, MONDAY, MONDAY);
      expect(slots.filter((s) => s.end_date)).toEqual([
        expect.objectContaining({ date: MONDAY, start_time: '23:20', end_time: '00:10', end_date: TUESDAY }),
        expect.objectContaining({ date: MONDAY, start_time: '23:30', end_time: '00:20', end_date: TUESDAY }),
      ]);
    });
  });

  describe('Parte 1 — el prestador trabaja en el horario de la tienda (uses_store_hours)', () => {
    // 2026-11-16 is a Monday, 2026-11-17 a Tuesday.
    const MONDAY = '2026-11-16';
    const TUESDAY = '2026-11-17';
    const fullDay = (day: number) => ({ day_of_week: day, start_time: '00:00', end_time: '00:00' });
    const anaStore = [{ id: 5, store_id: 1, display_name: 'Ana', avatar_url: null, uses_store_hours: true }];
    const anaOwn = [{ id: 5, store_id: 1, display_name: 'Ana', avatar_url: null, uses_store_hours: false }];
    // Saved own rows that must be IGNORED while Ana works the store hours.
    const ownMorning = [{ provider_id: 5, day_of_week: 5, start_time: '08:00', end_time: '12:00', is_active: true }];

    it('inherits the night store 17:00-04:00: Friday slots run past midnight with no own schedule', async () => {
      const { service, prisma } = buildService({
        storeHours: [{ day_of_week: 5, start_time: '17:00', end_time: '04:00' }],
        providers: anaStore,
        schedules: ownMorning,
      });
      const slots = await service.getAvailableSlots(10, FRIDAY, SATURDAY);
      expect(slots[0]).toMatchObject({ date: FRIDAY, start_time: '17:00', end_time: '18:00' });
      // The Friday block spills into Saturday until 04:00 (A5).
      // QUI-1123 r3: an entry every 30 min, the last one ending at 04:00.
      expect(slots.filter((s) => s.date === SATURDAY).map((s) => s.start_time)).toEqual([
        '00:00',
        '00:30',
        '01:00',
        '01:30',
        '02:00',
        '02:30',
        '03:00',
      ]);
      // Nothing from the saved own morning block.
      expect(slots.some((s) => s.start_time === '08:00')).toBe(false);
      expect(prisma.provider_schedules.findMany).not.toHaveBeenCalled();
      await expect(service.isSlotAvailable(10, SATURDAY, '02:00', '03:00', 5)).resolves.toBe(true);
      await expect(service.isSlotAvailable(10, FRIDAY, '09:00', '10:00', 5)).resolves.toBe(false);
    });

    it('inherits a 24 h store: a 23:00-01:00 booking crosses midnight', async () => {
      const { service } = buildService({
        storeHours: [fullDay(1), fullDay(2)],
        providers: anaStore,
      });
      await expect(service.isSlotAvailable(10, MONDAY, '23:00', '01:00', 5)).resolves.toBe(true);
      const slots = await service.getAvailableSlots(10, MONDAY, MONDAY);
      // QUI-1123 r3: an entry every 30 min (48), the last one crossing midnight.
      expect(slots).toHaveLength(48);
      expect(slots[slots.length - 1]).toMatchObject({ start_time: '23:30', end_time: '00:30', end_date: TUESDAY });
    });

    it('own schedule: behaves as before and ignores the store hours beyond its blocks (regression)', async () => {
      const { service, prisma } = buildService({
        storeHours: [{ day_of_week: 5, start_time: '06:00', end_time: '22:00' }],
        providers: anaOwn,
        schedules: ownMorning,
      });
      const slots = await service.getAvailableSlots(10, FRIDAY, FRIDAY);
      // QUI-1123 r3: an entry every 30 min inside the own block.
      expect(slots.map((s) => s.start_time)).toEqual(['08:00', '08:30', '09:00', '09:30', '10:00', '10:30', '11:00']);
      expect(prisma.provider_schedules.findMany).toHaveBeenCalled();
      await expect(service.isSlotAvailable(10, FRIDAY, '15:00', '16:00', 5)).resolves.toBe(false);
    });

    it('a provider exception still blocks the day although it inherits the store hours', async () => {
      const { service, prisma } = buildService({
        storeHours: [{ day_of_week: 5, start_time: '17:00', end_time: '04:00' }],
        providers: anaStore,
      });
      const dayOff = { provider_id: 5, date: new Date(`${FRIDAY}T00:00:00.000Z`), is_unavailable: true };
      prisma.provider_exceptions.findMany.mockResolvedValue([dayOff]);
      prisma.provider_exceptions.findFirst.mockImplementation(({ where }: any) =>
        Promise.resolve(where.date.toISOString().slice(0, 10) === FRIDAY ? dayOff : null),
      );
      await expect(service.getAvailableSlots(10, FRIDAY, FRIDAY)).resolves.toEqual([]);
      await expect(service.isSlotAvailable(10, FRIDAY, '18:00', '19:00', 5)).resolves.toBe(false);
    });

    it('a change of the store hours reaches the inheriting provider without touching it', async () => {
      const { service } = buildService({
        storeHours: [{ day_of_week: 5, start_time: '09:00', end_time: '12:00' }],
        providers: anaStore,
      });
      await expect(service.isSlotAvailable(10, FRIDAY, '18:00', '19:00', 5)).resolves.toBe(false);
      // The store now opens Friday nights: same provider row, new hours.
      const later = new Map([[5, [{ start_time: '17:00', end_time: '04:00' }]]]);
      const hours = (service as any).businessHoursService;
      hours.loadStoreWindows.mockResolvedValue(later);
      hours.loadStoreHours.mockResolvedValue(later);
      await expect(service.isSlotAvailable(10, FRIDAY, '18:00', '19:00', 5)).resolves.toBe(true);
      const slots = await service.getAvailableSlots(10, FRIDAY, FRIDAY);
      expect(slots[0]).toMatchObject({ start_time: '17:00' });
    });
  });

  describe('estaciones sin especialistas (A13)', () => {
    const station = { id: 3, name: 'Cava 3', capacity: 1 };
    const stationNight = [
      { station_id: 3, weekday: 5, start_time: '20:00', end_time: '03:00', is_active: true },
    ];
    const stationProduct = { requires_station: true, booking_mode: 'free_booking' };

    it('gives a cava its own online slots, crossing midnight', async () => {
      const { service } = buildService({
        product: stationProduct,
        storeHours: nightStore,
        stations: [station],
        stationSchedules: stationNight,
      });
      const slots = await service.getAvailableSlots(10, FRIDAY, FRIDAY);
      const late = slots.find((s) => s.start_time === '23:00');
      expect(late).toMatchObject({
        station_id: 3,
        date: FRIDAY,
        end_time: '00:00',
        end_date: SATURDAY,
        total_available: 1,
        available_providers: [],
        is_booked: false,
      });
    });

    it('QUI-1413: a booking being moved keeps its station and its length after the station stopped selling the service', async () => {
      const { service, prisma } = buildService({
        product: { ...stationProduct, service_duration_minutes: 45 },
        storeHours: [{ day_of_week: 5, start_time: '08:00', end_time: '12:00' }],
        stations: [station],
        stationSchedules: [{ station_id: 3, weekday: 5, start_time: '08:00', end_time: '12:00', is_active: true }],
      });
      prisma.service_station_services.findMany.mockResolvedValue([]);
      prisma.service_stations.findMany.mockImplementation(({ where }: any) => Promise.resolve(where.id.in.includes(3) ? [station] : []));
      prisma.service_allocations.findFirst = jest.fn().mockResolvedValue({
        station_id: 3,
        station_terms: { product_id: 10, rules: {}, duration_minutes: 60 },
        booking: { date: new Date(`${FRIDAY}T00:00:00.000Z`), end_date: null, start_time: '08:00', end_time: '10:00', is_open_ended: false },
      });
      const slots = await service.getAvailableSlots(10, FRIDAY, FRIDAY, { exclude_booking_id: 77 });
      expect(slots[0]).toMatchObject({ station_id: 3, start_time: '08:00', end_time: '10:00' });
      // A new booking is not offered there any more.
      await expect(service.getAvailableSlots(10, FRIDAY, FRIDAY)).resolves.toEqual([]);
    });

    it.each([
      ['a required deposit', { deposit_policy: 'required', booking_prepay_mode: 'none' }, true],
      ['a charge to book', { deposit_policy: 'optional', booking_prepay_mode: 'full' }, true],
      ['no online charge', { deposit_policy: 'optional', booking_prepay_mode: 'none' }, false],
    ])('tells the online booking whether the station charges to book (%s)', async (_label, rules, charges) => {
      const { service } = buildService({
        product: stationProduct,
        storeHours: nightStore,
        stations: [{ ...station, ...rules }],
        stationSchedules: stationNight,
      });
      const slots = await service.getAvailableSlots(10, FRIDAY, FRIDAY);
      expect(slots.find((s) => s.start_time === '23:00')?.charges_online).toBe(charges);
    });

    it.each([
      ['its own service without a charge', {}, true],
      ['its own service with a charge to book', { booking_prepay_mode: 'partial' }, undefined],
      ['another service it offers', { booking_product_id: 77 }, undefined],
      ['a station that stopped being booked', { is_bookable: false }, undefined],
    ])('QUI-1413: tells the online booking what is booked without the checkout (%s)', async (_label, rules, paysAtStore) => {
      const { service } = buildService({
        product: stationProduct,
        storeHours: nightStore,
        stations: [{ ...station, is_bookable: true, booking_product_id: 10, deposit_policy: 'none', booking_prepay_mode: 'none', ...rules }],
        stationSchedules: stationNight,
      });
      const slots = await service.getAvailableSlots(10, FRIDAY, FRIDAY);
      expect(slots.find((s) => s.start_time === '23:00')?.pays_at_store).toBe(paysAtStore);
    });

    it('marks a slot busy from the station allocation and drops it when include_booked is false', async () => {
      const allocation = {
        station_id: 3,
        provider_id: null,
        start_at: new Date('2026-11-14T04:00:00.000Z'), // 23:00 Bogota Friday
        end_at: new Date('2026-11-14T05:00:00.000Z'),
      };
      const { service } = buildService({
        product: stationProduct,
        storeHours: nightStore,
        stations: [station],
        stationSchedules: stationNight,
        allocations: [allocation],
      });
      const all = await service.getAvailableSlots(10, FRIDAY, FRIDAY);
      expect(all.find((s) => s.start_time === '23:00')).toMatchObject({ is_booked: true, total_available: 0 });
      const free = await service.getAvailableSlots(10, FRIDAY, FRIDAY, { include_booked: false });
      expect(free.find((s) => s.start_time === '23:00')).toBeUndefined();
    });

    it('QUI-1123 r2/r4: a 2 h service keeps 10:15, enters every 30 min and keeps its buffer before a station allocation', async () => {
      const { service } = buildService({
        product: { ...stationProduct, service_duration_minutes: 120, buffer_minutes: 15 },
        storeHours: [{ day_of_week: 5, start_time: '08:00', end_time: '14:00' }],
        stations: [station],
        stationSchedules: [{ station_id: 3, weekday: 5, start_time: '08:00', end_time: '14:00', is_active: true }],
        // 11:00-13:15 Bogota (UTC-5), buffer included.
        allocations: [{ station_id: 3, provider_id: null, start_at: new Date('2026-11-13T16:00:00.000Z'), end_at: new Date('2026-11-13T18:15:00.000Z') }],
      });
      const slots = await service.getAvailableSlots(10, FRIDAY, FRIDAY);
      // 12:00 is not offered: 12:00-14:00 + 15 of buffer ends 14:15, past the station (P1-2).
      expect(slots.map((s) => s.start_time)).toEqual(['08:00', '08:30', '09:00', '09:30', '10:00', '10:15', '10:30', '11:00', '11:30']);
      // 09:00-11:00 would leave no buffer before the 11:00 allocation.
      expect(slots.filter((s) => !s.is_booked).map((s) => s.start_time)).toEqual(['08:00', '08:30']);
    });

    // QUI-1123 r4 P1-2: availability requires what ServiceAllocationCoordinator requires:
    // `duration + buffer` inside the station (and provider) window.
    describe('QUI-1123 r4 P1-2 — the last entry leaves room for the buffer', () => {
      const fridayStation = [{ station_id: 3, weekday: 5, start_time: '08:00', end_time: '14:00', is_active: true }];
      const starts = (slots: Array<{ start_time: string }>) => slots.map((s) => s.start_time);

      it('station 08:00-14:00, service 120 + 15: never offers 12:00; keeps 08:00 and 10:15 of develop', async () => {
        const { service } = buildService({
          product: { ...stationProduct, service_duration_minutes: 120, buffer_minutes: 15 },
          storeHours: [{ day_of_week: 5, start_time: '08:00', end_time: '14:00' }],
          stations: [station],
          stationSchedules: fridayStation,
        });
        const offered = starts(await service.getAvailableSlots(10, FRIDAY, FRIDAY));
        expect(offered).not.toContain('12:00');
        expect(offered).toEqual(expect.arrayContaining(['08:00', '10:15']));
        expect(offered[offered.length - 1]).toBe('11:30'); // 11:30-13:30 + 15 = 13:45
      });

      it('station with a professional (both 08:00-14:00): same rule, 12:00 is not offered', async () => {
        const { service } = buildService({
          product: { requires_station: true, booking_mode: 'provider_required', service_duration_minutes: 120, buffer_minutes: 15 },
          storeHours: [{ day_of_week: 5, start_time: '08:00', end_time: '14:00' }],
          stations: [station],
          stationSchedules: fridayStation,
          providers: ana,
          stationProviders: [{ station_id: 3, provider_id: 5 }],
          schedules: [{ provider_id: 5, day_of_week: 5, start_time: '08:00', end_time: '14:00', is_active: true }],
        });
        const offered = starts(await service.getAvailableSlots(10, FRIDAY, FRIDAY));
        expect(offered).not.toContain('12:00');
        expect(offered).toEqual(expect.arrayContaining(['08:00', '10:15', '11:30']));
      });

      it('without buffer the last entry still ends at the closing time (unchanged)', async () => {
        const { service } = buildService({
          product: { ...stationProduct, service_duration_minutes: 120 },
          storeHours: [{ day_of_week: 5, start_time: '08:00', end_time: '14:00' }],
          stations: [station],
          stationSchedules: fridayStation,
        });
        const offered = starts(await service.getAvailableSlots(10, FRIDAY, FRIDAY));
        expect(offered[offered.length - 1]).toBe('12:00');
      });
    });

    it('opens a weekend cava when the store hours cover it, even with the Mon-Fri working_days default', async () => {
      const { service, prisma } = buildService({
        product: stationProduct,
        storeHours: [{ day_of_week: 6, start_time: '18:00', end_time: '03:00' }],
        stations: [station],
        stationSchedules: [{ station_id: 3, weekday: 6, start_time: '20:00', end_time: '03:00', is_active: true }],
      });
      prisma.store_settings.findUnique.mockResolvedValue({ settings: { availability: { working_days: [1, 2, 3, 4, 5] } } });
      const slots = await service.getAvailableSlots(10, SATURDAY, SATURDAY);
      expect(slots.find((s) => s.start_time === '22:00')).toMatchObject({ station_id: 3, date: SATURDAY, total_available: 1 });
    });

    describe('el horario propio de la estación manda (S8, D2)', () => {
      const SUNDAY = '2026-11-15';
      // Store closes Saturday 23:59; the station is open Saturday 22:00 -> Sunday 02:00.
      const storeSat = [{ day_of_week: 6, start_time: '08:00', end_time: '23:59' }];
      const stationSat = [{ station_id: 3, weekday: 6, start_time: '22:00', end_time: '02:00', is_active: true }];

      it('offers the Saturday late and the Sunday 00:00-02:00 slots although the store closes 23:59', async () => {
        const { service } = buildService({
          product: stationProduct,
          storeHours: storeSat,
          stations: [station],
          stationSchedules: stationSat,
        });
        const slots = await service.getAvailableSlots(10, SATURDAY, SUNDAY);
        const key = (s: any) => `${s.date} ${s.start_time}-${s.end_time}`;
        // QUI-1123 r3: an entry every 30 min.
        expect(slots.map(key)).toEqual([
          `${SATURDAY} 22:00-23:00`,
          `${SATURDAY} 22:30-23:30`,
          `${SATURDAY} 23:00-00:00`,
          `${SATURDAY} 23:30-00:30`,
          `${SUNDAY} 00:00-01:00`,
          `${SUNDAY} 00:30-01:30`,
          `${SUNDAY} 01:00-02:00`,
        ]);
        expect(slots.find((s) => s.start_time === '23:00')).toMatchObject({ end_date: SUNDAY, total_available: 1 });
      });

      it('the Sunday-only query still gets the spill of the Saturday schedule', async () => {
        const { service } = buildService({
          product: stationProduct,
          storeHours: storeSat,
          stations: [station],
          stationSchedules: stationSat,
        });
        const slots = await service.getAvailableSlots(10, SUNDAY, SUNDAY);
        expect(slots.map((s) => s.start_time)).toEqual(['00:00', '00:30', '01:00']);
      });

      it('a station without its own schedule offers nothing outside what its rows allow (unchanged)', async () => {
        const { service } = buildService({
          product: stationProduct,
          storeHours: storeSat,
          stations: [station],
          stationSchedules: [],
        });
        await expect(service.getAvailableSlots(10, SATURDAY, SUNDAY)).resolves.toEqual([]);
      });

      it('station exceptions still subtract', async () => {
        const { service, prisma } = buildService({
          product: stationProduct,
          storeHours: storeSat,
          stations: [station],
          stationSchedules: stationSat,
        });
        prisma.service_station_exceptions.findMany.mockResolvedValue([
          { station_id: 3, start_at: new Date('2026-11-15T05:00:00.000Z'), end_at: new Date('2026-11-15T06:00:00.000Z') }, // Sunday 00:00-01:00 Bogota
        ]);
        const slots = await service.getAvailableSlots(10, SATURDAY, SUNDAY);
        // 23:30, 00:00 and 00:30 cross the exception (QUI-1123 r3: an entry every 30 min).
        expect(slots.map((s) => s.start_time)).toEqual(['22:00', '22:30', '23:00', '01:00']);
      });

      it('a normal daytime grid stays inside the station hours (QUI-1123 r3: every 30 min)', async () => {
        const { service } = buildService({
          product: stationProduct,
          storeHours: storeSat,
          stations: [station],
          stationSchedules: [{ station_id: 3, weekday: 6, start_time: '09:00', end_time: '11:00', is_active: true }],
        });
        const slots = await service.getAvailableSlots(10, SATURDAY, SATURDAY);
        expect(slots.map((s) => s.start_time)).toEqual(['09:00', '09:30', '10:00']);
      });

      it('chains consecutive 24 h station days across midnight without duplicating the next day', async () => {
        const station24h = [
          { station_id: 3, weekday: 6, start_time: '00:00', end_time: '00:00', is_active: true },
          { station_id: 3, weekday: 0, start_time: '00:00', end_time: '00:00', is_active: true },
        ];
        const store24h = [
          { day_of_week: 6, start_time: '00:00', end_time: '00:00' },
          { day_of_week: 0, start_time: '00:00', end_time: '00:00' },
        ];
        const { service } = buildService({
          product: { ...stationProduct, service_duration_minutes: 120, buffer_minutes: 15 },
          storeHours: store24h,
          stations: [station],
          stationSchedules: station24h,
        });
        const slots = await service.getAvailableSlots(10, SATURDAY, SUNDAY);
        const crossing = slots.find((s) => s.date === SATURDAY && s.start_time === '22:30');
        expect(crossing).toMatchObject({
          station_id: 3,
          date: SATURDAY,
          start_time: '22:30',
          end_time: '00:30',
          end_date: SUNDAY,
          total_available: 1,
        });
        // No slot on Sunday should be duplicated by Saturday's chained window.
        const sundayStarts = slots.filter((s) => s.date === SUNDAY).map((s) => s.start_time);
        expect(sundayStarts[0]).toBe('00:00');
        expect(new Set(sundayStarts).size).toBe(sundayStarts.length);
      });

      it('chains consecutive 24 h station+provider days and respects next-day provider unavailability', async () => {
        const station24h = [
          { station_id: 3, weekday: 6, start_time: '00:00', end_time: '00:00', is_active: true },
          { station_id: 3, weekday: 0, start_time: '00:00', end_time: '00:00', is_active: true },
        ];
        const store24h = [
          { day_of_week: 6, start_time: '00:00', end_time: '00:00' },
          { day_of_week: 0, start_time: '00:00', end_time: '00:00' },
        ];
        const provider24h = [
          { provider_id: 1, day_of_week: 6, start_time: '00:00', end_time: '00:00', is_active: true },
          { provider_id: 1, day_of_week: 0, start_time: '00:00', end_time: '00:00', is_active: true },
        ];
        const { service } = buildService({
          product: { requires_station: true, booking_mode: 'provider_required', service_duration_minutes: 120, buffer_minutes: 15 },
          storeHours: store24h,
          stations: [station],
          stationProviders: [{ station_id: 3, provider_id: 1 }],
          stationSchedules: station24h,
          providers: [{ id: 1, display_name: 'Ana', avatar_url: null }],
          schedules: provider24h,
        });
        const slots = await service.getAvailableSlots(10, SATURDAY, SATURDAY);
        expect(slots.find((s) => s.date === SATURDAY && s.start_time === '22:30')).toMatchObject({
          station_id: 3,
          end_time: '00:30',
          end_date: SUNDAY,
          total_available: 1,
        });

        // If the provider is unavailable on Sunday, Saturday 22:30-00:30 must not be offered.
        const blocked = buildService({
          product: { requires_station: true, booking_mode: 'provider_required', service_duration_minutes: 120, buffer_minutes: 15 },
          storeHours: store24h,
          stations: [station],
          stationProviders: [{ station_id: 3, provider_id: 1 }],
          stationSchedules: station24h,
          providers: [{ id: 1, display_name: 'Ana', avatar_url: null }],
          schedules: provider24h,
        });
        blocked.prisma.provider_exceptions.findMany.mockResolvedValue([
          { provider_id: 1, date: new Date(`${SUNDAY}T00:00:00.000Z`), is_unavailable: true },
        ]);
        const blockedSlots = await blocked.service.getAvailableSlots(10, SATURDAY, SATURDAY);
        expect(blockedSlots.find((s) => s.start_time === '22:30')).toBeUndefined();
      });
    });

    it('lets the station own schedule govern even when the store never configured its hours (D2)', async () => {
      const { service, prisma } = buildService({
        product: stationProduct,
        storeHours: [],
        stations: [station],
        stationSchedules: [{ station_id: 3, weekday: 6, start_time: '08:00', end_time: '12:00', is_active: true }],
      });
      prisma.store_settings.findUnique.mockResolvedValue({ settings: { availability: { working_days: [1, 2, 3, 4, 5] } } });
      const slots = await service.getAvailableSlots(10, SATURDAY, SATURDAY);
      expect(slots.length).toBeGreaterThan(0);
      expect(slots[0].start_time).toBe('08:00');
      expect(slots.every((s) => s.start_time >= '08:00' && s.start_time < '12:00')).toBe(true);
    });

    it('S11: a free_booking station WITH linked providers still emits provider-less slots', async () => {
      const { service } = buildService({
        product: stationProduct,
        storeHours: nightStore,
        stations: [station],
        stationSchedules: stationNight,
        providers: ana,
        stationProviders: [{ station_id: 3, provider_id: 5 }],
        schedules: [],
      });
      const slots = await service.getAvailableSlots(10, FRIDAY, FRIDAY);
      expect(slots.find((s) => s.start_time === '23:00')).toMatchObject({
        station_id: 3,
        total_available: 1,
        available_providers: [],
        is_booked: false,
      });
    });

    it('S11: a free_booking station with providers still lists the available professionals alongside', async () => {
      const { service } = buildService({
        product: stationProduct,
        storeHours: nightStore,
        stations: [station],
        stationSchedules: stationNight,
        providers: ana,
        stationProviders: [{ station_id: 3, provider_id: 5 }],
        schedules: nightProvider,
      });
      const slots = await service.getAvailableSlots(10, FRIDAY, FRIDAY);
      expect(slots.find((s) => s.start_time === '23:00')).toMatchObject({
        station_id: 3,
        total_available: 1,
        available_providers: [{ id: 5, display_name: 'Ana', avatar_url: null }],
      });
    });

    it('S11: a free_booking station with providers keeps its provider slots when a provider is chosen', async () => {
      const { service } = buildService({
        product: stationProduct,
        storeHours: nightStore,
        stations: [station],
        stationSchedules: stationNight,
        providers: ana,
        stationProviders: [{ station_id: 3, provider_id: 5 }],
        schedules: nightProvider,
      });
      const slots = await service.getAvailableSlots(10, FRIDAY, FRIDAY, { provider_id: 5 });
      expect(slots.find((s) => s.start_time === '23:00')).toMatchObject({
        station_id: 3,
        total_available: 1,
        available_providers: [{ id: 5, display_name: 'Ana', avatar_url: null }],
      });
    });

    it('S11: provider_required with a station that has providers emits only provider slots (unchanged)', async () => {
      const { service } = buildService({
        product: { requires_station: true, booking_mode: 'provider_required' },
        storeHours: nightStore,
        stations: [station],
        stationSchedules: stationNight,
        providers: ana,
        stationProviders: [{ station_id: 3, provider_id: 5 }],
        schedules: nightProvider,
      });
      const slots = await service.getAvailableSlots(10, FRIDAY, FRIDAY);
      const late = slots.find((s) => s.start_time === '23:00');
      expect(late?.available_providers).toEqual([{ id: 5, display_name: 'Ana', avatar_url: null }]);
    });

    describe('S10: online booking with the provider preferred station', () => {
      const cava4 = { id: 4, name: 'Cava 4', capacity: 1 };
      const twoStationsNight = [
        ...stationNight,
        { station_id: 4, weekday: 5, start_time: '20:00', end_time: '03:00', is_active: true },
      ];
      const anaPrefers4 = [{ id: 5, display_name: 'Ana', avatar_url: null, default_station_id: 4 }];
      const linked = [
        { station_id: 3, provider_id: 5 },
        { station_id: 4, provider_id: 5 },
      ];
      const build = (allocations: any[] = [], providers: any[] = anaPrefers4) =>
        buildService({
          product: { requires_station: true, booking_mode: 'provider_required' },
          storeHours: nightStore,
          stations: [station, cava4],
          stationSchedules: twoStationsNight,
          providers,
          stationProviders: linked,
          schedules: nightProvider,
          allocations,
        });
      const at2300 = (slots: Array<{ start_time: string; station_id?: number }>) =>
        slots.filter((s) => s.start_time === '23:00').map((s) => s.station_id);

      it('offers only the preferred station when the provider is chosen and it is free', async () => {
        const { service } = build();
        const slots = await service.getAvailableSlots(10, FRIDAY, FRIDAY, { provider_id: 5, prefer_provider_station: true });
        expect(at2300(slots)).toEqual([4]);
      });

      it('falls back to every compatible station when the preferred one is busy', async () => {
        const busy4 = {
          station_id: 4,
          provider_id: null,
          start_at: new Date('2026-11-14T04:00:00.000Z'), // 23:00 Bogota Friday
          end_at: new Date('2026-11-14T05:00:00.000Z'),
        };
        const { service } = build([busy4]);
        const slots = await service.getAvailableSlots(10, FRIDAY, FRIDAY, { provider_id: 5, prefer_provider_station: true });
        expect(at2300(slots)).toEqual([3, 4]);
        expect(slots.find((s) => s.start_time === '23:00' && s.station_id === 3)).toMatchObject({ is_booked: false });
      });

      it('keeps every station when the provider has no preferred station', async () => {
        const { service } = build([], ana);
        const slots = await service.getAvailableSlots(10, FRIDAY, FRIDAY, { provider_id: 5, prefer_provider_station: true });
        expect(at2300(slots)).toEqual([3, 4]);
      });

      // QUI-1168: the provider busy in station 3 at 23:00 still serves station 4 when it
      // attends simultaneous services; station 3 stays taken (its capacity).
      it('QUI-1168: a provider with simultaneous services stays free in another station, the busy station stays taken', async () => {
        const inStation3 = {
          station_id: 3,
          provider_id: 5,
          start_at: new Date('2026-11-14T04:00:00.000Z'), // 23:00 Bogota Friday
          end_at: new Date('2026-11-14T05:00:00.000Z'),
        };
        const at2300Busy = (slots: AvailabilitySlot[]) =>
          slots.filter((s) => s.start_time === '23:00').map((s) => [s.station_id, s.is_booked]);

        const concurrent = await build([inStation3], [{ ...ana[0], allows_concurrent_services: true }])
          .service.getAvailableSlots(10, FRIDAY, FRIDAY, { provider_id: 5 });
        expect(at2300Busy(concurrent)).toEqual([[3, true], [4, false]]);

        const exclusive = await build([inStation3], ana).service.getAvailableSlots(10, FRIDAY, FRIDAY, { provider_id: 5 });
        expect(at2300Busy(exclusive)).toEqual([[3, true], [4, true]]);
      });

      it('keeps every station without the option (admin agenda stays editable)', async () => {
        const { service } = build();
        const slots = await service.getAvailableSlots(10, FRIDAY, FRIDAY, { provider_id: 5 });
        expect(at2300(slots)).toEqual([3, 4]);
      });
    });

    it('S11: a bookable service with no provider and no station keeps offering slots', async () => {
      const { service } = buildService({
        product: { requires_station: false, booking_mode: 'free_booking' },
        storeHours: [{ day_of_week: 1, start_time: '08:00', end_time: '10:00' }],
      });
      const slots = await service.getAvailableSlots(10, '2026-11-16', '2026-11-16');
      // QUI-1123 r3: an entry every 30 min.
      expect(slots.map((s) => s.start_time)).toEqual(['08:00', '08:30', '09:00']);
      expect(slots.every((s) => s.available_providers.length === 0 && !s.station_id)).toBe(true);
    });

    it('still returns [] for a station without providers when the service requires a provider', async () => {
      const { service } = buildService({
        product: { requires_station: true, booking_mode: 'provider_required' },
        storeHours: nightStore,
        stations: [station],
        stationSchedules: stationNight,
      });
      await expect(service.getAvailableSlots(10, FRIDAY, FRIDAY)).resolves.toEqual([]);
    });
  });
});

describe('AvailabilityService.getProviderDatesWithBookings — cross-tenant isolation (QUI-1038)', () => {
  const CALLER_STORE_ID = 70;
  const OTHER_STORE_ID = 67;

  afterEach(() => jest.restoreAllMocks());

  function build() {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: CALLER_STORE_ID,
      organization_id: 1,
    } as any);

    const storeProviders = [
      { id: 3, store_id: OTHER_STORE_ID, uses_store_hours: false },
      { id: 8, store_id: CALLER_STORE_ID, uses_store_hours: false },
    ];
    const prisma: any = {
      service_providers: {
        findFirst: jest.fn(({ where }) =>
          Promise.resolve(
            storeProviders.find(
              (p) =>
                p.id === where.id &&
                (where.store_id === undefined || p.store_id === where.store_id),
            ) ?? null,
          ),
        ),
        findMany: jest.fn(({ where }) =>
          Promise.resolve(
            storeProviders.filter(
              (p) => (where?.id?.in ?? []).includes(p.id) && p.store_id === CALLER_STORE_ID,
            ),
          ),
        ),
      },
      provider_schedules: {
        findMany: jest.fn().mockResolvedValue([
          { provider_id: 8, day_of_week: 5, block_order: 0, start_time: '09:00', end_time: '17:00', is_active: true },
        ]),
      },
      provider_exceptions: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      bookings: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const hours = withProviderBlocks({ loadStoreWindows: jest.fn().mockResolvedValue(new Map()) }, prisma);
    const providersService = new ProvidersService(prisma, hours);
    const service = new AvailabilityService(prisma, hours, providersService);
    return { service, prisma };
  }

  it('rejects with 404 when provider belongs to another store and never reads schedules, exceptions or bookings', async () => {
    const { service, prisma } = build();

    await expect(
      service.getProviderDatesWithBookings(3, '2026-11-13', '2026-11-13'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.provider_schedules.findMany).not.toHaveBeenCalled();
    expect(prisma.provider_exceptions.findMany).not.toHaveBeenCalled();
    expect(prisma.bookings.findMany).not.toHaveBeenCalled();
  });

  it('returns the dates normally when provider belongs to the same store', async () => {
    const { service } = build();

    const dates = await service.getProviderDatesWithBookings(8, '2026-11-13', '2026-11-13');
    expect(dates).toEqual([
      {
        date: '2026-11-13',
        day_of_week: 5,
        has_schedule: true,
        booking_count: 0,
        bookings: [],
      },
    ]);
  });
});

// QUI-1155 — tours client: long services (12 h or more) get an entry every
// 30 min. 2027-01-09 is a Saturday, 2027-01-10 a Sunday.
describe('AvailabilityService — servicios largos (QUI-1155, QUI-1123)', () => {
  const SAT = '2027-01-09';
  const SUN = '2027-01-10';
  const MON = '2027-01-11';
  const TUE = '2027-01-12';
  const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
  const ana = [{ id: 5, display_name: 'Ana', avatar_url: null }];
  const everyDay = (start: string, end: string, days = [0, 1, 2, 3, 4, 5, 6]) =>
    days.map((d) => ({ day_of_week: d, start_time: start, end_time: end }));

  function buildService(opts: {
    product?: any;
    storeHours?: Array<{ day_of_week: number; start_time: string; end_time: string }>;
    providers?: any[];
    schedules?: any[];
    bookings?: any[];
    stations?: any[];
    stationProviders?: Array<{ station_id: number; provider_id: number }>;
    stationSchedules?: any[];
    allocations?: any[];
  }) {
    const hours = new Map<number, Array<{ start_time: string; end_time: string }>>();
    for (const r of opts.storeHours ?? []) {
      const list = hours.get(r.day_of_week) ?? [];
      list.push({ start_time: r.start_time, end_time: r.end_time });
      hours.set(r.day_of_week, list);
    }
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
    const prisma: any = {
      products: { findFirst: jest.fn().mockResolvedValue(product) },
      product_variants: { findFirst: jest.fn().mockResolvedValue(null) },
      service_providers: {
        findMany: jest.fn().mockResolvedValue(opts.providers ?? []),
        findFirst: jest.fn(async ({ where }: any) => {
          const found = (opts.providers ?? []).find((p: any) => p.id === where?.id);
          return found ? { id: found.id, store_id: 1, uses_store_hours: false } : null;
        }),
      },
      provider_schedules: { findMany: jest.fn().mockResolvedValue(opts.schedules ?? []) },
      provider_exceptions: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
      bookings: { findMany: jest.fn().mockResolvedValue(opts.bookings ?? []), count: jest.fn() },
      provider_services: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      // Every store persists the Mon-Fri default (no UI edits it).
      store_settings: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue({ settings: { availability: { working_days: [1, 2, 3, 4, 5] } } }),
      },
      service_station_services: {
        findMany: jest.fn().mockResolvedValue((opts.stations ?? []).map((s) => ({ station_id: s.id }))),
      },
      service_stations: { findMany: jest.fn().mockResolvedValue(opts.stations ?? []) },
      service_station_providers: { findMany: jest.fn().mockResolvedValue(opts.stationProviders ?? []) },
      service_station_schedules: { findMany: jest.fn().mockResolvedValue(opts.stationSchedules ?? []) },
      service_station_exceptions: { findMany: jest.fn().mockResolvedValue([]) },
      service_allocations: { findMany: jest.fn().mockResolvedValue(opts.allocations ?? []), findFirst: jest.fn().mockResolvedValue(null) },
    };
    const hoursService = withProviderBlocks(businessHoursService, prisma);
    return { service: new AvailabilityService(prisma, hoursService, new ProvidersService(prisma, hoursService)), prisma };
  }

  describe('QUI-1155 — servicio de 12 horas', () => {
    const twelve = { service_duration_minutes: 720 };

    it('ofrece entradas cada 30 min (7:00, 7:30, 8:00 …) y cada una ocupa 12 h', async () => {
      const { service } = buildService({
        product: { ...twelve, booking_mode: 'free_booking' },
        storeHours: everyDay('07:00', '19:00'),
      });
      const slots = await service.getAvailableSlots(10, MON, MON);
      expect(slots.slice(0, 3).map((s) => s.start_time)).toEqual(['07:00', '07:30', '08:00']);
      expect(slots).toHaveLength(24); // 07:00 .. 18:30
      expect(slots[0]).toMatchObject({ start_time: '07:00', end_time: '19:00' });
      expect(slots[0].end_date).toBeUndefined();
      // Entering at 3:00 p. m. occupies the agenda until 3:00 a. m. of the next day.
      expect(slots.find((s) => s.start_time === '15:00')).toMatchObject({ date: MON, end_time: '03:00', end_date: TUE });
    });

    it('con profesional: la entrada de las 15:00 queda ocupada si tiene una reserva a la 01:00 del día siguiente', async () => {
      const { service } = buildService({
        product: twelve,
        storeHours: everyDay('07:00', '19:00'),
        providers: ana,
        schedules: everyDay('07:00', '19:00').map((r) => ({ ...r, provider_id: 5, is_active: true })),
        bookings: [{ provider_id: 5, date: day(SUN), end_date: null, start_time: '01:00', end_time: '02:00' }],
      });
      const slots = await service.getAvailableSlots(10, SAT, SAT);
      const at = (start: string) => slots.find((s) => s.date === SAT && s.start_time === start);
      expect(at('07:00')).toMatchObject({ is_booked: false, total_available: 1, end_time: '19:00' });
      expect(at('13:00')).toMatchObject({ is_booked: false, end_time: '01:00', end_date: SUN });
      expect(at('15:00')).toMatchObject({ is_booked: true, total_available: 0, end_time: '03:00', end_date: SUN });
      // Creation accepts what availability offers and rejects the overlap.
      await expect(service.isSlotAvailable(10, SAT, '13:00', '01:00', 5, undefined, SUN)).resolves.toBe(true);
      await expect(service.isSlotAvailable(10, SAT, '15:00', '03:00', 5, undefined, SUN)).resolves.toBe(false);
      // The entry must still start inside the provider's hours.
      await expect(service.isSlotAvailable(10, SAT, '19:30', '07:30', 5, undefined, SUN)).resolves.toBe(false);
    });

    describe('PR #1667 r3 P1-B: profesional de «24 horas» y de turno nocturno', () => {
      const providerHours = (rows: Array<{ day_of_week: number; start_time: string; end_time: string }>) =>
        rows.map((r) => ({ ...r, provider_id: 5, is_active: true }));

      it('«24 horas» (00:00–00:00): ofrece las entradas de la tienda y acepta las 15:00 hasta las 03:00', async () => {
        const { service } = buildService({
          product: twelve,
          storeHours: everyDay('07:00', '22:00'),
          providers: ana,
          schedules: providerHours(everyDay('00:00', '00:00')),
        });
        const starts = (await service.getAvailableSlots(10, SAT, SAT)).filter((s) => s.date === SAT).map((s) => s.start_time);
        expect(starts[0]).toBe('07:00');
        expect(starts[starts.length - 1]).toBe('21:30');
        expect(starts).toContain('15:00');
        await expect(service.isSlotAvailable(10, SAT, '15:00', '03:00', 5, undefined, SUN)).resolves.toBe(true);
      });

      it('«24 horas» en tienda y profesional: entradas desde las 00:00 del día', async () => {
        const { service } = buildService({
          product: twelve,
          storeHours: everyDay('00:00', '00:00'),
          providers: ana,
          schedules: providerHours(everyDay('00:00', '00:00')),
        });
        const starts = (await service.getAvailableSlots(10, SAT, SAT)).filter((s) => s.date === SAT).map((s) => s.start_time);
        expect(starts).toHaveLength(48); // 00:00 .. 23:30
        expect(starts[0]).toBe('00:00');
        await expect(service.isSlotAvailable(10, SAT, '00:00', '12:00', 5)).resolves.toBe(true);
      });

      it('turno nocturno del viernes 18:00–06:00: el sábado ofrece y acepta las entradas después de medianoche', async () => {
        const { service } = buildService({
          product: twelve,
          storeHours: everyDay('00:00', '00:00'),
          providers: ana,
          schedules: providerHours([{ day_of_week: 5, start_time: '18:00', end_time: '06:00' }]),
        });
        const starts = (await service.getAvailableSlots(10, SAT, SAT)).filter((s) => s.date === SAT).map((s) => s.start_time);
        expect(starts[0]).toBe('00:00');
        expect(starts[starts.length - 1]).toBe('05:30');
        await expect(service.isSlotAvailable(10, SAT, '02:00', '14:00', 5)).resolves.toBe(true);
        // After 06:00 the provider no longer works on Saturday.
        await expect(service.isSlotAvailable(10, SAT, '07:00', '19:00', 5)).resolves.toBe(false);
      });
    });

    it('con estación: entradas cada 30 min y la estación ocupada bloquea el tramo completo', async () => {
      const stationHours = [0, 1, 2, 3, 4, 5, 6].map((d) => ({ station_id: 3, weekday: d, start_time: '07:00', end_time: '19:00', is_active: true }));
      const setup = {
        product: { ...twelve, requires_station: true },
        storeHours: everyDay('07:00', '19:00'),
        providers: ana,
        schedules: everyDay('07:00', '19:00').map((r) => ({ ...r, provider_id: 5, is_active: true })),
        stations: [{ id: 3, name: 'Bus 3', capacity: 1 }],
        stationProviders: [{ station_id: 3, provider_id: 5 }],
        stationSchedules: stationHours,
      };
      const free = await buildService(setup).service.getAvailableSlots(10, SAT, SAT);
      expect(free.slice(0, 2).map((s) => s.start_time)).toEqual(['07:00', '07:30']);
      expect(free.find((s) => s.start_time === '15:00')).toMatchObject({ end_time: '03:00', end_date: SUN, is_booked: false });

      const busy = await buildService({
        ...setup,
        // The station is taken Sunday 01:00-02:00 (Bogota = UTC-5 → 06:00-07:00 UTC).
        allocations: [{ station_id: 3, provider_id: null, start_at: new Date(`${SUN}T06:00:00.000Z`), end_at: new Date(`${SUN}T07:00:00.000Z`) }],
      }).service.getAvailableSlots(10, SAT, SAT);
      expect(busy.find((s) => s.start_time === '13:00')).toMatchObject({ is_booked: false });
      expect(busy.find((s) => s.start_time === '15:00')).toMatchObject({ is_booked: true, total_available: 0 });
    });

    describe('calendario de HOY (P2-2): una reserva de mañana puede tomar todas las entradas que quedan', () => {
      const coverage = [{ startMin: 7 * 60, endMin: 19 * 60 }];
      const setup = (product: any, bookings: any[] = []) =>
        buildService({
          product,
          storeHours: everyDay('07:00', '19:00'),
          providers: ana,
          schedules: everyDay('07:00', '19:00').map((r) => ({ ...r, provider_id: 5, is_active: true })),
          bookings,
        });
      const countToday = ({ service, prisma }: ReturnType<typeof setup>, minStart: string) =>
        (service as any).computeDaySlotsUnscoped(prisma, { id: 10, store_id: 1 }, SAT, 6, coverage, undefined, minStart);
      const sundayOneAm = { provider_id: 5, date: day(SUN), end_date: null, start_time: '01:00', end_time: '02:00' };

      it('12 h desde las 15:00: libre cuenta las entradas 15:00 … 18:30; con la cita del domingo 01:00 queda en 0', async () => {
        await expect(countToday(setup(twelve), '15:00')).resolves.toBe(8);
        await expect(countToday(setup(twelve, [sundayOneAm]), '15:00')).resolves.toBe(0);
        // Earlier today the 07:00 … 13:00 entries still end before 01:00: the day keeps room.
        await expect(countToday(setup(twelve, [sundayOneAm]), '07:00')).resolves.toBeGreaterThan(0);
      });

      it('2 días: una cita del domingo 10:00 cruza todas las entradas del sábado', async () => {
        const twoDays = { service_duration_minutes: 2880 };
        const sundayTen = { ...sundayOneAm, start_time: '10:00', end_time: '11:00' };
        await expect(countToday(setup(twoDays), '07:00')).resolves.toBe(24);
        await expect(countToday(setup(twoDays, [sundayTen]), '07:00')).resolves.toBe(0);
      });

      it('PR #1667 r2 P2-1: cada bloque se juzga con su profesional y la cita de otro servicio también ocupa', async () => {
        const ben = { id: 6, display_name: 'Ben', avatar_url: null };
        const ctx = buildService({
          product: twelve,
          storeHours: everyDay('07:00', '19:00'),
          providers: [...ana, ben],
          schedules: [
            ...everyDay('07:00', '19:00').map((r) => ({ ...r, provider_id: 5, is_active: true })),
            ...everyDay('07:00', '12:00').map((r) => ({ ...r, provider_id: 6, is_active: true })),
          ],
          // Ana's Sunday 01:00 booking is of ANOTHER service.
          bookings: [{ ...sundayOneAm, product_id: 99 }],
        });
        // Ana's 15:00 … 18:30 entries reach that booking; Ben is free, but his day ended at 12:00.
        await expect(countToday(ctx, '15:00')).resolves.toBe(0);
        const where = ctx.prisma.bookings.findMany.mock.calls[0][0].where;
        expect(where).toMatchObject({ store_id: 1, provider_id: { in: [5] } });
        expect(where).not.toHaveProperty('product_id');
      });
    });

    it('PR #1667 r2 P2-2: el calendario de una reserva libre de 2 días cuenta UNA salida a la apertura', async () => {
      const coverage = [{ startMin: 9 * 60, endMin: 19 * 60 }];
      const count = (product: any, minStart?: string) => {
        const { service, prisma } = buildService({ product, storeHours: everyDay('09:00', '19:00') });
        return (service as any).computeDaySlotsUnscoped(prisma, { id: 10, store_id: 1 }, SAT, 6, coverage, undefined, minStart);
      };
      const twoDaysFree = { booking_mode: 'free_booking', service_duration_minutes: 2880 };
      await expect(count(twoDaysFree)).resolves.toBe(1);
      await expect(count(twoDaysFree, '08:30')).resolves.toBe(1);
      // Today after opening the only departure has passed: the day closes.
      await expect(count(twoDaysFree, '09:30')).resolves.toBe(0);
      // A free 12 h service keeps its 30 min entries (09:00 … 18:30).
      await expect(count({ ...twelve, booking_mode: 'free_booking' })).resolves.toBe(20);
    });
  });

  describe('QUI-1123 — servicio de 2 días (N días = N × 24 h desde la entrada)', () => {
    const twoDays = { service_duration_minutes: 2880 };

    it('entrando el sábado 9:00 ocupa hasta el lunes 9:00 y bloquea al profesional en medio', async () => {
      const setup = {
        product: twoDays,
        storeHours: everyDay('08:00', '18:00'),
        providers: ana,
        schedules: everyDay('08:00', '18:00').map((r) => ({ ...r, provider_id: 5, is_active: true })),
      };
      const free = await buildService(setup).service.getAvailableSlots(10, SAT, SAT);
      expect(free.find((s) => s.start_time === '09:00')).toMatchObject({
        date: SAT,
        end_time: '09:00',
        end_date: MON,
        is_booked: false,
        total_available: 1,
      });
      // Another booking of the provider on Sunday (inside the span) blocks it.
      const { service } = buildService({
        ...setup,
        bookings: [{ provider_id: 5, date: day(SUN), end_date: null, start_time: '10:00', end_time: '11:00' }],
      });
      const busy = await service.getAvailableSlots(10, SAT, SAT);
      expect(busy.find((s) => s.start_time === '09:00')).toMatchObject({ is_booked: true, total_available: 0 });
      await expect(service.isSlotAvailable(10, SAT, '09:00', '09:00', 5, undefined, MON)).resolves.toBe(false);
    });

    it('un servicio de varios días en curso ocupa al profesional en todos los días que cubre', async () => {
      const { service } = buildService({
        storeHours: everyDay('08:00', '18:00'),
        providers: ana,
        schedules: everyDay('08:00', '18:00').map((r) => ({ ...r, provider_id: 5, is_active: true })),
        bookings: [{ provider_id: 5, date: day(SAT), end_date: day(MON), start_time: '09:00', end_time: '09:00' }],
      });
      const sunday = await service.getAvailableSlots(10, SUN, SUN);
      expect(sunday.length).toBeGreaterThan(0);
      expect(sunday.every((s) => s.is_booked)).toBe(true);
    });

    it('PR #1667 r3 P1-B: profesional de «24 horas» (00:00–00:00) — el tour de 2 días entra a cualquier hora', async () => {
      const { service } = buildService({
        product: twoDays,
        storeHours: everyDay('00:00', '00:00'),
        providers: ana,
        schedules: everyDay('00:00', '00:00').map((r) => ({ ...r, provider_id: 5, is_active: true })),
      });
      const starts = (await service.getAvailableSlots(10, SAT, SAT)).filter((s) => s.date === SAT);
      expect(starts).toHaveLength(48);
      expect(starts.find((s) => s.start_time === '22:00')).toMatchObject({ end_time: '22:00', end_date: MON, is_booked: false });
      await expect(service.isSlotAvailable(10, SAT, '22:00', '22:00', 5, undefined, MON)).resolves.toBe(true);
    });
  });

  // QUI-1123 r3 (Rafael, opción B): TODO servicio ofrece entrada cada 30 min, también los
  // de 30 y 60 min. El buffer no mueve la rejilla: solo ocupa el tiempo de más alrededor
  // de la cita. Antes, un servicio de 60 min entraba 08:00 y 09:00, y uno de 45 + 15 de
  // buffer, 08:00, 09:00, 10:00 (rejilla duración + buffer).
  describe('QUI-1123 r3 — todo servicio entra cada 30 min; el buffer solo ocupa', () => {
    const hours = (start: string, end: string) => ({
      storeHours: everyDay(start, end),
      providers: ana,
      schedules: everyDay(start, end).map((r) => ({ ...r, provider_id: 5, is_active: true })),
    });
    const booking = (start: string, end: string) => ({ provider_id: 5, date: day(MON), end_date: null, start_time: start, end_time: end });

    it.each([
      [30, ['08:00-08:30', '08:30-09:00', '09:00-09:30', '09:30-10:00']],
      [60, ['08:00-09:00', '08:30-09:30', '09:00-10:00']],
    ])('%i min sin buffer: entrada cada 30 min dentro del horario', async (minutes, expected) => {
      const { service } = buildService({ product: { service_duration_minutes: minutes }, ...hours('08:00', '10:00') });
      const slots = await service.getAvailableSlots(10, MON, MON);
      expect(slots.map((s) => `${s.start_time}-${s.end_time}`)).toEqual(expected);
      expect(slots.some((s) => s.end_date)).toBe(false);
    });

    it('60 min + 15 de buffer conserva 09:15 y 10:30 de develop y suma las medias horas (QUI-1123 r4)', async () => {
      const entries = async (buffer: number) => {
        const { service } = buildService({
          product: { service_duration_minutes: 60, buffer_minutes: buffer },
          ...hours('08:00', '12:00'),
        });
        return (await service.getAvailableSlots(10, MON, MON)).map((s) => s.start_time);
      };
      expect(await entries(0)).toEqual(['08:00', '08:30', '09:00', '09:30', '10:00', '10:30', '11:00']);
      expect(await entries(15)).toEqual(['08:00', '08:30', '09:00', '09:15', '09:30', '10:00', '10:30', '11:00']);
    });

    it('45 min + 15 de buffer: entra cada 30 min y el buffer ocupa alrededor de una cita de 09:00 a 09:45', async () => {
      const { service } = buildService({
        product: { service_duration_minutes: 45, buffer_minutes: 15 },
        ...hours('08:00', '12:00'),
        bookings: [booking('09:00', '09:45')],
      });
      const slots = await service.getAvailableSlots(10, MON, MON);
      // 08:00-08:45 + 15 llega justo a las 09:00; 10:00 entra 15 min después de las 09:45.
      expect(slots.filter((s) => !s.is_booked).map((s) => s.start_time)).toEqual(['08:00', '10:00', '10:30', '11:00']);
      expect(slots.filter((s) => s.is_booked).map((s) => s.start_time)).toEqual(['08:30', '09:00', '09:30']);
    });

    it('60 min + 15 de buffer con una cita de 09:00 a 10:00: 08:00 y 10:30 de develop siguen; las medias horas guardan el buffer', async () => {
      const { service } = buildService({
        product: { service_duration_minutes: 60, buffer_minutes: 15 },
        ...hours('08:00', '12:00'),
        bookings: [booking('09:00', '10:00')],
      });
      const slots = await service.getAvailableSlots(10, MON, MON);
      // 08:00 and 10:30 belong to the grid develop offered (60 + 15) and keep its check;
      // 08:30 and 10:00 (30 min step) would leave no buffer around the 09:00 booking.
      expect(slots.filter((s) => !s.is_booked).map((s) => s.start_time)).toEqual(['08:00', '10:30', '11:00']);
      expect(slots.filter((s) => s.is_booked).map((s) => s.start_time)).toEqual(['08:30', '09:00', '09:15', '09:30', '10:00']);
    });

    // QUI-1123 r4 (aditivo): the entries of develop (grid duration + buffer) are still
    // offered, and the 30 min entries are added. Oracle: develop's grid, copied verbatim.
    describe('QUI-1123 r4 — no regresión: cada servicio ofrece al menos todas las horas de develop', () => {
      const developGrid = (startMin: number, endMin: number, duration: number, buffer: number) => {
        const out: string[] = [];
        for (let m = startMin; m + duration <= endMin; m += duration + buffer) {
          out.push(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
        }
        return out;
      };

      it.each([
        [30, 0],
        [60, 0],
        [15, 0],
        [20, 0],
        [45, 15],
        [60, 15],
      ])('%i min + %i de buffer: contiene todas las entradas de develop (08:00-18:00)', async (minutes, buffer) => {
        const { service } = buildService({
          product: { service_duration_minutes: minutes, buffer_minutes: buffer },
          ...hours('08:00', '18:00'),
        });
        const offered = (await service.getAvailableSlots(10, MON, MON)).map((s) => s.start_time);
        const before = developGrid(8 * 60, 18 * 60, minutes, buffer);
        expect(offered).toEqual(expect.arrayContaining(before));
        expect(offered.length).toBeGreaterThanOrEqual(before.length);
      });

      it('15 min conserva su entrada cada 15 min; 20 min conserva 08:20 y 08:40 y suma 08:30', async () => {
        const offered = async (minutes: number) =>
          (await buildService({ product: { service_duration_minutes: minutes }, ...hours('08:00', '09:00') }).service
            .getAvailableSlots(10, MON, MON)).map((s) => s.start_time);
        expect(await offered(15)).toEqual(['08:00', '08:15', '08:30', '08:45']);
        expect(await offered(20)).toEqual(['08:00', '08:20', '08:30', '08:40']);
      });

      it('60 + 15: reservando en secuencia caben las 8 citas de develop en un día de 08:00 a 18:00', async () => {
        const sequence = developGrid(8 * 60, 18 * 60, 60, 15);
        expect(sequence).toHaveLength(8);
        const end = (start: string) => `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:${start.slice(3)}`;
        for (let k = 0; k < sequence.length; k++) {
          const { service } = buildService({
            product: { service_duration_minutes: 60, buffer_minutes: 15 },
            ...hours('08:00', '18:00'),
            bookings: sequence.slice(0, k).map((start) => booking(start, end(start))),
          });
          const slots = await service.getAvailableSlots(10, MON, MON);
          expect({ k, slot: slots.find((s) => s.start_time === sequence[k])?.is_booked }).toEqual({ k, slot: false });
        }
      });

      it('reserva libre (sin profesional) de 20 min: el calendario cuenta al menos las franjas de develop', async () => {
        const { service, prisma } = buildService({
          product: { booking_mode: 'free_booking', service_duration_minutes: 20 },
          storeHours: everyDay('08:00', '10:00'),
        });
        const coverage = [{ startMin: 8 * 60, endMin: 10 * 60 }];
        const count = await (service as any).computeDaySlotsUnscoped(prisma, { id: 10, store_id: 1 }, MON, 1, coverage);
        // develop: 08:00 .. 09:40 every 20 min (6); plus 08:30 and 09:30 of the 30 min step.
        expect(count).toBe(8);
        const slots = await service.getAvailableSlots(10, MON, MON);
        expect(slots.map((s) => s.start_time)).toEqual(expect.arrayContaining(developGrid(8 * 60, 10 * 60, 20, 0)));
      });
    });

    it('con profesional con horario: solo entradas que caben en su horario, aunque la tienda abra más', async () => {
      const { service } = buildService({
        product: { service_duration_minutes: 60 },
        storeHours: everyDay('08:00', '18:00'),
        providers: ana,
        schedules: everyDay('09:00', '11:00').map((r) => ({ ...r, provider_id: 5, is_active: true })),
      });
      const slots = await service.getAvailableSlots(10, MON, MON);
      expect(slots.map((s) => `${s.start_time}-${s.end_time}`)).toEqual(['09:00-10:00', '09:30-10:30', '10:00-11:00']);
      await expect(service.isSlotAvailable(10, MON, '10:30', '11:30', 5)).resolves.toBe(false);
      await expect(service.isSlotAvailable(10, MON, '08:30', '09:30', 5)).resolves.toBe(false);
    });

    it('una cita existente sigue ocupando: las entradas que la cruzan no se ofrecen ni se aceptan (sin doble reserva)', async () => {
      const { service } = buildService({
        product: { service_duration_minutes: 60 },
        ...hours('08:00', '12:00'),
        bookings: [booking('09:00', '10:00')],
      });
      const slots = await service.getAvailableSlots(10, MON, MON);
      expect(slots.filter((s) => s.is_booked).map((s) => s.start_time)).toEqual(['08:30', '09:00', '09:30']);
      expect(slots.filter((s) => !s.is_booked).map((s) => s.start_time)).toEqual(['08:00', '10:00', '10:30', '11:00']);
      await expect(service.isSlotAvailable(10, MON, '09:30', '10:30', 5)).resolves.toBe(false);
      await expect(service.isSlotAvailable(10, MON, '08:30', '09:30', 5)).resolves.toBe(false);
      await expect(service.isSlotAvailable(10, MON, '10:00', '11:00', 5)).resolves.toBe(true);
    });
  });
});
