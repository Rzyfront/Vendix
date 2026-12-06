import { ConflictException } from '@nestjs/common';
import { BookingRequestValidator, SLOT_UNAVAILABLE_MESSAGE } from './booking-request-validator';

/**
 * Ticket B (agenda híbrida) — the shared check of the reservations panel and
 * the POS orders: a booking without a professional of a free service (with
 * seats) or of a hybrid one is checked against the service; a hybrid booking
 * with a professional is checked against that professional's agenda.
 */

function build(opts: { slotFree?: boolean; activeProviders?: boolean } = {}) {
  const availability = {
    isSlotAvailable: jest.fn().mockResolvedValue(opts.slotFree ?? true),
    getAvailableProvidersForSlot: jest.fn().mockResolvedValue([]),
    validateNoOverlapForCustomer: jest.fn().mockResolvedValue(undefined),
  };
  const db: any = {
    provider_services: {
      findFirst: jest.fn().mockResolvedValue({ provider: { id: 5, is_active: true } }),
      findMany: jest.fn().mockResolvedValue(opts.activeProviders ? [{ provider: { id: 5, is_active: true } }] : []),
    },
  };
  return { validator: new BookingRequestValidator(availability as any), availability, db };
}

const base = { storeId: 1, productId: 10, date: '2026-08-17', startTime: '10:00', endTime: '11:00', excludeBookingId: 1 };

describe('BookingRequestValidator — Ticket B agenda híbrida', () => {
  it('híbrido sin profesional: valida el cupo del servicio y no asigna a nadie', async () => {
    const { validator, availability, db } = build({ activeProviders: true });

    const result = await validator.resolveProviderAndSlot(db, { ...base, bookingMode: 'hybrid' as any });

    expect(result).toEqual({ providerId: null, availabilityChecked: false, serviceSlotChecked: true });
    expect(availability.getAvailableProvidersForSlot).not.toHaveBeenCalled();
    expect(availability.isSlotAvailable).toHaveBeenCalledWith(10, '2026-08-17', '10:00', '11:00', undefined, 1, undefined);
  });

  it('híbrido sin profesional y sin cupo: rechaza con el mensaje de horario no disponible', async () => {
    const { validator, db } = build({ slotFree: false });

    await expect(
      validator.resolveProviderAndSlot(db, { ...base, bookingMode: 'hybrid' as any }),
    ).rejects.toThrow(new ConflictException(SLOT_UNAVAILABLE_MESSAGE));
  });

  it('híbrido con profesional elegido: valida su agenda', async () => {
    const { validator, availability, db } = build();

    const result = await validator.resolveProviderAndSlot(db, { ...base, bookingMode: 'hybrid' as any, providerId: 5 });

    expect(result).toEqual({ providerId: 5, availabilityChecked: true, serviceSlotChecked: false });
    expect(availability.isSlotAvailable).toHaveBeenCalledWith(10, '2026-08-17', '10:00', '11:00', 5, 1, undefined);
  });

  it('reserva libre con cupos: valida el cupo del servicio aunque traiga responsable, sin cambiar el re-chequeo', async () => {
    const { validator, availability, db } = build();

    const result = await validator.resolveProviderAndSlot(db, {
      ...base,
      bookingMode: 'free_booking' as any,
      bookingSlotCapacity: 1,
      providerId: 5,
    });

    expect(result).toEqual({ providerId: 5, availabilityChecked: false, serviceSlotChecked: true });
    expect(availability.isSlotAvailable).toHaveBeenCalledWith(10, '2026-08-17', '10:00', '11:00', undefined, 1, undefined);
  });

  it('reserva libre con el cupo lleno: rechaza sin nombrar al responsable', async () => {
    const { validator, db } = build({ slotFree: false });

    await expect(
      validator.resolveProviderAndSlot(db, {
        ...base,
        bookingMode: 'free_booking' as any,
        bookingSlotCapacity: 1,
        providerId: 5,
      }),
    ).rejects.toThrow(new ConflictException(SLOT_UNAVAILABLE_MESSAGE));
  });

  it('reserva libre sin cupos configurados no cambia: no valida la agenda', async () => {
    const { validator, availability, db } = build({ slotFree: false });

    await expect(
      validator.resolveProviderAndSlot(db, { ...base, bookingMode: 'free_booking' as any, bookingSlotCapacity: null }),
    ).resolves.toEqual({ providerId: null, availabilityChecked: false, serviceSlotChecked: false });
    expect(availability.isSlotAvailable).not.toHaveBeenCalled();
  });

  it('«agendar sin verificar» sigue saltando la validación en híbrido', async () => {
    const { validator, availability, db } = build({ slotFree: false });

    await expect(
      validator.resolveProviderAndSlot(db, { ...base, bookingMode: 'hybrid' as any, skipAvailabilityCheck: true }),
    ).resolves.toEqual({ providerId: null, availabilityChecked: false, serviceSlotChecked: false });
    expect(availability.isSlotAvailable).not.toHaveBeenCalled();
  });

  it('con profesional obligatorio y sin profesionales configurados no cambia: no valida', async () => {
    const { validator, availability, db } = build({ activeProviders: false });

    await expect(
      validator.resolveProviderAndSlot(db, { ...base, bookingMode: 'provider_required' as any }),
    ).resolves.toEqual({ providerId: null, availabilityChecked: false, serviceSlotChecked: false });
    expect(availability.isSlotAvailable).not.toHaveBeenCalled();
  });
});
