import { booking_mode_enum } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { matchesWhere } from '../../../testing/prisma-where-matcher';
import { ProvidersService } from './providers/providers.service';
import { ProvidersController } from './providers/providers.controller';
import { ReservationsService } from './reservations.service';
import { EcommerceReservationsController } from '../../ecommerce/reservations/ecommerce-reservations.controller';
import { AvailabilityService } from './availability.service';
import { BookingRequestValidator } from './booking-request-validator';

jest.mock('../workflows/engine/workflow-trigger.outbox', () => ({ recordTriggerEvent: jest.fn().mockResolvedValue(false) }));

/**
 * Hotfix STATION_012 (prod, 9-dic, tienda 106).
 *
 * Story: as a receptionist in Agenda → Nueva reserva (or the POS, or a customer in the online
 * store), when I pick a service that uses a station I only see the professionals who serve in a
 * station offering that service, so I never pick one the booking will reject.
 *
 * World of the prod case: service 12075 is only offered by station 17 «Cava 0». Andres Meza (11)
 * offers the service but serves in stations 10 and 3 (other services). Laura (20) serves in 17.
 */
const STORE_ID = 106;
const OTHER_STORE = 999;
const CAVA_SERVICE = 12075;
const PLAIN_SERVICE = 500;

type Station = { id: number; store_id: number; status: string; capacity: number; products: number[] };
const stations: Station[] = [
  { id: 17, store_id: STORE_ID, status: 'active', capacity: 1, products: [CAVA_SERVICE] },
  { id: 10, store_id: STORE_ID, status: 'active', capacity: 1, products: [77] },
  { id: 3, store_id: STORE_ID, status: 'active', capacity: 1, products: [78] },
  { id: 30, store_id: STORE_ID, status: 'inactive', capacity: 1, products: [CAVA_SERVICE] },
  { id: 31, store_id: STORE_ID, status: 'active', capacity: 4, products: [CAVA_SERVICE] },
  { id: 40, store_id: OTHER_STORE, status: 'active', capacity: 1, products: [CAVA_SERVICE] },
];

function providerRow(id: number, display_name: string, services: number[], stationIds: number[], store_id = STORE_ID) {
  return {
    id,
    store_id,
    display_name,
    is_active: true,
    services: services.map((product_id) => ({ product_id })),
    service_station_providers_provider_fkey: stationIds.map((station_id) => {
      const station = stations.find((row) => row.id === station_id)!;
      return {
        store_id: station.store_id,
        station: {
          ...station,
          service_station_services_station_fkey: station.products.map((product_id) => ({ product_id })),
        },
      };
    }),
  };
}

const ANDRES = providerRow(11, 'Andres Meza', [CAVA_SERVICE, PLAIN_SERVICE], [10, 3]);
const LAURA = providerRow(20, 'Laura', [CAVA_SERVICE], [17]);
const ONLY_INACTIVE_STATION = providerRow(21, 'Solo estación inactiva', [CAVA_SERVICE], [30]);
const ONLY_SHARED_STATION = providerRow(22, 'Solo estación de capacidad 4', [CAVA_SERVICE], [31]);
const NO_STATION = providerRow(23, 'Sin estación', [PLAIN_SERVICE, CAVA_SERVICE], []);
const providers = [ANDRES, LAURA, ONLY_INACTIVE_STATION, ONLY_SHARED_STATION, NO_STATION];

const ids = (rows: Array<{ id: number }>) => rows.map((row) => row.id).sort((a, b) => a - b);

function buildPrisma(requiresStation: Record<number, boolean>, rows = providers) {
  return {
    products: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.id in requiresStation && where.store_id === STORE_ID ? { requires_station: requiresStation[where.id] } : null,
      ),
    },
    service_providers: {
      findMany: jest.fn(async ({ where }: any) => rows.filter((row) => matchesWhere(row, where))),
    },
  };
}

