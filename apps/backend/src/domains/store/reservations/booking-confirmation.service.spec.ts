import { BookingConfirmationService } from './booking-confirmation.service';
import { VendixHttpException } from '../../../common/errors';

describe('BookingConfirmationService.processToken (double-validation)', () => {
  function buildService(opts: { slotAvailable: boolean } = { slotAvailable: true }) {
    const tokenRecord = (overrides: any = {}) => ({
      id: 1,
      token: 'tkn',
      booking_id: 42,
      used: false,
      expires_at: new Date(Date.now() + 60_000),
      action: 'confirm',
      booking: {
        id: 42,
        store_id: 1,
        booking_number: 'BKG-42',
        product_id: 10,
        product_variant_id: null,
        provider_id: 5,
        start_time: '10:00',
        end_time: '11:00',
        date: new Date('2026-07-18T00:00:00Z'),
        customer: { first_name: 'Juan', last_name: 'Pérez' },
        product: { name: 'Corte' },
      },
      ...overrides,
    });

    const updateCalls: any[] = [];
    // QUI-1060: the status change is claimed with a conditional updateMany.
    const bookingState = { status: 'pending' };
    const rawClient: any = {
      booking_confirmation_tokens: {
        findUnique: jest.fn().mockImplementation(() => Promise.resolve(tokenRecord())),
        update: jest.fn().mockImplementation(({ data }: any) => {
          updateCalls.push({ kind: 'token', data });
          return Promise.resolve({});
        }),
        updateMany: jest.fn().mockImplementation(() => Promise.resolve({ count: 1 })),
      },
      bookings: {
        // QUI-1060: the cancel path reads the booking to give plan seats back.
        findFirst: jest.fn().mockResolvedValue({ store_id: 1, departure_id: null, pax_adults: null, pax_children: null }),
        update: jest.fn().mockImplementation(({ data }: any) => {
          updateCalls.push({ kind: 'booking', data });
          return Promise.resolve({ id: 42 });
        }),
        updateMany: jest.fn().mockImplementation(({ where, data }: any) => {
          if (!where.status.in.includes(bookingState.status)) return Promise.resolve({ count: 0 });
          bookingState.status = data.status;
          updateCalls.push({ kind: 'booking', data });
          return Promise.resolve({ count: 1 });
        }),
      },
      service_allocations: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn(async (cb: (tx: any) => Promise<any>) => cb(rawClient)),
    };
    const prisma: any = {
      withoutScope: () => rawClient,
    };

    const isSlotAvailable = jest.fn().mockResolvedValue(opts.slotAvailable);
    const availabilityService: any = { isSlotAvailable };

    const emits: any[] = [];
    const eventEmitter: any = {
      emit: jest.fn((name: string, payload: any) => {
        emits.push({ name, payload });
      }),
    };

    const service = new BookingConfirmationService(
      prisma,
      eventEmitter,
      availabilityService,
    );

    return { service, isSlotAvailable, emits, updateCalls, rawClient, bookingState };
  }

  it('confirms and emits booking.confirmed when the slot is still free', async () => {
    const { service, isSlotAvailable, emits } = buildService({ slotAvailable: true });
    const result = await service.processToken('tkn');
    expect(result).toEqual({ action: 'confirm', booking_id: 42 });
    expect(isSlotAvailable).toHaveBeenCalled();
    expect(emits.map((e) => e.name)).toEqual(['booking.confirmed']);
  });

  it('still confirms and emits booking.double_booking when the slot is taken (decision: alert staff)', async () => {
    const { service, emits } = buildService({ slotAvailable: false });
    const result = await service.processToken('tkn');
    expect(result.action).toBe('confirm');
    // Both events fired — staff gets a heads-up.
    expect(emits.map((e) => e.name).sort()).toEqual([
      'booking.confirmed',
      'booking.double_booking',
    ]);
    expect(emits.find((e) => e.name === 'booking.double_booking')?.payload).toMatchObject({
      booking_id: 42,
      booking_number: 'BKG-42',
    });
  });

  describe('QUI-1167 — reserva de una estación sin servicio', () => {
    const stationOnly = (action: 'confirm' | 'cancel') => ({
      id: 1, token: 'tkn', booking_id: 42, used: false, expires_at: new Date(Date.now() + 60_000), action,
      booking: {
        id: 42, store_id: 1, booking_number: 'BKG-42', product_id: null, product: null, provider_id: null,
        date: new Date('2026-07-18T00:00:00Z'), start_time: '10:00', end_time: '12:00',
        customer: { first_name: 'Juan', last_name: 'Pérez' },
      },
    });

    it('el enlace de confirmación confirma la estación apartada y no consulta la disponibilidad del servicio', async () => {
      const { service, isSlotAvailable, emits, rawClient } = buildService();
      const coordinator = { releaseBooking: jest.fn() };
      (service as any).allocationCoordinator = coordinator;
      rawClient.booking_confirmation_tokens.findUnique = jest.fn().mockResolvedValue(stationOnly('confirm'));
      rawClient.service_allocations.findFirst.mockResolvedValue({ id: 900 });
      await expect(service.processToken('tkn')).resolves.toEqual({ action: 'confirm', booking_id: 42 });
      expect(rawClient.service_allocations.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 900 }, data: expect.objectContaining({ state: 'confirmed', expires_at: null }),
      }));
      expect(isSlotAvailable).not.toHaveBeenCalled();
      expect(emits.map((e) => e.name)).toEqual(['booking.confirmed']);
      expect(emits[0].payload).toMatchObject({ service_name: 'Servicio' });
    });

    it('el enlace de cancelación libera la estación', async () => {
      const { service, rawClient } = buildService();
      const coordinator = { releaseBooking: jest.fn() };
      (service as any).allocationCoordinator = coordinator;
      rawClient.booking_confirmation_tokens.findUnique = jest.fn().mockResolvedValue(stationOnly('cancel'));
      await expect(service.processToken('tkn')).resolves.toMatchObject({ action: 'cancel' });
      expect(coordinator.releaseBooking).toHaveBeenCalledWith(rawClient, 1, 42, 'cancelled');
    });

    it('sin coordinador de estaciones no confirma a ciegas (STATION_012)', async () => {
      const { service, rawClient } = buildService();
      (service as any).allocationCoordinator = undefined;
      rawClient.booking_confirmation_tokens.findUnique = jest.fn().mockResolvedValue(stationOnly('confirm'));
      await expect(service.processToken('tkn')).rejects.toMatchObject({ errorCode: 'STATION_012' });
    });
  });

  it('QUI-966: using the confirm link spends the cancel link of the same booking too', async () => {
    const { service, rawClient } = buildService({ slotAvailable: true });
    await service.processToken('tkn');
    expect(rawClient.booking_confirmation_tokens.updateMany).toHaveBeenCalledWith({
      where: { booking_id: 42, used: false },
      data: { used: true, used_at: expect.any(Date) },
    });
  });

  it('emits booking.cancelled when token is cancel', async () => {
    const { service, emits } = buildService({ slotAvailable: true });
    // Override the inner findUnique to return a cancel token.
    (service as any).prisma.withoutScope().booking_confirmation_tokens.findUnique =
      jest.fn().mockResolvedValue({
        id: 1,
        token: 'tkn',
        booking_id: 42,
        used: false,
        expires_at: new Date(Date.now() + 60_000),
        action: 'cancel',
        booking: {
          id: 42,
          store_id: 1,
          booking_number: 'BKG-42',
          date: new Date('2026-07-18T00:00:00Z'),
          start_time: '10:00',
          end_time: '11:00',
          customer: { first_name: 'Juan', last_name: 'Pérez' },
          product: { name: 'Corte' },
        },
      });

    const result = await service.processToken('tkn');
    expect(result.action).toBe('cancel');
    expect(emits.map((e) => e.name)).toEqual(['booking.cancelled']);
  });

  it('QUI-1396: cancelar por el enlace avisa la mesa tras guardar; sin mesa o si falla el aviso, la cancelación sigue', async () => {
    const tokenFor = (tableId: number | null) => ({
      id: 1, token: 'tkn', booking_id: 42, used: false, expires_at: new Date(Date.now() + 60_000), action: 'cancel',
      booking: { id: 42, store_id: 1, table_id: tableId, booking_number: 'BKG-42', date: new Date('2026-07-18T00:00:00Z'), start_time: '10:00', end_time: '11:00', customer: { first_name: 'Juan', last_name: 'Pérez' }, product: { name: 'Corte' } },
    });
    const run = async (tableId: number | null, announceTableChanged: jest.Mock) => {
      const { service, rawClient } = buildService({ slotAvailable: true });
      (service as any).tablesService = { announceTableChanged };
      rawClient.booking_confirmation_tokens.findUnique = jest.fn().mockResolvedValue(tokenFor(tableId));
      await expect(service.processToken('tkn')).resolves.toMatchObject({ action: 'cancel' });
      return rawClient;
    };

    const announce = jest.fn();
    const rawClient = await run(8, announce);
    expect(announce.mock.calls).toEqual([[1, 8]]);
    expect(announce.mock.invocationCallOrder[0]).toBeGreaterThan(rawClient.$transaction.mock.invocationCallOrder[0]);

    const none = jest.fn();
    await run(null, none);
    expect(none).not.toHaveBeenCalled();

    await run(8, jest.fn(() => {
      throw new Error('sse');
    }));
  });

  it('QUI-1060: cancelling a plan booking by token gives its seats back in the same transaction', async () => {
    const { service, rawClient, updateCalls } = buildService({ slotAvailable: true });
    rawClient.bookings.findFirst.mockResolvedValue({ store_id: 1, departure_id: 3, pax_adults: 2, pax_children: 2 });
    rawClient.booking_confirmation_tokens.findUnique = jest.fn().mockResolvedValue({
      id: 1, token: 'tkn', booking_id: 42, used: false, expires_at: new Date(Date.now() + 60_000), action: 'cancel',
      booking: { id: 42, store_id: 1, booking_number: 'BKG-42', date: new Date('2026-07-18T00:00:00Z'), start_time: '10:00', end_time: '11:00', customer: { first_name: 'Juan', last_name: 'Pérez' }, product: { name: 'Plan' } },
    });

    await service.processToken('tkn');
    expect(rawClient.$executeRaw.mock.calls[0].slice(1)).toEqual([4, 3, 1]);
    expect(updateCalls.find((c) => c.kind === 'booking')?.data.status).toBe('cancelled');
  });

  it('QUI-1060: a cancel link opened after the booking was already cancelled gives no seats back', async () => {
    const { service, rawClient, emits, bookingState } = buildService({ slotAvailable: true });
    bookingState.status = 'cancelled'; // staff or the auto-cancel job got there first
    rawClient.bookings.findFirst.mockResolvedValue({ store_id: 1, departure_id: 3, pax_adults: 2, pax_children: 2 });
    rawClient.booking_confirmation_tokens.findUnique = jest.fn().mockResolvedValue({
      id: 1, token: 'tkn', booking_id: 42, used: false, expires_at: new Date(Date.now() + 60_000), action: 'cancel',
      booking: { id: 42, store_id: 1, booking_number: 'BKG-42', date: new Date('2026-07-18T00:00:00Z'), start_time: '10:00', end_time: '11:00', customer: { first_name: 'Juan', last_name: 'Pérez' }, product: { name: 'Plan' } },
    });

    await expect(service.processToken('tkn')).rejects.toMatchObject({ errorCode: 'BOOK_CONFIRM_003' });
    expect(rawClient.$executeRaw).not.toHaveBeenCalled();
    expect(bookingState.status).toBe('cancelled');
    expect(emits).toEqual([]);
  });

  it('QUI-1060: two cancel links on the same booking give its seats back only once', async () => {
    const { service, rawClient, bookingState } = buildService({ slotAvailable: true });
    rawClient.bookings.findFirst.mockResolvedValue({ store_id: 1, departure_id: 3, pax_adults: 2, pax_children: 0 });
    rawClient.booking_confirmation_tokens.findUnique = jest.fn().mockResolvedValue({
      id: 1, token: 'tkn', booking_id: 42, used: false, expires_at: new Date(Date.now() + 60_000), action: 'cancel',
      booking: { id: 42, store_id: 1, booking_number: 'BKG-42', date: new Date('2026-07-18T00:00:00Z'), start_time: '10:00', end_time: '11:00', customer: { first_name: 'Juan', last_name: 'Pérez' }, product: { name: 'Plan' } },
    });

    await service.processToken('tkn');
    await expect(service.processToken('tkn')).rejects.toMatchObject({ errorCode: 'BOOK_CONFIRM_003' });
    expect(rawClient.$executeRaw).toHaveBeenCalledTimes(1);
    expect(bookingState.status).toBe('cancelled');
  });

  it('QUI-1060: a confirm link does not revive a cancelled booking', async () => {
    const { service, bookingState, emits } = buildService({ slotAvailable: true });
    bookingState.status = 'cancelled';
    await expect(service.processToken('tkn')).rejects.toMatchObject({ errorCode: 'BOOK_CONFIRM_003' });
    expect(bookingState.status).toBe('cancelled');
    expect(emits).toEqual([]);
  });

  it('throws BOOK_CONFIRM_001 when token is expired', async () => {
    const { service } = buildService({ slotAvailable: true });
    (service as any).prisma.withoutScope().booking_confirmation_tokens.findUnique =
      jest.fn().mockResolvedValue({
        id: 1,
        token: 'tkn',
        booking_id: 42,
        used: false,
        expires_at: new Date(Date.now() - 60_000),
        action: 'confirm',
        booking: { id: 42 },
      });
    await expect(service.processToken('tkn')).rejects.toBeInstanceOf(
      VendixHttpException,
    );
  });

  it('throws BOOK_CONFIRM_002 when token is already used', async () => {
    const { service } = buildService({ slotAvailable: true });
    (service as any).prisma.withoutScope().booking_confirmation_tokens.findUnique =
      jest.fn().mockResolvedValue({
        id: 1,
        token: 'tkn',
        booking_id: 42,
        used: true,
        expires_at: new Date(Date.now() + 60_000),
        action: 'confirm',
        booking: { id: 42 },
      });
    await expect(service.processToken('tkn')).rejects.toBeInstanceOf(
      VendixHttpException,
    );
  });
});