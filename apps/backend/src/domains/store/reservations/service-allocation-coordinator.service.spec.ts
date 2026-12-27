import { VendixHttpException } from '../../../common/errors';
import { ServiceAllocationCoordinator } from './service-allocation-coordinator.service';
import { BusinessHoursService } from './business-hours/business-hours.service';
import { matchesWhere } from '../../../testing/prisma-where-matcher';

describe('ServiceAllocationCoordinator.allocateBooking', () => {
  const STORE_ID = 1;
  const PROVIDER_ID = 7;
  const STATION_ID = 3;
  const BOOKING_ID = 100;

  // Future date (UTC midnight, 21 days ahead) so `startAt <= now` never trips.
  const target = new Date();
  target.setUTCDate(target.getUTCDate() + 21);
  const date = target.toISOString().slice(0, 10);
  const weekday = new Date(`${date}T00:00:00.000Z`).getUTCDay();

  const dayOf = (offset: number) => {
    const d = new Date(`${date}T00:00:00.000Z`);
    d.setUTCDate(d.getUTCDate() + offset);
    return d;
  };
  const prevWeekday = (weekday + 6) % 7;
  const addDay = (d: string) => new Date(new Date(`${d}T00:00:00.000Z`).getTime() + 86_400_000).toISOString().slice(0, 10);

  function build(options: {
    requiresStation?: boolean;
    legacyOverlapId?: number;
    legacyRows?: any[];
    duration?: number;
    station?: Record<string, unknown>;
    daily?: { start_time: string; end_time: string };
    dailyWeekday?: number;
    storeDaily?: { start_time: string; end_time: string } | null;
    stationRows?: any[];
    /** Parte 1: the provider works the store hours instead of its own rows. */
    providerUsesStoreHours?: boolean;
    providerRows?: any[];
  } = {}) {
    const { requiresStation = true, legacyOverlapId = BOOKING_ID, duration = 60 } = options;
    const dailyWeekday = options.dailyWeekday ?? weekday;
    const daily = options.daily ?? { start_time: '08:00', end_time: '18:00' };
    const tx: any = {
      products: {
        findFirst: jest.fn().mockResolvedValue({
          id: 5,
          product_type: 'service',
          requires_station: requiresStation,
          booking_mode: 'provider_required',
          buffer_minutes: 0,
          service_duration_minutes: duration,
        }),
      },
      service_stations: { findFirst: jest.fn().mockResolvedValue({ id: STATION_ID, ...options.station }), findMany: jest.fn().mockResolvedValue([]) },
      service_station_services: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      service_station_providers: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      provider_services: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      service_providers: {
        findFirst: jest.fn().mockResolvedValue({ id: PROVIDER_ID }),
        findMany: jest.fn().mockResolvedValue([
          { id: PROVIDER_ID, store_id: STORE_ID, uses_store_hours: options.providerUsesStoreHours ?? false },
        ]),
      },
      product_variants: { findFirst: jest.fn() },
      service_station_schedules: {
        findMany: jest.fn().mockResolvedValue(options.stationRows ?? [{ weekday: dailyWeekday, ...daily }]),
      },
      service_station_exceptions: { findMany: jest.fn().mockResolvedValue([]) },
      store_settings: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      provider_schedules: {
        findMany: jest.fn().mockResolvedValue(
          (options.providerRows ?? [{ day_of_week: dailyWeekday, ...daily }]).map((row) => ({ provider_id: PROVIDER_ID, ...row })),
        ),
      },
      provider_exceptions: { findMany: jest.fn().mockResolvedValue([]) },
      service_allocations: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 900 }),
      },
      bookings: {
        // Emulates the DB: the legacy booking is only returned when it is not excluded.
        findMany: jest.fn(({ where }: any) => {
          const excluded = where?.id?.not;
          if (excluded === legacyOverlapId) return Promise.resolve([]);
          return Promise.resolve(options.legacyRows ?? [{ date: dayOf(0), end_date: null, start_time: '10:00', end_time: '11:00' }]);
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma: any = {
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const businessHours: any = {
      loadStoreWindows: jest
        .fn()
        .mockResolvedValue(
          options.storeDaily === null
            ? new Map()
            : new Map([[dailyWeekday, [options.storeDaily ?? daily]]]),
        ),
    };
    // The REAL provider-blocks reader (Parte 1) over the mocked tx and store windows.
    businessHours.loadProviderBlocks = BusinessHoursService.prototype.loadProviderBlocks;
    const coordinator = new ServiceAllocationCoordinator(prisma, businessHours);
    return { coordinator, tx };
  }

  const baseInput = {
    storeId: STORE_ID,
    bookingId: BOOKING_ID,
    productId: 5,
    stationId: STATION_ID,
    providerId: PROVIDER_ID,
    date,
    startTime: '10:00',
    endTime: '11:00',
  };

  it('does not throw when excludeBookingId matches the overlapping legacy booking', async () => {
    const { coordinator, tx } = build();
    const result = await coordinator.allocateBooking(tx, { ...baseInput, excludeBookingId: BOOKING_ID });

    expect(result).toMatchObject({ id: 900, station_id: STATION_ID, provider_id: PROVIDER_ID });
    const where = tx.bookings.findMany.mock.calls[0][0].where;
    expect(where.store_id).toBe(STORE_ID);
    expect(where.id).toEqual({ not: BOOKING_ID });
    expect(tx.bookings.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: BOOKING_ID, store_id: STORE_ID },
        data: { service_allocation_id: 900 },
      }),
    );
  });

  it('throws STATION_003 when the legacy overlap is not excluded', async () => {
    const { coordinator, tx } = build();
    const promise = coordinator.allocateBooking(tx, baseInput);

    await expect(promise).rejects.toBeInstanceOf(VendixHttpException);
    await expect(promise).rejects.toMatchObject({
      errorCode: 'STATION_003',
    });
    expect(tx.service_allocations.create).not.toHaveBeenCalled();
  });

  describe('QUI-1095 — comprobación sin escribir (checkBooking)', () => {
    const { bookingId: _unused, ...checkInput } = baseInput;
    const writes = (tx: any) => [
      tx.service_allocations.create,
      tx.service_allocations.updateMany,
      tx.bookings.updateMany,
    ];

    it('estación libre: pasa sin crear asignación ni tocar ninguna fila', async () => {
      const { coordinator, tx } = build({ legacyRows: [] });
      await expect(coordinator.checkBooking(tx, checkInput)).resolves.toBeUndefined();
      for (const write of writes(tx)) expect(write).not.toHaveBeenCalled();
    });

    it('estación ocupada: STATION_002, igual que la asignación real, sin escribir', async () => {
      const { coordinator, tx } = build({ legacyRows: [] });
      tx.service_allocations.findMany.mockResolvedValue([{ station_id: STATION_ID, provider_id: null }]);
      await expect(coordinator.checkBooking(tx, checkInput)).rejects.toMatchObject({ errorCode: 'STATION_002' });
      for (const write of writes(tx)) expect(write).not.toHaveBeenCalled();
      // Rows the real allocation would first expire do not count as occupied.
      expect(JSON.stringify(tx.service_allocations.findMany.mock.calls[0][0].where)).toContain('expires_at');
    });

    it('sin estación elegible: STATION_012, sin escribir', async () => {
      const { coordinator, tx } = build({ legacyRows: [] });
      await expect(coordinator.checkBooking(tx, { ...checkInput, stationId: undefined })).rejects.toMatchObject({ errorCode: 'STATION_012' });
      for (const write of writes(tx)) expect(write).not.toHaveBeenCalled();
    });
  });

  describe('QUI-1413 — mover una reserva hecha del servicio propio de la estación', () => {
    const moved = { ...baseInput, excludeBookingId: BOOKING_ID };
    const terms = {
      product_id: 5,
      rental_pricing_mode: 'station_rate',
      duration_minutes: 60,
      rules: { rental_block_minutes: 60, rental_block_price: '80000', booking_duration_mode: 'free' },
      rate_windows: [],
    };
    const accepted = (tx: any, stationId = STATION_ID) =>
      tx.service_allocations.findFirst.mockResolvedValue({ station_id: stationId, station_terms: terms });

    it('la estación dejó de reservarse (sin vínculo): se mueve y conserva sus condiciones', async () => {
      const { coordinator, tx } = build({ station: { booking_duration_mode: 'free', booking_product_id: 5 } });
      tx.service_station_services.findFirst.mockResolvedValue(null);
      accepted(tx);
      await expect(coordinator.allocateBooking(tx, moved)).resolves.toMatchObject({ id: 900 });
      expect(tx.service_allocations.create.mock.calls[0][0].data.station_terms).toEqual(terms);
    });

    it('la estación pasó de 60 a 45 minutos: la reserva de 60 se valida con el bloque con que se hizo', async () => {
      const { coordinator, tx } = build({ station: { booking_duration_mode: 'free', rental_block_minutes: 45, booking_product_id: 5 } });
      accepted(tx);
      await expect(coordinator.allocateBooking(tx, moved)).resolves.toMatchObject({ id: 900 });
    });

    it('la estación pasó a duración fija de 90: la reserva de 60 conserva su duración', async () => {
      const { coordinator, tx } = build({ duration: 90, station: { booking_duration_mode: 'fixed', booking_product_id: 5 } });
      tx.service_allocations.findFirst.mockResolvedValue({
        station_id: STATION_ID,
        station_terms: { ...terms, rules: { ...terms.rules, booking_duration_mode: 'fixed' } },
      });
      await expect(coordinator.allocateBooking(tx, moved)).resolves.toMatchObject({ id: 900 });
    });

    it('la reserva de un servicio manual hecha antes de activar la estación conserva sus condiciones al moverse', async () => {
      const { coordinator, tx } = build({ station: { booking_duration_mode: 'free', rental_block_minutes: 45, booking_product_id: 99 } });
      const manual = { ...terms, manual_service: true };
      tx.service_allocations.findFirst.mockResolvedValue({ station_id: STATION_ID, station_terms: manual });
      await expect(coordinator.allocateBooking(tx, moved)).resolves.toMatchObject({ id: 900 });
      expect(tx.service_allocations.create.mock.calls[0][0].data.station_terms).toEqual(manual);
    });

    describe('reserva nueva de un servicio que no es el propio de la estación', () => {
      const half = { booking_prepay_mode: 'partial', booking_prepay_percent: '50', cancel_refund_hours: 24, cancel_retention_mode: 'all' };
      const book = async (station: Record<string, unknown>, input: Record<string, unknown> = {}) => {
        const { coordinator, tx } = build({ legacyRows: [], station: { booking_duration_mode: 'free', booking_product_id: 99, ...half, ...station } });
        tx.service_station_rate_windows = { findMany: jest.fn().mockResolvedValue([]) };
        await coordinator.allocateBooking(tx, { ...baseInput, ...input });
        return tx.service_allocations.create.mock.calls[0][0].data.station_terms;
      };

      it('la estación se reserva: guarda el abono y el plazo de hoy, sin tocar el precio del servicio', async () => {
        const saved = await book({ is_bookable: true }, { endTime: '12:00' });
        expect(saved).toMatchObject({ product_id: 5, manual_service: true, duration_minutes: 120, rules: { booking_prepay_mode: 'partial', booking_prepay_percent: '50', cancel_refund_hours: 24 } });
      });

      it('la estación sola, sin servicio, también las guarda', async () => {
        expect(await book({ is_bookable: true, service_optional: true }, { productId: null })).toMatchObject({ product_id: null, manual_service: true });
      });

      it('su servicio propio no queda marcado como manual y una estación que no se reserva no guarda nada', async () => {
        expect(await book({ is_bookable: true, booking_product_id: 5 })).not.toHaveProperty('manual_service');
        expect(await book({ is_bookable: false, booking_product_id: null })).toBeUndefined();
      });
    });

    it('una reserva nueva o de otra estación sigue exigiendo el vínculo (STATION_001)', async () => {
      const { coordinator, tx } = build();
      tx.service_station_services.findFirst.mockResolvedValue(null);
      await expect(coordinator.allocateBooking(tx, moved)).rejects.toMatchObject({ errorCode: 'STATION_001' });
      accepted(tx, 99);
      await expect(coordinator.allocateBooking(tx, moved)).rejects.toMatchObject({ errorCode: 'STATION_001' });
    });
  });

  describe('QUI-1168 — proveedor con servicios simultáneos', () => {
    const concurrent = (tx: any) =>
      tx.service_providers.findFirst.mockResolvedValue({ id: PROVIDER_ID, allows_concurrent_services: true });

    it('encendido: una reserva previa (legacy) del proveedor a la misma hora no bloquea y la asignación se marca', async () => {
      const { coordinator, tx } = build();
      concurrent(tx);
      await expect(coordinator.allocateBooking(tx, baseInput)).resolves.toMatchObject({ id: 900, provider_id: PROVIDER_ID });
      expect(tx.service_allocations.create.mock.calls[0][0].data).toMatchObject({ provider_id: PROVIDER_ID, provider_concurrent: true });
    });

    it('encendido: el proveedor ocupado en otra estación se agenda; la misma estación sigue ocupada (capacidad)', async () => {
      const { coordinator, tx } = build();
      concurrent(tx);
      tx.service_allocations.findMany.mockResolvedValue([{ station_id: 9, provider_id: PROVIDER_ID }]);
      await expect(coordinator.allocateBooking(tx, baseInput)).resolves.toMatchObject({ id: 900 });

      tx.service_allocations.findMany.mockResolvedValue([{ station_id: STATION_ID, provider_id: PROVIDER_ID }]);
      await expect(coordinator.allocateBooking(tx, baseInput)).rejects.toMatchObject({ errorCode: 'STATION_002' });
    });

    it('apagado: el mismo cruce sigue rechazándose con STATION_003 y la asignación no se marca', async () => {
      const { coordinator, tx } = build();
      tx.service_providers.findFirst.mockResolvedValue({ id: PROVIDER_ID, allows_concurrent_services: false });
      tx.service_allocations.findMany.mockResolvedValue([{ station_id: 9, provider_id: PROVIDER_ID }]);
      await expect(coordinator.allocateBooking(tx, baseInput)).rejects.toMatchObject({ errorCode: 'STATION_003' });

      const ok = build();
      await expect(ok.coordinator.allocateBooking(ok.tx, { ...baseInput, excludeBookingId: BOOKING_ID })).resolves.toMatchObject({ id: 900 });
      expect(ok.tx.service_allocations.create.mock.calls[0][0].data).not.toHaveProperty('provider_concurrent');
    });

    it('walk-in: encendido no lo bloquea otra atención del proveedor; apagado sigue con STATION_003', async () => {
      const session = { storeId: STORE_ID, sessionId: 50, stationId: STATION_ID, providerId: PROVIDER_ID, startAt: dayOf(1), endAt: new Date(dayOf(1).getTime() + 3_600_000) };
      const on = build();
      concurrent(on.tx);
      on.tx.service_allocations.findFirst = jest.fn(({ where }: any) =>
        Promise.resolve(where.OR.some((c: any) => c.provider_id === PROVIDER_ID) ? { station_id: 9, provider_id: PROVIDER_ID } : null),
      );
      await expect(on.coordinator.allocateSession(on.tx, session)).resolves.toMatchObject({ id: 900 });
      expect(on.tx.service_allocations.create.mock.calls[0][0].data).toMatchObject({ provider_concurrent: true });

      const off = build();
      off.tx.service_allocations.findFirst = jest.fn().mockResolvedValue({ station_id: 9, provider_id: PROVIDER_ID });
      await expect(off.coordinator.allocateSession(off.tx, session)).rejects.toMatchObject({ errorCode: 'STATION_003' });
    });
  });

  describe('QUI-1167 — reserva de una estación sin servicio (productId null)', () => {
    const stationOnly = { ...baseInput, productId: null, excludeBookingId: BOOKING_ID };

    it('una estación marcada «Usar sin servicio» se reserva sin producto: no lee el producto ni sus vínculos', async () => {
      const { coordinator, tx } = build({ station: { service_optional: true, booking_duration_mode: 'fixed' } });
      await expect(coordinator.allocateBooking(tx, stationOnly)).resolves.toMatchObject({ id: 900, station_id: STATION_ID, provider_id: PROVIDER_ID });
      expect(tx.products.findFirst).not.toHaveBeenCalled();
      expect(tx.service_station_services.findFirst).not.toHaveBeenCalled();
      expect(tx.provider_services.findFirst).not.toHaveBeenCalled();
      // The provider still has to belong to the station.
      expect(tx.service_station_providers.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { store_id: STORE_ID, station_id: STATION_ID, provider_id: PROVIDER_ID },
      }));
    });

    it('una estación sin la marca rechaza la reserva sin servicio', async () => {
      const { coordinator, tx } = build({ station: { service_optional: false } });
      await expect(coordinator.allocateBooking(tx, stationOnly)).rejects.toMatchObject({
        errorCode: 'STATION_001', message: 'Esta estación requiere un servicio para reservarla.',
      });
      expect(tx.service_allocations.create).not.toHaveBeenCalled();
    });

    it('sin estación indicada o con variante no hay reserva sin servicio (no hay asignación automática sin servicio)', async () => {
      const { coordinator, tx } = build({ station: { service_optional: true } });
      await expect(coordinator.allocateBooking(tx, { ...stationOnly, stationId: null })).rejects.toMatchObject({ errorCode: 'STATION_009' });
      await expect(coordinator.allocateBooking(tx, { ...stationOnly, productVariantId: 4 })).rejects.toMatchObject({ errorCode: 'STATION_009' });
      expect(tx.service_stations.findMany).not.toHaveBeenCalled();
    });

    it('la duración sigue los bloques de alquiler de la estación', async () => {
      const { coordinator, tx } = build({ station: { service_optional: true, rental_block_minutes: 45 } });
      await expect(coordinator.allocateBooking(tx, stationOnly)).rejects.toMatchObject({ errorCode: 'STATION_009' });
      const ok = build({ station: { service_optional: true, rental_block_minutes: 30 } });
      await expect(ok.coordinator.allocateBooking(ok.tx, stationOnly)).resolves.toMatchObject({ id: 900 });
    });

    it('sin responsable: la estación con personal activo y sin «Usar sin responsable» lo exige; con la marca no', async () => {
      const { coordinator, tx } = build({ station: { service_optional: true, provider_optional: false } });
      await expect(coordinator.allocateBooking(tx, { ...stationOnly, providerId: null })).rejects.toMatchObject({
        errorCode: 'STATION_001', message: 'Esta estación exige un responsable. Elige quién la atiende.',
      });
      expect(tx.service_station_providers.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { store_id: STORE_ID, station_id: STATION_ID, provider: { is_active: true } },
      }));

      const optional = build({ station: { service_optional: true, provider_optional: true } });
      await expect(optional.coordinator.allocateBooking(optional.tx, { ...stationOnly, providerId: null })).resolves.toMatchObject({ id: 900, provider_id: null });

      const noStaff = build({ station: { service_optional: true, provider_optional: false } });
      noStaff.tx.service_station_providers.findFirst.mockResolvedValue(null);
      await expect(noStaff.coordinator.allocateBooking(noStaff.tx, { ...stationOnly, providerId: null })).resolves.toMatchObject({ id: 900 });
    });

    it('la ocupación de la estación se sigue aplicando', async () => {
      const { coordinator, tx } = build({ station: { service_optional: true } });
      tx.service_allocations.findMany.mockResolvedValue([{ station_id: STATION_ID, provider_id: null }]);
      await expect(coordinator.allocateBooking(tx, stationOnly)).rejects.toMatchObject({ errorCode: 'STATION_002' });
    });

    it('no regresión: con producto, la estación marcada sigue exigiendo el vínculo del servicio', async () => {
      const { coordinator, tx } = build({ station: { service_optional: true } });
      tx.service_station_services.findFirst.mockResolvedValue(null);
      await expect(coordinator.allocateBooking(tx, { ...baseInput, excludeBookingId: BOOKING_ID })).rejects.toMatchObject({ errorCode: 'STATION_001' });
    });
  });

  it('returns null when the product does not require a station', async () => {
    const { coordinator, tx } = build({ requiresStation: false });
    const result = await coordinator.allocateBooking(tx, baseInput);

    expect(result).toBeNull();
    expect(tx.service_stations.findFirst).not.toHaveBeenCalled();
    expect(tx.service_allocations.create).not.toHaveBeenCalled();
    expect(tx.bookings.findMany).not.toHaveBeenCalled();
  });

  describe('asignación automática de estación', () => {
    const station = (id: number, openSessions: number) => ({ id, _count: { service_sessions_station_fkey: openSessions } });

    it('pickStation filtra elegibles y desempata por menos atenciones abiertas y luego id', async () => {
      const { coordinator, tx } = build();
      tx.service_stations.findMany.mockResolvedValue([station(9, 1), station(6, 0), station(4, 1), station(5, 0)]);
      const startAt = new Date('2030-01-01T10:00:00Z');
      const endAt = new Date('2030-01-01T11:00:00Z');

      await expect(coordinator.pickStation(tx, { storeId: STORE_ID, productId: 5, providerId: PROVIDER_ID, startAt, endAt })).resolves.toBe(5);

      const where = tx.service_stations.findMany.mock.calls[0][0].where;
      expect(where).toMatchObject({
        store_id: STORE_ID,
        status: 'active',
        capacity: 1,
        service_station_services_station_fkey: { some: { product_id: 5 } },
        service_station_providers_station_fkey: { some: { provider_id: PROVIDER_ID } },
        service_allocations_station_fkey: {
          none: expect.objectContaining({
            state: { in: ['held', 'payment_pending', 'confirmed', 'in_service'] },
            start_at: { lt: endAt },
            end_at: { gt: startAt },
          }),
        },
      });
    });

    it('pickStation devuelve null si no hay estación elegible', async () => {
      const { coordinator, tx } = build();
      await expect(
        coordinator.pickStation(tx, { storeId: STORE_ID, productId: 5, startAt: new Date(), endAt: new Date(Date.now() + 3600_000) }),
      ).resolves.toBeNull();
      expect(tx.service_stations.findMany.mock.calls[0][0].where.service_station_providers_station_fkey).toBeUndefined();
    });

    it('pickStation de un walk-in descarta estaciones con atención abierta o pausada y las ya intentadas', async () => {
      const { coordinator, tx } = build();
      tx.service_stations.findMany.mockResolvedValue([station(6, 0)]);
      await coordinator.pickStation(tx, {
        storeId: STORE_ID, productId: 5, startAt: new Date(), endAt: new Date(Date.now() + 3600_000), requireIdle: true, excludeStationIds: [4],
      });

      const where = tx.service_stations.findMany.mock.calls[0][0].where;
      expect(where.service_sessions_station_fkey).toEqual({ none: { status: { in: ['open', 'paused'] } } });
      expect(where.id).toEqual({ notIn: [4] });
    });

    it('pickStation de una reserva no descarta estaciones ocupadas ahora', async () => {
      const { coordinator, tx } = build();
      await expect(coordinator.allocateBooking(tx, { ...baseInput, stationId: undefined })).rejects.toMatchObject({ errorCode: 'STATION_012' });
      const where = tx.service_stations.findMany.mock.calls[0][0].where;
      expect(where.service_sessions_station_fkey).toBeUndefined();
      expect(where.id).toBeUndefined();
    });

    it('una reserva sin estación usa la estación asignada automáticamente', async () => {
      const { coordinator, tx } = build();
      tx.service_stations.findMany.mockResolvedValue([station(8, 0)]);
      const result = await coordinator.allocateBooking(tx, { ...baseInput, stationId: undefined, excludeBookingId: BOOKING_ID });

      expect(result).toMatchObject({ id: 900, station_id: 8 });
      expect(tx.service_stations.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 8 }) }));
      expect(tx.service_allocations.create).toHaveBeenCalledWith({ data: expect.objectContaining({ station_id: 8 }), select: { id: true } });
    });

    describe('estación preferida del proveedor (S10, D3)', () => {
      const withPreferred = (preferredId: number | null) => {
        const ctx = build();
        ctx.tx.service_providers.findFirst.mockResolvedValue({ id: PROVIDER_ID, default_station_id: preferredId });
        return ctx;
      };

      it('usa la estación preferida del proveedor antes que la asignación automática, con los mismos filtros', async () => {
        const { coordinator, tx } = withPreferred(8);
        tx.service_stations.findFirst.mockResolvedValue({ id: 8 });
        tx.service_stations.findMany.mockResolvedValue([station(4, 0)]);
        const result = await coordinator.allocateBooking(tx, { ...baseInput, stationId: undefined, excludeBookingId: BOOKING_ID });

        expect(result).toMatchObject({ id: 900, station_id: 8, provider_id: PROVIDER_ID });
        expect(tx.service_stations.findMany).not.toHaveBeenCalled();
        const where = tx.service_stations.findFirst.mock.calls[0][0].where;
        expect(where).toMatchObject({
          id: 8,
          store_id: STORE_ID,
          status: 'active',
          capacity: 1,
          service_station_services_station_fkey: { some: { product_id: 5 } },
          service_station_providers_station_fkey: { some: { provider_id: PROVIDER_ID } },
          service_allocations_station_fkey: { none: expect.objectContaining({ start_at: expect.any(Object), end_at: expect.any(Object) }) },
        });
        expect(tx.service_allocations.create).toHaveBeenCalledWith({ data: expect.objectContaining({ station_id: 8 }), select: { id: true } });
      });

      it('cae a la asignación automática cuando la preferida no sirve (no presta el servicio u ocupada)', async () => {
        const { coordinator, tx } = withPreferred(8);
        tx.service_stations.findFirst.mockResolvedValueOnce(null);
        tx.service_stations.findMany.mockResolvedValue([station(4, 0)]);
        const result = await coordinator.allocateBooking(tx, { ...baseInput, stationId: undefined, excludeBookingId: BOOKING_ID });

        expect(result).toMatchObject({ id: 900, station_id: 4 });
        expect(tx.service_stations.findMany).toHaveBeenCalledTimes(1);
      });

      it('sin estación preferida el comportamiento no cambia', async () => {
        const { coordinator, tx } = withPreferred(null);
        tx.service_stations.findMany.mockResolvedValue([station(4, 0)]);
        const result = await coordinator.allocateBooking(tx, { ...baseInput, stationId: undefined, excludeBookingId: BOOKING_ID });

        expect(result).toMatchObject({ station_id: 4 });
        // Only the later station load uses findFirst; no preference probe.
        expect(tx.service_stations.findFirst).toHaveBeenCalledTimes(1);
      });

      it('con estación indicada la preferida del proveedor se ignora', async () => {
        const { coordinator, tx } = withPreferred(8);
        const result = await coordinator.allocateBooking(tx, { ...baseInput, excludeBookingId: BOOKING_ID });
        expect(result).toMatchObject({ station_id: STATION_ID });
      });
    });

    it('una reserva sin estación y sin ninguna elegible mantiene STATION_012', async () => {
      const { coordinator, tx } = build();
      await expect(coordinator.allocateBooking(tx, { ...baseInput, stationId: undefined })).rejects.toMatchObject({ errorCode: 'STATION_012' });
      expect(tx.service_allocations.create).not.toHaveBeenCalled();
    });

    it('con estación indicada no consulta la asignación automática', async () => {
      const { coordinator, tx } = build();
      await coordinator.allocateBooking(tx, { ...baseInput, excludeBookingId: BOOKING_ID });
      expect(tx.service_stations.findMany).not.toHaveBeenCalled();
    });

    it('QUI-1100: al reprogramar deja fuera solo la propia reserva; la asignación de una sesión (booking_id NULL) sigue contando', async () => {
      const { coordinator, tx } = build();
      await coordinator.allocateBooking(tx, { ...baseInput, excludeBookingId: BOOKING_ID });
      const where = tx.service_allocations.findMany.mock.calls[0][0].where;
      // A top-level `booking_id: { not }` is `booking_id <> X` in SQL: it drops the NULL (session) owners.
      expect(where).not.toHaveProperty('booking_id');
      expect(where.AND).toContainEqual({ OR: [{ booking_id: null }, { booking_id: { not: BOOKING_ID } }] });
    });
  });

  describe('horarios nocturnos (S21)', () => {
    const overnight = { start_time: '20:00', end_time: '03:00' };
    const noLegacy = { legacyRows: [] };

    it('allocates 23:00-01:00 as one interval that crosses midnight', async () => {
      const { coordinator, tx } = build({ ...noLegacy, daily: overnight, duration: 120 });
      const result = await coordinator.allocateBooking(tx, { ...baseInput, startTime: '23:00', endTime: '01:00' });

      expect(result).toMatchObject({ id: 900, end_time: '01:00', end_date: addDay(date), is_open_ended: false });
      const data = tx.service_allocations.create.mock.calls[0][0].data;
      expect(data.end_at.getTime() - data.start_at.getTime()).toBe(120 * 60_000);
    });

    it('accepts a 01:00 start covered by the previous weekday overnight block', async () => {
      const { coordinator, tx } = build({ ...noLegacy, daily: overnight, dailyWeekday: prevWeekday });
      const result = await coordinator.allocateBooking(tx, { ...baseInput, startTime: '01:00', endTime: '02:00' });

      expect(result).toMatchObject({ id: 900, end_date: null });
    });

    it('rejects a booking that runs past the overnight block close with STATION_016', async () => {
      const { coordinator, tx } = build({ ...noLegacy, daily: overnight });
      await expect(
        coordinator.allocateBooking(tx, { ...baseInput, startTime: '23:00', endTime: '04:00', endDate: addDay(date) }),
      ).rejects.toMatchObject({ errorCode: 'STATION_009' });
      await expect(
        coordinator.allocateBooking(tx, { ...baseInput, startTime: '02:30', endTime: '03:30' }),
      ).rejects.toMatchObject({ errorCode: 'STATION_016' });
      expect(tx.service_allocations.create).not.toHaveBeenCalled();
    });

    describe('el horario propio de la estación manda (S8, D2)', () => {
      const stationNight = { start_time: '22:00', end_time: '02:00' };
      const storeCloses2359 = { start_time: '08:00', end_time: '23:59' };

      it('allows 22:00-01:00 on a station with its own overnight schedule although the store closes 23:59', async () => {
        const { coordinator, tx } = build({ ...noLegacy, daily: stationNight, storeDaily: storeCloses2359, duration: 180 });
        const result = await coordinator.allocateBooking(tx, { ...baseInput, startTime: '22:00', endTime: '01:00' });

        expect(result).toMatchObject({ id: 900, end_time: '01:00', end_date: addDay(date) });
        expect(tx.service_allocations.create).toHaveBeenCalledTimes(1);
      });

      it('a station with its own schedule is bookable at night even when the store never configured hours (legacy 08-18 does not apply)', async () => {
        const { coordinator, tx } = build({ ...noLegacy, daily: stationNight, storeDaily: null, duration: 180 });
        const result = await coordinator.allocateBooking(tx, { ...baseInput, startTime: '22:00', endTime: '01:00' });

        expect(result).toMatchObject({ id: 900, end_time: '01:00', end_date: addDay(date) });
        expect(tx.service_allocations.create).toHaveBeenCalledTimes(1);
      });

      it('a station without its own schedule is out of hours: STATION_016, never STATION_002', async () => {
        const { coordinator, tx } = build({ ...noLegacy, daily: stationNight, storeDaily: storeCloses2359, duration: 180, stationRows: [] });
        await expect(
          coordinator.allocateBooking(tx, { ...baseInput, startTime: '22:00', endTime: '01:00' }),
        ).rejects.toMatchObject({ errorCode: 'STATION_016' });
        expect(tx.service_allocations.create).not.toHaveBeenCalled();
      });

      it('outside the station schedule answers STATION_016', async () => {
        const { coordinator, tx } = build({ ...noLegacy, daily: stationNight, storeDaily: storeCloses2359, duration: 60 });
        await expect(
          coordinator.allocateBooking(tx, { ...baseInput, startTime: '12:00', endTime: '13:00' }),
        ).rejects.toMatchObject({ errorCode: 'STATION_016' });
      });

      it('a station exception inside the booking answers STATION_016', async () => {
        const { coordinator, tx } = build({ ...noLegacy });
        tx.service_station_exceptions.findMany.mockResolvedValue([{ id: 1 }]);
        await expect(coordinator.allocateBooking(tx, baseInput)).rejects.toMatchObject({ errorCode: 'STATION_016' });
      });

      it('a real overlap still answers STATION_002', async () => {
        const { coordinator, tx } = build({ ...noLegacy });
        tx.service_allocations.findMany.mockResolvedValue([{ station_id: STATION_ID, provider_id: null }]);
        await expect(coordinator.allocateBooking(tx, baseInput)).rejects.toMatchObject({ errorCode: 'STATION_002' });
      });

      it('a normal daytime booking is unchanged', async () => {
        const { coordinator, tx } = build({ ...noLegacy });
        await expect(coordinator.allocateBooking(tx, baseInput)).resolves.toMatchObject({ id: 900, end_date: null });
      });
    });

    it('keeps rejecting a daytime booking that exceeds the window', async () => {
      const { coordinator, tx } = build(noLegacy);
      await expect(
        coordinator.allocateBooking(tx, { ...baseInput, startTime: '17:30', endTime: '18:30' }),
      ).rejects.toMatchObject({ errorCode: 'STATION_016' });
    });

    it('free duration mode accepts multiples of the rental block only', async () => {
      const station = { booking_duration_mode: 'free', rental_block_minutes: 30 };
      const ok = build({ ...noLegacy, station });
      await expect(ok.coordinator.allocateBooking(ok.tx, { ...baseInput, startTime: '10:00', endTime: '11:30' })).resolves.toMatchObject({ id: 900 });
      const bad = build({ ...noLegacy, station });
      await expect(bad.coordinator.allocateBooking(bad.tx, { ...baseInput, startTime: '10:00', endTime: '10:45' })).rejects.toMatchObject({ errorCode: 'STATION_009' });
    });

    it('open-ended booking ends after open_end_block_minutes', async () => {
      const { coordinator, tx } = build({ ...noLegacy, station: { open_end_block_minutes: 120 } });
      const result = await coordinator.allocateBooking(tx, { ...baseInput, endTime: undefined, isOpenEnded: true });

      expect(result).toMatchObject({ end_time: '12:00', end_date: null, is_open_ended: true });
      expect(tx.bookings.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { service_allocation_id: 900, end_time: '12:00', end_date: null, is_open_ended: true } }),
      );
    });

    it('open-ended booking is capped at the station close, also across midnight', async () => {
      const day = build({ ...noLegacy, station: { open_end_block_minutes: 360 } });
      await expect(day.coordinator.allocateBooking(day.tx, { ...baseInput, startTime: '17:00', endTime: undefined, isOpenEnded: true }))
        .resolves.toMatchObject({ end_time: '18:00', end_date: null });
      const night = build({ ...noLegacy, daily: overnight, station: { open_end_block_minutes: 360 } });
      await expect(night.coordinator.allocateBooking(night.tx, { ...baseInput, startTime: '23:00', endTime: undefined, isOpenEnded: true }))
        .resolves.toMatchObject({ end_time: '03:00', end_date: addDay(date), is_open_ended: true });
    });

    it('a legacy overnight booking from the previous day blocks the provider with STATION_003', async () => {
      const { coordinator, tx } = build({
        daily: overnight,
        dailyWeekday: prevWeekday,
        legacyRows: [{ date: dayOf(-1), end_date: null, start_time: '22:00', end_time: '02:00' }],
      });
      await expect(coordinator.allocateBooking(tx, { ...baseInput, startTime: '01:00', endTime: '02:00' })).rejects.toMatchObject({ errorCode: 'STATION_003' });
    });
  });

  describe('Parte 1 — provider that works the store hours', () => {
    it('allocates with no own rows: the store hours are its week', async () => {
      const { coordinator, tx } = build({ providerUsesStoreHours: true, providerRows: [] });
      await expect(coordinator.allocateBooking(tx, { ...baseInput, excludeBookingId: BOOKING_ID })).resolves.toMatchObject({
        provider_id: PROVIDER_ID,
      });
      expect(tx.provider_schedules.findMany).not.toHaveBeenCalled();
    });

    it('own schedule with no rows still rejects with STATION_003 (unchanged)', async () => {
      const { coordinator, tx } = build({ providerRows: [] });
      await expect(coordinator.allocateBooking(tx, { ...baseInput, excludeBookingId: BOOKING_ID })).rejects.toMatchObject({
        errorCode: 'STATION_003',
      });
    });

    it('rejects outside the inherited store hours although the station is open', async () => {
      const { coordinator, tx } = build({
        providerUsesStoreHours: true,
        providerRows: [{ day_of_week: weekday, start_time: '08:00', end_time: '18:00' }],
        storeDaily: { start_time: '08:00', end_time: '12:00' },
      });
      await expect(
        coordinator.allocateBooking(tx, { ...baseInput, startTime: '13:00', endTime: '14:00', excludeBookingId: BOOKING_ID }),
      ).rejects.toMatchObject({ errorCode: 'STATION_003' });
    });
  });
  // QUI-1060 (revisión) — la salida multi-día que ofrece la disponibilidad
  // (09:00 → 09:00 dos días después) no cabe en la ventana de un día: antes el
  // coordinador la rechazaba con STATION_016. Se valida que SALGA dentro de cada
  // calendario y que el tramo completo esté libre.
  describe('QUI-1060 — servicio de varios días con estación', () => {
    const everyDay = (start_time: string, end_time: string) =>
      [0, 1, 2, 3, 4, 5, 6].map((d) => ({ weekday: d, day_of_week: d, start_time, end_time }));
    const multiDay = (extra: Parameters<typeof build>[0] = {}) => {
      const built = build({
        duration: 2880,
        legacyRows: [],
        stationRows: everyDay('09:00', '18:00'),
        providerRows: everyDay('09:00', '18:00'),
        ...extra,
      });
      built.tx.service_station_exceptions.findMany.mockResolvedValue([]);
      return built;
    };
    const twoDaysLater = dayOf(2).toISOString().slice(0, 10);
    const departure = { ...baseInput, startTime: '09:00', endTime: '09:00', endDate: twoDaysLater };

    it('acepta la salida multi-día que ofrece la disponibilidad (sin STATION_016)', async () => {
      const { coordinator, tx } = multiDay();
      await expect(coordinator.allocateBooking(tx, departure)).resolves.toMatchObject({
        station_id: STATION_ID,
        provider_id: PROVIDER_ID,
        end_date: twoDaysLater,
      });
      const created = tx.service_allocations.create.mock.calls[0][0].data;
      expect(created.end_at.getTime() - created.start_at.getTime()).toBe(2880 * 60_000);
    });

    it('rechaza la salida antes de que abra la estación', async () => {
      const { coordinator, tx } = multiDay();
      await expect(
        coordinator.allocateBooking(tx, { ...departure, startTime: '07:00', endTime: '07:00' }),
      ).rejects.toMatchObject({ errorCode: 'STATION_016' });
    });

    it('rechaza la salida si el profesional no trabaja a esa hora', async () => {
      const { coordinator, tx } = multiDay({ providerRows: everyDay('12:00', '18:00') });
      await expect(coordinator.allocateBooking(tx, departure)).rejects.toMatchObject({ errorCode: 'STATION_003' });
    });

    // QUI-1155 — a 12 h service enters at any hour of the window and runs 12 h,
    // past the closing time: 15:00 → 03:00 of the next day.
    it('QUI-1155: acepta un servicio de 12 h que entra a las 15:00 y termina a las 03:00 del día siguiente', async () => {
      const { coordinator, tx } = multiDay({ duration: 720 });
      const nextDay = dayOf(1).toISOString().slice(0, 10);
      await expect(
        coordinator.allocateBooking(tx, { ...baseInput, startTime: '15:00', endTime: '03:00', endDate: nextDay }),
      ).resolves.toMatchObject({ station_id: STATION_ID, provider_id: PROVIDER_ID });
      const created = tx.service_allocations.create.mock.calls[0][0].data;
      expect(created.end_at.getTime() - created.start_at.getTime()).toBe(720 * 60_000);
    });

    it('QUI-1155: rechaza un servicio de 12 h que entra después del cierre de la estación', async () => {
      const { coordinator, tx } = multiDay({ duration: 720 });
      const nextDay = dayOf(1).toISOString().slice(0, 10);
      await expect(
        coordinator.allocateBooking(tx, { ...baseInput, startTime: '18:30', endTime: '06:30', endDate: nextDay }),
      ).rejects.toMatchObject({ errorCode: 'STATION_016' });
    });

    it('una reserva legada de varios días iniciada antes bloquea al profesional y se consulta', async () => {
      const { coordinator, tx } = multiDay({
        legacyRows: [{ date: dayOf(-3), end_date: dayOf(1), start_time: '09:00', end_time: '12:00' }],
      });
      await expect(coordinator.allocateBooking(tx, departure)).rejects.toMatchObject({ errorCode: 'STATION_003' });
      const where = tx.bookings.findMany.mock.calls[0][0].where;
      const [range, expiry, orderAlive] = where.AND;
      expect(range.OR).toEqual(
        expect.arrayContaining([{ date: { lt: dayOf(-1) }, end_date: { gte: dayOf(-1) } }]),
      );
      // The scan reaches the day the departure ends (bookings starting on it can overlap).
      expect(range.OR[0].date.lte.getTime()).toBeGreaterThanOrEqual(dayOf(2).getTime());
      expect(expiry).toEqual({ OR: [{ expires_at: null }, { expires_at: { gt: expect.any(Date) } }] });
      // QUI-1151: a legacy booking of a cancelled order does not block the provider.
      expect(orderAlive).toEqual({ OR: [{ order_id: null }, { order: { is: { state: { not: 'cancelled' } } } }] });
    });

    it('un servicio corto que se sale de la ventana sigue rechazado (sin alivio multi-día)', async () => {
      const { coordinator, tx } = multiDay({ duration: 120 });
      await expect(
        coordinator.allocateBooking(tx, { ...baseInput, startTime: '17:00', endTime: '19:00' }),
      ).rejects.toMatchObject({ errorCode: 'STATION_016' });
    });
  });

  describe('QUI-1151 — una asignación de reserva u orden cancelada no bloquea la estación', () => {
    const ACTIVE = ['held', 'payment_pending', 'confirmed', 'in_service'];
    // 10:00-11:00 Bogotá (UTC-5) on the target date: the slot `baseInput` books.
    const slotStart = new Date(`${date}T15:00:00.000Z`);
    const slotEnd = new Date(`${date}T16:00:00.000Z`);
    const booking = (status: string, orderState: string | null) => ({
      status,
      order_id: orderState ? 70 : null,
      order: orderState ? { state: orderState } : null,
    });

    /**
     * `service_allocations` as an in-memory table that evaluates the REAL `where`
     * and enforces the two `EXCLUDE USING gist` constraints of migration
     * 20261011120000 (same station, or same non-null provider, overlapping while
     * both rows are in an active state): a violating write throws 23P01 like PostgreSQL.
     */
    function withAllocationTable(tx: any, seed: any[]) {
      const rows: any[] = seed.map((row, index) => ({
        id: 500 + index,
        store_id: STORE_ID,
        provider_id: null,
        booking_id: null,
        session_id: null,
        booking: null,
        expires_at: null,
        state: 'confirmed',
        start_at: slotStart,
        end_at: slotEnd,
        ...row,
      }));
      const violates = () =>
        rows.some((a, i) =>
          rows.some((b, j) =>
            i < j &&
            a.store_id === b.store_id &&
            ACTIVE.includes(a.state) &&
            ACTIVE.includes(b.state) &&
            a.start_at < b.end_at &&
            b.start_at < a.end_at &&
            (a.station_id === b.station_id || (a.provider_id != null && a.provider_id === b.provider_id)),
          ),
        );
      const exclusionError = () => Object.assign(new Error('conflicting key value violates exclusion constraint'), { code: '23P01' });
      tx.service_allocations = {
        findMany: jest.fn(async ({ where }: any) => rows.filter((row) => matchesWhere(row, where))),
        findFirst: jest.fn(async ({ where }: any) => rows.find((row) => matchesWhere(row, where)) ?? null),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const hit = rows.filter((row) => matchesWhere(row, where));
          const before = hit.map((row) => ({ ...row }));
          hit.forEach((row) => Object.assign(row, data));
          if (violates()) {
            hit.forEach((row, i) => Object.assign(row, before[i]));
            throw exclusionError();
          }
          return { count: hit.length };
        }),
        create: jest.fn(async ({ data }: any) => {
          const row = { id: 900, booking: null, ...data };
          rows.push(row);
          if (violates()) {
            rows.pop();
            throw exclusionError();
          }
          return { id: row.id };
        }),
      };
      // Stations answer their relation filters (`none` over allocations) on the same table.
      const stationRow = (id: number) => ({
        id,
        store_id: STORE_ID,
        status: 'active',
        capacity: 1,
        service_allocations_station_fkey: rows.filter((row) => row.station_id === id),
        service_station_services_station_fkey: [{ product_id: 5 }],
        service_station_providers_station_fkey: [{ provider_id: PROVIDER_ID }],
        service_sessions_station_fkey: [],
      });
      tx.service_stations.findFirst = jest.fn(async ({ where }: any) => {
        const station = stationRow(STATION_ID);
        return matchesWhere(station, where) ? { id: STATION_ID } : null;
      });
      tx.service_stations.findMany = jest.fn(async ({ where }: any) => {
        const station = stationRow(STATION_ID);
        return matchesWhere(station, where) ? [{ id: STATION_ID, _count: { service_sessions_station_fkey: 0 } }] : [];
      });
      return rows;
    }

    it('reproduce el choque 23P01: la asignación activa de una orden cancelada se libera y la nueva se crea', async () => {
      const { coordinator, tx } = build({ legacyRows: [] });
      const rows = withAllocationTable(tx, [
        { station_id: STATION_ID, provider_id: PROVIDER_ID, booking_id: 41, booking: booking('confirmed', 'cancelled') },
      ]);

      const result = await coordinator.allocateBooking(tx, baseInput);

      expect(result).toMatchObject({ id: 900, station_id: STATION_ID, provider_id: PROVIDER_ID });
      expect(rows.find((row) => row.id === 500)).toMatchObject({ state: 'cancelled', expires_at: null });
      expect(rows.find((row) => row.id === 900)).toMatchObject({ state: 'confirmed', booking_id: BOOKING_ID });
    });

    it('la asignación de una reserva cancelada del mismo profesional en otra estación también se libera', async () => {
      const { coordinator, tx } = build({ legacyRows: [] });
      const rows = withAllocationTable(tx, [
        { station_id: 99, provider_id: PROVIDER_ID, booking_id: 42, booking: booking('cancelled', null) },
      ]);

      await expect(coordinator.allocateBooking(tx, baseInput)).resolves.toMatchObject({ id: 900 });
      expect(rows.find((row) => row.id === 500)?.state).toBe('cancelled');
    });

    it('sin estación indicada, la asignación automática elige la estación liberada (sin STATION_012)', async () => {
      const { coordinator, tx } = build({ legacyRows: [] });
      tx.service_providers.findFirst.mockResolvedValue({ id: PROVIDER_ID, default_station_id: STATION_ID });
      withAllocationTable(tx, [
        { station_id: STATION_ID, provider_id: PROVIDER_ID, booking_id: 41, booking: booking('confirmed', 'cancelled') },
      ]);

      await expect(coordinator.allocateBooking(tx, { ...baseInput, stationId: null })).resolves.toMatchObject({ station_id: STATION_ID });

      // Without a preferred station the automatic pick reads the same "occupied" rule.
      const second = build({ legacyRows: [] });
      withAllocationTable(second.tx, [
        { station_id: STATION_ID, provider_id: PROVIDER_ID, booking_id: 41, booking: booking('confirmed', 'cancelled') },
      ]);
      await expect(second.coordinator.allocateBooking(second.tx, { ...baseInput, stationId: null })).resolves.toMatchObject({ station_id: STATION_ID });
      expect(second.tx.service_stations.findMany).toHaveBeenCalled();
    });

    it('una reserva viva o una atención sin reserva siguen ocupando y no se tocan', async () => {
      const seeds: Array<Record<string, unknown>> = [
        { station_id: STATION_ID, booking_id: 43, booking: booking('confirmed', 'pending_payment') },
        { station_id: STATION_ID, booking_id: 44, booking: booking('confirmed', null) },
        { station_id: STATION_ID, session_id: 8, state: 'in_service' },
      ];
      for (const seed of seeds) {
        const { coordinator, tx } = build({ legacyRows: [] });
        const rows = withAllocationTable(tx, [seed]);

        await expect(coordinator.allocateBooking(tx, baseInput)).rejects.toMatchObject({ errorCode: 'STATION_002' });
        await expect(coordinator.allocateBooking(tx, { ...baseInput, stationId: null })).rejects.toMatchObject({ errorCode: 'STATION_012' });
        expect(rows).toHaveLength(1);
        expect(rows[0].state).toBe(seed.state ?? 'confirmed');
      }
    });

    it('reagendar excluye la propia reserva sin dejar de ver una atención sin reserva (booking_id NULL)', async () => {
      const { coordinator, tx } = build({ legacyRows: [] });
      withAllocationTable(tx, [{ station_id: STATION_ID, session_id: 8, state: 'in_service' }]);

      await expect(
        coordinator.allocateBooking(tx, { ...baseInput, excludeBookingId: BOOKING_ID }),
      ).rejects.toMatchObject({ errorCode: 'STATION_002' });
    });

    it('un walk-in (allocateSession) toma el horario de una orden cancelada; una atención abierta lo sigue bloqueando', async () => {
      const freed = build();
      const freedRows = withAllocationTable(freed.tx, [
        { station_id: STATION_ID, provider_id: PROVIDER_ID, booking_id: 41, booking: booking('confirmed', 'cancelled') },
      ]);
      const session = { storeId: STORE_ID, sessionId: 9, stationId: STATION_ID, providerId: PROVIDER_ID, startAt: slotStart, endAt: slotEnd };

      await expect(freed.coordinator.allocateSession(freed.tx, session)).resolves.toMatchObject({ id: 900 });
      expect(freedRows.find((row) => row.id === 500)?.state).toBe('cancelled');

      const busy = build();
      withAllocationTable(busy.tx, [{ station_id: STATION_ID, session_id: 8, state: 'in_service' }]);
      await expect(busy.coordinator.allocateSession(busy.tx, session)).rejects.toMatchObject({ errorCode: 'STATION_002' });
    });

    it('releaseNonOccupyingAllocations (extender una atención) respeta la asignación propia y las vivas', async () => {
      const { coordinator, tx } = build();
      const rows = withAllocationTable(tx, [
        { station_id: STATION_ID, session_id: 8, state: 'in_service' },
        { station_id: STATION_ID, provider_id: PROVIDER_ID, booking_id: 41, booking: booking('confirmed', 'cancelled'), start_at: slotEnd, end_at: new Date(slotEnd.getTime() + 3_600_000) },
        { station_id: STATION_ID, booking_id: 45, booking: booking('confirmed', 'created'), start_at: new Date(slotEnd.getTime() + 3_600_000), end_at: new Date(slotEnd.getTime() + 7_200_000) },
        { store_id: 2, station_id: STATION_ID, booking_id: 46, booking: booking('cancelled', null), start_at: slotEnd, end_at: new Date(slotEnd.getTime() + 3_600_000) },
      ]);

      const released = await coordinator.releaseNonOccupyingAllocations(tx, {
        storeId: STORE_ID,
        stationId: STATION_ID,
        providerId: PROVIDER_ID,
        startAt: slotStart,
        endAt: new Date(slotEnd.getTime() + 7_200_000),
        excludeAllocationId: 500,
      });

      expect(released).toBe(1);
      expect(rows.map((row) => row.state)).toEqual(['in_service', 'cancelled', 'confirmed', 'confirmed']);
    });
  });

  /**
   * Hotfix STATION_012 (prod, 9-dic). Story: as a receptionist in Agenda → Nueva reserva, when I
   * book a service that uses a station with a professional who serves in none of its stations,
   * I am told who and what to do instead of «A station is required for this service».
   */
  describe('hotfix STATION_012 — mensaje claro cuando no hay estación', () => {
    const OTHER_STATION = 10;
    type StationSeed = { id: number; productIds: number[]; providerIds: number[]; status?: string; busy?: boolean };

    /** Stations answer every relation filter of the coordinator (services, providers, allocations). */
    function withStations(tx: any, seeds: StationSeed[], providerName = 'Andres Meza') {
      const rows = seeds.map((seed) => ({
        id: seed.id,
        store_id: STORE_ID,
        status: seed.status ?? 'active',
        capacity: 1,
        service_station_services_station_fkey: seed.productIds.map((product_id) => ({ product_id })),
        service_station_providers_station_fkey: seed.providerIds.map((provider_id) => ({ store_id: STORE_ID, provider_id })),
        service_sessions_station_fkey: [],
        service_allocations_station_fkey: seed.busy
          ? [{ state: 'in_service', booking_id: null, start_at: new Date(0), end_at: new Date(8.64e15), expires_at: null }]
          : [],
      }));
      tx.service_stations.findFirst = jest.fn(async ({ where }: any) => {
        const row = rows.find((station) => matchesWhere(station, where));
        return row ? { id: row.id } : null;
      });
      tx.service_stations.findMany = jest.fn(async ({ where }: any) =>
        rows.filter((station) => matchesWhere(station, where)).map((station) => ({ id: station.id, _count: { service_sessions_station_fkey: 0 } })),
      );
      // No preferred station; the provider is named like in prod.
      tx.service_providers.findFirst = jest.fn().mockResolvedValue({ id: PROVIDER_ID, default_station_id: null, display_name: providerName });
      return rows;
    }

    const auto = { ...baseInput, stationId: undefined };

    it('caso de prod: el proveedor presta el servicio pero no está en su única estación → mensaje que lo nombra', async () => {
      const { coordinator, tx } = build({ legacyRows: [] });
      withStations(tx, [
        { id: STATION_ID, productIds: [5], providerIds: [] },
        { id: OTHER_STATION, productIds: [99], providerIds: [PROVIDER_ID] },
      ]);

      const error = await coordinator.allocateBooking(tx, auto).catch((e) => e);

      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.errorCode).toBe('STATION_012');
      expect(error.getResponse()).toMatchObject({
        message: 'Andres Meza no atiende en ninguna estación con este servicio; asígnalo a una estación o elige otro proveedor.',
        details: { reason: 'provider_not_at_station' },
      });
      expect(tx.service_allocations.create).not.toHaveBeenCalled();
    });

    it('la verificación previa (checkBooking, tienda en línea) da el mismo mensaje', async () => {
      const { coordinator, tx } = build({ legacyRows: [] });
      withStations(tx, [{ id: STATION_ID, productIds: [5], providerIds: [] }]);

      await expect(coordinator.checkBooking(tx, { ...auto, bookingId: undefined } as any)).rejects.toMatchObject({
        errorCode: 'STATION_012',
        message: expect.stringContaining('Andres Meza no atiende en ninguna estación'),
      });
    });

    it('sin proveedor (reserva libre) se crea y toma la estación del servicio', async () => {
      const { coordinator, tx } = build({ legacyRows: [] });
      tx.products.findFirst.mockResolvedValue({
        id: 5, product_type: 'service', requires_station: true, booking_mode: 'free_booking', buffer_minutes: 0, service_duration_minutes: 60,
      });
      withStations(tx, [{ id: STATION_ID, productIds: [5], providerIds: [] }]);

      await expect(coordinator.allocateBooking(tx, { ...auto, providerId: null })).resolves.toMatchObject({ station_id: STATION_ID, provider_id: null });
    });

    it('con el proveedor asignado a la estación se crea', async () => {
      const { coordinator, tx } = build({ legacyRows: [] });
      withStations(tx, [{ id: STATION_ID, productIds: [5], providerIds: [PROVIDER_ID] }]);

      await expect(coordinator.allocateBooking(tx, auto)).resolves.toMatchObject({ station_id: STATION_ID, provider_id: PROVIDER_ID });
    });

    it('el servicio no tiene ninguna estación activa que lo ofrezca', async () => {
      const { coordinator, tx } = build({ legacyRows: [] });
      withStations(tx, [{ id: STATION_ID, productIds: [5], providerIds: [PROVIDER_ID], status: 'inactive' }]);

      await expect(coordinator.allocateBooking(tx, auto)).rejects.toMatchObject({
        errorCode: 'STATION_012',
        message: 'Este servicio no tiene ninguna estación activa que lo ofrezca. Asígnalo a una estación para poder reservarlo.',
      });
    });

    it('hay estaciones compatibles pero ninguna libre en ese horario', async () => {
      const withProvider = build({ legacyRows: [] });
      withStations(withProvider.tx, [{ id: STATION_ID, productIds: [5], providerIds: [PROVIDER_ID], busy: true }]);
      await expect(withProvider.coordinator.allocateBooking(withProvider.tx, auto)).rejects.toMatchObject({
        errorCode: 'STATION_012',
        message: 'No hay ninguna estación libre para este servicio y este proveedor en ese horario. Elige otro horario u otro proveedor.',
      });

      const free = build({ legacyRows: [] });
      withStations(free.tx, [{ id: STATION_ID, productIds: [5], providerIds: [], busy: true }]);
      await expect(free.coordinator.allocateBooking(free.tx, { ...auto, providerId: null })).rejects.toMatchObject({
        errorCode: 'STATION_012',
        message: 'No hay ninguna estación libre para este servicio en ese horario. Elige otro horario.',
      });
    });

    it('sin nombre visible usa «El proveedor elegido»', async () => {
      const { coordinator, tx } = build({ legacyRows: [] });
      withStations(tx, [{ id: STATION_ID, productIds: [5], providerIds: [] }], '');

      await expect(coordinator.allocateBooking(tx, auto)).rejects.toMatchObject({
        message: expect.stringMatching(/^El proveedor elegido no atiende en ninguna estación/),
      });
    });
  });
});