describe('hotfix STATION_012 — listas de proveedores coherentes con las estaciones', () => {
  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: STORE_ID } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('ProvidersService.getProvidersForService', () => {
    const service = (prisma: any) => new ProvidersService(prisma, {} as any);

    it('caso de prod: con estación, solo los proveedores de una estación activa (capacidad 1, de la tienda) que ofrece el servicio', async () => {
      const result = await service(buildPrisma({ [CAVA_SERVICE]: true })).getProvidersForService(CAVA_SERVICE, { bookableOnly: true });

      expect(ids(result)).toEqual([LAURA.id]);
    });

    it('el formulario del producto (include_inactive) sigue viendo a todos los asignados', async () => {
      const result = await service(buildPrisma({ [CAVA_SERVICE]: true })).getProvidersForService(CAVA_SERVICE, { includeInactive: true });

      expect(ids(result)).toEqual([11, 20, 21, 22, 23]);
    });

    it('un servicio sin estación devuelve la misma lista que antes', async () => {
      const prisma = buildPrisma({ [PLAIN_SERVICE]: false });
      const before = await service(prisma).getProvidersForService(PLAIN_SERVICE);
      const now = await service(prisma).getProvidersForService(PLAIN_SERVICE, { bookableOnly: true });

      expect(ids(now)).toEqual([ANDRES.id, NO_STATION.id]);
      expect(ids(now)).toEqual(ids(before));
    });

    it('la estación de otra tienda no cuenta', async () => {
      const outsider = providerRow(24, 'Otra tienda', [CAVA_SERVICE], [40]);
      const prisma = buildPrisma({ [CAVA_SERVICE]: true }, [...providers, outsider]);

      const result = await service(prisma).getProvidersForService(CAVA_SERVICE, { bookableOnly: true });

      expect(ids(result)).toEqual([LAURA.id]);
    });
  });

  describe('endpoints que consumen la lista', () => {
    const responseService: any = { success: (data: unknown) => ({ data }) };

    it('agenda / POS (GET providers/for-service/:id) filtra; con include_inactive=true no', async () => {
      const providersService: any = { getProvidersForService: jest.fn().mockResolvedValue([]) };
      const controller = new ProvidersController(providersService, {} as any, {} as any, responseService);

      await controller.getProvidersForService(CAVA_SERVICE);
      await controller.getProvidersForService(CAVA_SERVICE, 'true');

      expect(providersService.getProvidersForService.mock.calls).toEqual([
        [CAVA_SERVICE, { includeInactive: false, bookableOnly: true }],
        [CAVA_SERVICE, { includeInactive: true, bookableOnly: false }],
      ]);
    });

    it('tienda en línea (GET ecommerce reservations/providers/:id) filtra', async () => {
      const providersService: any = { getProvidersForService: jest.fn().mockResolvedValue([LAURA]) };
      const controller = new (EcommerceReservationsController as any)({}, {}, providersService, {}, {}, {}, {}, {});

      await expect(controller.getProvidersForService(CAVA_SERVICE)).resolves.toEqual({ success: true, data: [LAURA] });
      expect(providersService.getProvidersForService).toHaveBeenCalledWith(CAVA_SERVICE, { bookableOnly: true });
    });
  });

  /**
   * The professionals free at a time come from `AvailabilityService.getAvailableProvidersForSlot`;
   * the agenda's «quién está libre» and the auto-assignment of a professional (POS, online store,
   * agenda without a chosen professional) both read it. Schedules are stubbed as "everyone free".
   */
  function availabilityFor(requiresStation: boolean) {
    const prisma: any = {
      ...buildPrisma({}),
      products: {
        findFirst: jest.fn(async () => ({
          id: CAVA_SERVICE,
          store_id: STORE_ID,
          requires_station: requiresStation,
          booking_mode: booking_mode_enum.provider_required,
          requires_booking: true,
          service_duration_minutes: 60,
          booking_slot_capacity: null,
        })),
      },
      product_variants: { findFirst: jest.fn().mockResolvedValue(null) },
      provider_services: {
        findMany: jest.fn(async () => providers.map((row) => ({ provider_id: row.id, provider: { id: row.id, is_active: true } }))),
      },
    };
    prisma.service_providers.count = jest.fn().mockResolvedValue(providers.length);
    const allWeek = new Map(Array.from({ length: 7 }, (_, day) => [day, [{ start_time: '00:00', end_time: '23:59' }]]));
    const availability = new AvailabilityService(prisma, { loadStoreHours: jest.fn().mockResolvedValue(allWeek) } as any, {} as any);
    jest.spyOn(availability as any, 'providerFitsSlot').mockResolvedValue(true);
    jest.spyOn(availability as any, 'isProviderAvailableForSlot').mockResolvedValue(true);
    return { prisma, availability };
  }

  describe('ReservationsService.getFreeProvidersForBooking (agenda, «quién está libre»)', () => {
    function build(requiresStation: boolean) {
      const { prisma, availability } = availabilityFor(requiresStation);
      return new ReservationsService(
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
    }

    it('con estación, los libres se reducen a los que atienden en una estación del servicio', async () => {
      const result = await build(true).getFreeProvidersForBooking(CAVA_SERVICE, '2026-12-10', '15:00', '16:00');

      expect(result.checked).toBe(true);
      expect(ids(result.providers)).toEqual([LAURA.id]);
    });

    it('sin estación, la lista de libres no cambia', async () => {
      const result = await build(false).getFreeProvidersForBooking(CAVA_SERVICE, '2026-12-10', '15:00', '16:00');

      expect(ids(result.providers)).toEqual([ANDRES.id, LAURA.id, 21, 22, NO_STATION.id]);
    });
  });

  describe('asignación automática del profesional (reserva sin profesional elegido)', () => {
    const request = {
      storeId: STORE_ID,
      productId: CAVA_SERVICE,
      bookingMode: booking_mode_enum.provider_required,
      bookingSlotCapacity: null,
      providerId: undefined,
      customerId: undefined,
      date: '2026-12-10',
      startTime: '15:00',
      endTime: '16:00',
    } as any;

    it('con estación, Andres (primero libre, fuera de la estación) no se asigna: se asigna Laura', async () => {
      const { prisma, availability } = availabilityFor(true);

      const result = await new BookingRequestValidator(availability).resolveProviderAndSlot(prisma, request);

      expect(result.providerId).toBe(LAURA.id);
    });

    it('sin estación, se asigna el primero libre como antes', async () => {
      const { prisma, availability } = availabilityFor(false);

      const result = await new BookingRequestValidator(availability).resolveProviderAndSlot(prisma, request);

      expect(result.providerId).toBe(ANDRES.id);
    });
  });
});
