import 'reflect-metadata';
import { ConflictException, NotFoundException, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { booking_mode_enum } from '@prisma/client';
import { ReservationsService } from './reservations.service';
import { ReservationsController } from './reservations.controller';
import { BookingRequestValidator, SLOT_UNAVAILABLE_MESSAGE } from './booking-request-validator';
import { FreeProvidersQueryDto, ProviderConflictsQueryDto } from './dto';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';

jest.mock('../workflows/engine/workflow-trigger.outbox', () => ({ recordTriggerEvent: jest.fn().mockResolvedValue(false) }));

/**
 * QUI-1157 pulido — the quick booking from the calendar asks who is free at the
 * tapped time, and a rejected slot says so with its accent and the professional.
 *
 * Story: as a receptionist in Reservations, when I tap 3:00 p. m. on the calendar
 * I only see the professionals free then, and if nobody is free I am told before
 * filling in the booking.
 */
const MARIA = { id: 7, display_name: 'María Gómez', avatar_url: null };

describe('ReservationsService.getFreeProvidersForBooking (QUI-1157)', () => {
  function build(product: Record<string, unknown> | null, activeProviders = 2) {
    const prisma: any = {
      products: { findFirst: jest.fn().mockResolvedValue(product) },
      service_providers: { count: jest.fn().mockResolvedValue(activeProviders) },
      product_variants: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const availability: any = { getAvailableProvidersForSlot: jest.fn().mockResolvedValue([MARIA]) };
    const service = new ReservationsService(
      prisma,
      availability,
      {} as any,
      { signUrl: jest.fn() } as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      { record: jest.fn() } as any,
    );
    return { service, prisma, availability };
  }
  const hourly = {
    id: 9,
    booking_mode: booking_mode_enum.provider_required,
    requires_booking: true,
    service_duration_minutes: 60,
  };

  it('returns the professionals free at that exact time, read like the save check', async () => {
    const { service, availability } = build(hourly);

    const result = await service.getFreeProvidersForBooking(9, '2026-12-10', '15:00', '16:00');

    expect(result).toEqual({ checked: true, providers: [MARIA] });
    expect(availability.getAvailableProvidersForSlot).toHaveBeenCalledWith(
      9, '2026-12-10', '15:00', '16:00', undefined, null,
    );
  });

  it('an overnight booking is checked up to the next day', async () => {
    const { service, availability } = build({ ...hourly, service_duration_minutes: 120 });

    await service.getFreeProvidersForBooking(9, '2026-12-10', '23:00', '01:00');

    expect(availability.getAvailableProvidersForSlot.mock.calls[0][5]).toBe('2026-12-11');
  });

  it('a two-day service with a professional is checked on both days (same end day as create)', async () => {
    const { service, availability } = build({ ...hourly, service_duration_minutes: 2880 });

    await service.getFreeProvidersForBooking(9, '2026-12-10', '09:00', '09:00');

    expect(availability.getAvailableProvidersForSlot.mock.calls[0][5]).toBe('2026-12-12');
  });

  it('QUI-1123: a two-day service is checked up to entry + 48 h whatever end time arrives (like create)', async () => {
    const { service, availability } = build({ ...hourly, service_duration_minutes: 2880 });

    await service.getFreeProvidersForBooking(9, '2026-12-10', '09:00', '10:00');

    expect(availability.getAvailableProvidersForSlot).toHaveBeenCalledWith(
      9, '2026-12-10', '09:00', '09:00', undefined, '2026-12-12',
    );
  });

  it('QUI-1123 pulido: the variant duration wins (a 3-day variant of a 2-day service is checked up to D+3)', async () => {
    const { service, prisma, availability } = build({ ...hourly, service_duration_minutes: 2880 });
    prisma.product_variants.findFirst.mockResolvedValue({ service_duration_minutes: 4320 });

    await service.getFreeProvidersForBooking(9, '2026-12-10', '09:00', '09:00', 41);

    expect(prisma.product_variants.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 41, product_id: 9 } }),
    );
    expect(availability.getAvailableProvidersForSlot).toHaveBeenCalledWith(
      9, '2026-12-10', '09:00', '09:00', undefined, '2026-12-13',
    );
  });

  it('without a variant nothing changes: the service duration decides (no variant read)', async () => {
    const { service, prisma, availability } = build({ ...hourly, service_duration_minutes: 2880 });

    await service.getFreeProvidersForBooking(9, '2026-12-10', '09:00', '09:00');

    expect(prisma.product_variants.findFirst).not.toHaveBeenCalled();
    expect(availability.getAvailableProvidersForSlot.mock.calls[0][5]).toBe('2026-12-12');
  });

  it('nobody free: checked with an empty list (the screen says to pick another time)', async () => {
    const { service, availability } = build(hourly);
    availability.getAvailableProvidersForSlot.mockResolvedValue([]);

    await expect(service.getFreeProvidersForBooking(9, '2026-12-10', '15:00', '16:00')).resolves.toEqual({
      checked: true,
      providers: [],
    });
  });

  it('free booking (tours) is not checked: any guide can still be chosen', async () => {
    const { service, availability } = build({ ...hourly, booking_mode: booking_mode_enum.free_booking });

    await expect(service.getFreeProvidersForBooking(9, '2026-12-10', '15:00', '16:00')).resolves.toEqual({
      checked: false,
      providers: [],
    });
    expect(availability.getAvailableProvidersForSlot).not.toHaveBeenCalled();
  });

  it('a group package is not checked here (its departure decides the time)', async () => {
    const { service, availability } = build({ ...hourly, service_pricing_type: 'package' });

    await expect(service.getFreeProvidersForBooking(9, '2026-12-10', '15:00', '16:00')).resolves.toEqual({
      checked: false,
      providers: [],
    });
    expect(availability.getAvailableProvidersForSlot).not.toHaveBeenCalled();
  });

  it('no active professional offers the service: not checked, like the save fallback', async () => {
    const { service, availability } = build(hourly, 0);

    await expect(service.getFreeProvidersForBooking(9, '2026-12-10', '15:00', '16:00')).resolves.toEqual({
      checked: false,
      providers: [],
    });
    expect(availability.getAvailableProvidersForSlot).not.toHaveBeenCalled();
  });

  it('a service of another store (not found in scope) answers 404', async () => {
    const { service } = build(null);

    await expect(service.getFreeProvidersForBooking(9, '2026-12-10', '15:00', '16:00')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('GET /store/reservations/availability/:productId/free-providers (QUI-1157)', () => {
  const handler = ReservationsController.prototype.getFreeProviders;

  it('is a GET on availability/:productId/free-providers with the read permission', () => {
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('availability/:productId/free-providers');
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.GET);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, handler)).toEqual(['store:reservations:read']);
  });

  it('passes the tapped date and times to the service', async () => {
    const reservationsService = {
      getFreeProvidersForBooking: jest.fn().mockResolvedValue({ checked: true, providers: [MARIA] }),
    };
    const responseService = { success: jest.fn((data: unknown) => ({ success: true, data })) };
    const controller = Object.assign(Object.create(ReservationsController.prototype), {
      reservationsService,
      responseService,
    }) as ReservationsController;

    const res: any = await controller.getFreeProviders(9, {
      date: '2026-12-10',
      start_time: '15:00',
      end_time: '16:00',
    });

    expect(reservationsService.getFreeProvidersForBooking).toHaveBeenCalledWith(9, '2026-12-10', '15:00', '16:00', undefined);
    expect(res.data).toEqual({ checked: true, providers: [MARIA] });
  });

  it('QUI-1123 pulido: accepts an optional product_variant_id and passes it to the service', async () => {
    const dto = plainToInstance(FreeProvidersQueryDto, { date: '2026-12-10', start_time: '09:00', end_time: '09:00', product_variant_id: '41' });
    expect(validateSync(dto)).toEqual([]);
    expect(dto.product_variant_id).toBe(41);
    const reservationsService = { getFreeProvidersForBooking: jest.fn().mockResolvedValue({ checked: true, providers: [] }) };
    const controller = Object.assign(Object.create(ReservationsController.prototype), {
      reservationsService,
      responseService: { success: jest.fn((data: unknown) => ({ success: true, data })) },
    }) as ReservationsController;
    await controller.getFreeProviders(9, dto);
    expect(reservationsService.getFreeProvidersForBooking).toHaveBeenCalledWith(9, '2026-12-10', '09:00', '09:00', 41);
  });

  it('rejects a time that is not HH:MM', () => {
    const dto = plainToInstance(FreeProvidersQueryDto, { date: '2026-12-10', start_time: '3:00 PM', end_time: '16:00' });
    const errors = validateSync(dto);
    expect(errors.map((e) => e.property)).toEqual(['start_time']);
  });
});

describe('BookingRequestValidator — slot rejected message (QUI-1157)', () => {
  function build(options: { free: boolean; provider?: Record<string, unknown> | null }) {
    const availability: any = {
      isSlotAvailable: jest.fn().mockResolvedValue(options.free),
      getAvailableProvidersForSlot: jest.fn().mockResolvedValue([]),
      validateNoOverlapForCustomer: jest.fn().mockResolvedValue(undefined),
    };
    const assignment = {
      id: 1,
      provider: { id: 7, is_active: true, ...(options.provider ?? {}) },
    };
    const db: any = {
      provider_services: {
        findFirst: jest.fn().mockResolvedValue(assignment),
        findMany: jest.fn().mockResolvedValue([assignment]),
      },
    };
    return { validator: new BookingRequestValidator(availability), availability, db };
  }
  const base = {
    storeId: 1,
    productId: 9,
    bookingMode: booking_mode_enum.provider_required,
    date: '2026-12-10',
    startTime: '15:00',
    endTime: '16:00',
  };

  it('a chosen professional who is not free is named, with the accent and what to do', async () => {
    const { validator, db } = build({ free: false, provider: { display_name: 'María Gómez' } });

    const error = await validator.resolveProviderAndSlot(db, { ...base, providerId: 7 }).catch((e) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect(error.message).toBe(
      'El horario solicitado no está disponible para María Gómez. Elige otra hora u otro profesional.',
    );
  });

  it('a professional without display name is named by their user', async () => {
    const { validator, db } = build({
      free: false,
      provider: { display_name: null, user: { first_name: 'Ana', last_name: 'Ruiz' } },
    });

    await expect(validator.resolveProviderAndSlot(db, { ...base, providerId: 7 })).rejects.toThrow(
      'El horario solicitado no está disponible para Ana Ruiz. Elige otra hora u otro profesional.',
    );
  });

  it('without a chosen professional (the free ones already in this sale), the generic message keeps its accent', async () => {
    const { validator, db, availability } = build({ free: false });
    availability.getAvailableProvidersForSlot.mockResolvedValue([MARIA]);

    const error = await validator
      .resolveProviderAndSlot(db, { ...base, isProviderFree: async () => false })
      .catch((e) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect(error.message).toBe(SLOT_UNAVAILABLE_MESSAGE);
    expect(SLOT_UNAVAILABLE_MESSAGE).toBe('El horario solicitado no está disponible. Elige otra hora.');
  });

  it('a chosen professional who is free is still booked (no regression)', async () => {
    const { validator, db, availability } = build({ free: true, provider: { display_name: 'María Gómez' } });

    await expect(validator.resolveProviderAndSlot(db, { ...base, providerId: 7 })).resolves.toEqual({
      providerId: 7,
      availabilityChecked: true,
      serviceSlotChecked: false,
    });
    expect(availability.isSlotAvailable).toHaveBeenCalledWith(9, '2026-12-10', '15:00', '16:00', 7, undefined, undefined);
  });

  it('free booking keeps skipping the agenda check (no regression for tours)', async () => {
    const { validator, db, availability } = build({ free: false });

    await expect(
      validator.resolveProviderAndSlot(db, { ...base, bookingMode: booking_mode_enum.free_booking, providerId: 7 }),
    ).resolves.toEqual({ providerId: 7, availabilityChecked: false, serviceSlotChecked: false });
    expect(availability.isSlotAvailable).not.toHaveBeenCalled();
  });
});

/**
 * QUI-1123 pulido — as a store admin booking with «Agendar sin verificar disponibilidad»
 * (or «Reservar ahora») and a professional, before saving I am told who the booking
 * collides with («Juan ya tiene una cita de 10:00 a 11:00; se guardará igual»).
 * Saving keeps the permission; without a collision there is no warning.
 */
describe('ReservationsService.getProviderConflictsForBooking (QUI-1123 pulido)', () => {
  const JUAN = { display_name: 'Juan', user: null, employee: null };
  const booking = (row: Record<string, unknown>) => ({
    id: 1,
    booking_number: 'BKG-1',
    end_date: null,
    product: { name: 'Corte' },
    customer: { first_name: 'Ana', last_name: 'Ruiz' },
    ...row,
  });
  function build(product: Record<string, unknown>, bookings: unknown[]) {
    const prisma: any = {
      products: { findFirst: jest.fn().mockResolvedValue(product) },
      product_variants: { findFirst: jest.fn().mockResolvedValue(null) },
      service_providers: { findFirst: jest.fn().mockResolvedValue(JUAN) },
      bookings: { findMany: jest.fn().mockResolvedValue(bookings) },
    };
    const service = new ReservationsService(
      prisma, {} as any, {} as any, { signUrl: jest.fn() } as any, { emit: jest.fn() } as any,
      {} as any, {} as any, {} as any, { record: jest.fn() } as any,
    );
    return { service, prisma };
  }
  const tour = { id: 9, service_duration_minutes: 2880, rental_pricing_mode: null };
  const hourly = { id: 9, service_duration_minutes: 60, rental_pricing_mode: null };

  it('a 2-day tour collides with Juan\'s 10:00-11:00 appointment on its second day', async () => {
    const { service, prisma } = build(tour, [
      booking({ id: 5, date: new Date('2026-12-11T00:00:00Z'), start_time: '10:00', end_time: '11:00' }),
    ]);

    const result = await service.getProviderConflictsForBooking(9, 7, '2026-12-10', '09:00', '09:00');

    expect(result.provider_name).toBe('Juan');
    expect(result.conflicts).toEqual([
      expect.objectContaining({ id: 5, date: '2026-12-11', start_time: '10:00', end_time: '11:00', customer_name: 'Ana Ruiz', service_name: 'Corte' }),
    ]);
    // Scanned up to the tour's real last day (D+2), from the day before.
    const where = prisma.bookings.findMany.mock.calls[0][0].where;
    expect(where.provider_id).toBe(7);
    expect(where.OR[0].date.lte).toEqual(new Date('2026-12-12T00:00:00.000Z'));
    expect(where.status.notIn).toEqual(expect.arrayContaining(['cancelled', 'completed', 'no_show']));
  });

  it('no collision, no warning: an appointment after the slot is not listed', async () => {
    const { service } = build(hourly, [
      booking({ id: 6, date: new Date('2026-12-10T00:00:00Z'), start_time: '11:00', end_time: '12:00' }),
    ]);

    const result = await service.getProviderConflictsForBooking(9, 7, '2026-12-10', '10:00', '11:00');

    expect(result.conflicts).toEqual([]);
  });

  it('sees an overnight appointment of the day before that spills into the slot', async () => {
    const { service } = build(hourly, [
      booking({ id: 8, date: new Date('2026-12-09T00:00:00Z'), end_date: new Date('2026-12-10T00:00:00Z'), start_time: '22:00', end_time: '02:00' }),
    ]);

    const result = await service.getProviderConflictsForBooking(9, 7, '2026-12-10', '01:00', '02:00');

    expect(result.conflicts.map((c) => c.id)).toEqual([8]);
  });

  it('a professional of another store (not found in scope) answers 404', async () => {
    const { service, prisma } = build(hourly, []);
    prisma.service_providers.findFirst.mockResolvedValue(null);

    await expect(service.getProviderConflictsForBooking(9, 99, '2026-12-10', '10:00', '11:00')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('GET availability/:productId/provider-conflicts requires provider_id and passes it with the variant', async () => {
    const dto = plainToInstance(ProviderConflictsQueryDto, { date: '2026-12-10', start_time: '09:00', end_time: '09:00', provider_id: '7', product_variant_id: '41' });
    expect(validateSync(dto)).toEqual([]);
    expect(validateSync(plainToInstance(ProviderConflictsQueryDto, { date: '2026-12-10', start_time: '09:00', end_time: '09:00' })).map((e) => e.property)).toEqual(['provider_id']);
    const handler = ReservationsController.prototype.getProviderConflicts;
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('availability/:productId/provider-conflicts');
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.GET);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, handler)).toEqual(['store:reservations:read']);
    const reservationsService = { getProviderConflictsForBooking: jest.fn().mockResolvedValue({ provider_name: 'Juan', conflicts: [] }) };
    const controller = Object.assign(Object.create(ReservationsController.prototype), {
      reservationsService,
      responseService: { success: jest.fn((data: unknown) => ({ success: true, data })) },
    }) as ReservationsController;
    await controller.getProviderConflicts(9, dto);
    expect(reservationsService.getProviderConflictsForBooking).toHaveBeenCalledWith(9, 7, '2026-12-10', '09:00', '09:00', 41);
  });
});
