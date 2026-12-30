import { ConflictException } from '@nestjs/common';
import { BookingRequestValidator, SLOT_UNAVAILABLE_MESSAGE } from './booking-request-validator';

/**
 * PR #1701 r2 (P1-1) — a package of N days whose service requires a professional
 * (no departure) assigns or checks the guide over its real span (N x 24 h), in the
 * reservations panel and in the POS (both call this validator). An event package or
 * a package without professionals keeps skipping the professional.
 */
describe('BookingRequestValidator — package of N days with a guide', () => {
  const build = (opts: { freeForSpan?: boolean; freeProviders?: Array<{ id: number }> } = {}) => {
    const availability = {
      getAvailableProvidersForSlot: jest.fn().mockResolvedValue([]),
      isSlotAvailable: jest.fn().mockResolvedValue(false),
      getProvidersFreeForSpan: jest.fn().mockResolvedValue(opts.freeProviders ?? [{ id: 4 }]),
      isProviderFreeForSpan: jest.fn().mockResolvedValue(opts.freeForSpan ?? true),
      validateNoOverlapForCustomer: jest.fn().mockResolvedValue(undefined),
    };
    const db = {
      provider_services: {
        findFirst: jest.fn().mockResolvedValue({ provider: { id: 4, is_active: true, display_name: 'Ana' } }),
        findMany: jest.fn().mockResolvedValue([{ provider: { id: 4, is_active: true } }]),
      },
    };
    return { validator: new BookingRequestValidator(availability as any), availability, db };
  };
  // Tour of 2 days: Dec 10 09:00 → Dec 12 09:00.
  const tour = {
    storeId: 1,
    productId: 9,
    bookingMode: 'provider_required' as const,
    date: '2026-12-10',
    startTime: '09:00',
    endTime: '09:00',
    endDate: '2026-12-12',
    isPlan: true,
  };

  it('without a guide, assigns a free one over the whole package', async () => {
    const { validator, availability, db } = build();
    const result = await validator.resolveProviderAndSlot(db as any, tour);
    expect(result).toEqual({ providerId: 4, availabilityChecked: true, serviceSlotChecked: false });
    expect(availability.getProvidersFreeForSpan).toHaveBeenCalledWith(9, '2026-12-10', '09:00', '09:00', undefined, '2026-12-12');
    expect(availability.isProviderFreeForSpan).toHaveBeenCalledWith(4, 9, '2026-12-10', '09:00', '09:00', undefined, '2026-12-12');
  });

  it('rejects the package when the chosen guide already has a booking in those days', async () => {
    const { validator, db } = build({ freeForSpan: false });
    await expect(validator.resolveProviderAndSlot(db as any, { ...tour, providerId: 4 })).rejects.toThrow(
      'El horario solicitado no está disponible para Ana. Elige otra hora u otro profesional.',
    );
  });

  it('rejects the package when every guide is busy', async () => {
    const { validator, db } = build({ freeProviders: [] });
    await expect(validator.resolveProviderAndSlot(db as any, tour)).rejects.toBeInstanceOf(ConflictException);
  });

  it('«Agendar sin verificar disponibilidad» keeps saving the chosen guide without the check', async () => {
    const { validator, availability, db } = build({ freeForSpan: false });
    const result = await validator.resolveProviderAndSlot(db as any, { ...tour, providerId: 4, skipAvailabilityCheck: true });
    expect(result).toEqual({ providerId: 4, availabilityChecked: false, serviceSlotChecked: false });
    expect(availability.isProviderFreeForSpan).not.toHaveBeenCalled();
  });

  it('an event package (departure) and a free-booking package keep skipping the guide', async () => {
    const event = build();
    await expect(event.validator.resolveProviderAndSlot(event.db as any, { ...tour, planHasDeparture: true })).resolves.toEqual({
      providerId: null,
      availabilityChecked: false,
      serviceSlotChecked: false,
    });
    expect(event.availability.getProvidersFreeForSpan).not.toHaveBeenCalled();

    const free = build();
    await expect(
      free.validator.resolveProviderAndSlot(free.db as any, { ...tour, bookingMode: 'free_booking' as any }),
    ).resolves.toEqual({ providerId: null, availabilityChecked: false, serviceSlotChecked: false });
    expect(free.availability.getProvidersFreeForSpan).not.toHaveBeenCalled();
  });

  describe('QUI-1516 · `requireFreeProvider` (reservations from the chat)', () => {
    const cut = { ...tour, isPlan: false, endTime: '10:00', endDate: null, requireFreeProvider: true };

    it('refuses the hour when every professional is busy; other channels keep booking without one', async () => {
      const { validator, db } = build();
      await expect(validator.resolveProviderAndSlot(db as any, cut)).rejects.toThrow(
        new ConflictException(SLOT_UNAVAILABLE_MESSAGE),
      );
      await expect(
        validator.resolveProviderAndSlot(db as any, { ...cut, requireFreeProvider: undefined }),
      ).resolves.toMatchObject({ providerId: null });
    });

    it('assigns the free one', async () => {
      const { validator, availability, db } = build();
      availability.getAvailableProvidersForSlot.mockResolvedValue([{ id: 4 }]);
      availability.isSlotAvailable.mockResolvedValue(true);
      await expect(validator.resolveProviderAndSlot(db as any, cut)).resolves.toMatchObject({ providerId: 4 });
    });

    it('a service without active professionals is still booked', async () => {
      const { validator, db } = build();
      db.provider_services.findMany.mockResolvedValue([]);
      await expect(validator.resolveProviderAndSlot(db as any, cut)).resolves.toMatchObject({ providerId: null });
    });
  });

  it('a regular service keeps the normal slot check (working hours included)', async () => {
    const { validator, availability, db } = build();
    availability.getAvailableProvidersForSlot.mockResolvedValue([{ id: 4 }]);
    availability.isSlotAvailable.mockResolvedValue(true);
    await validator.resolveProviderAndSlot(db as any, { ...tour, isPlan: false, endTime: '10:00', endDate: null });
    expect(availability.getAvailableProvidersForSlot).toHaveBeenCalled();
    expect(availability.isSlotAvailable).toHaveBeenCalled();
    expect(availability.getProvidersFreeForSpan).not.toHaveBeenCalled();
  });
});
