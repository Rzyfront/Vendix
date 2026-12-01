import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from 'src/common/errors';
import { CarrierDeliveryService } from './carrier-delivery.service';

/**
 * QUI-660 — planillas del panel asignadas a un repartidor (modo push).
 *
 * La visibilidad en la app Repartos depende de a quién está asignada la ruta
 * (`driver_user_id`), no de quién la creó; la ruta del pool (`GET route` sin
 * `route_id`, claim/tomar-en-recorrido) no cambia.
 */
describe('CarrierDeliveryService — planillas asignadas (QUI-660)', () => {
  const STORE_ID = 10;
  const USER_ID = 5;

  let prisma: any;
  let routeFlow: any;
  let service: CarrierDeliveryService;

  const assignedRoute = (overrides: Record<string, unknown> = {}) => ({
    id: 300,
    store_id: STORE_ID,
    driver_user_id: USER_ID,
    is_carrier_route: false,
    status: 'dispatched',
    stops: [
      { id: 1, dispatch_note_id: 91, stop_sequence: 1 },
      { id: 2, dispatch_note_id: 92, stop_sequence: 2 },
    ],
    ...overrides,
  });

  beforeEach(() => {
    prisma = {
      dispatch_routes: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      orders: { updateMany: jest.fn(), findFirst: jest.fn() },
      user_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    routeFlow = {
      dispatch: jest.fn().mockResolvedValue({ ok: true }),
      startStop: jest.fn().mockResolvedValue({ ok: true }),
    };
    service = new CarrierDeliveryService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      routeFlow,
      { emit: jest.fn() } as any,
      {} as any,
    );
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: STORE_ID,
      user_id: USER_ID,
    } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  describe('listMyRoutes / getMyRouteById', () => {
    it('filtra por store_id + driver_user_id y NO por is_carrier_route', async () => {
      await service.listMyRoutes({ page: 1, limit: 20 });
      const where = prisma.dispatch_routes.findMany.mock.calls[0][0].where;
      expect(where).toEqual({ store_id: STORE_ID, driver_user_id: USER_ID });
      expect(where).not.toHaveProperty('is_carrier_route');
      expect(prisma.dispatch_routes.count).toHaveBeenCalledWith({ where });
    });

    it('active=true limita a estados activos', async () => {
      await service.listMyRoutes({ page: 1, limit: 20, active: true });
      const where = prisma.dispatch_routes.findMany.mock.calls[0][0].where;
      expect(where).toEqual({
        store_id: STORE_ID,
        driver_user_id: USER_ID,
        status: { in: ['draft', 'dispatched', 'in_transit'] },
      });
    });

    it('getMyRouteById devuelve una planilla asignada (is_carrier_route=false)', async () => {
      prisma.dispatch_routes.findFirst.mockResolvedValue(assignedRoute());
      const route = await service.getMyRouteById(300);
      expect(route.id).toBe(300);
      const where = prisma.dispatch_routes.findFirst.mock.calls[0][0].where;
      expect(where).toEqual({
        id: 300,
        store_id: STORE_ID,
        driver_user_id: USER_ID,
      });
    });

    it('planilla asignada a otro repartidor → 404', async () => {
      prisma.dispatch_routes.findFirst.mockResolvedValue(null);
      await expect(service.getMyRouteById(301)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('resolución de ruta para ejecución', () => {
    it('sin route_id sigue resolviendo la ruta del pool (is_carrier_route:true)', async () => {
      prisma.dispatch_routes.findFirst.mockResolvedValue(null);
      const result = await service.getActiveRouteWithPayout();
      expect(result.route).toBeNull();
      const where = prisma.dispatch_routes.findFirst.mock.calls[0][0].where;
      expect(where).toEqual({
        store_id: STORE_ID,
        driver_user_id: USER_ID,
        is_carrier_route: true,
        status: { in: ['draft', 'dispatched', 'in_transit'] },
      });
    });

    it('con route_id resuelve solo rutas activas donde soy el conductor', async () => {
      prisma.dispatch_routes.findFirst.mockResolvedValue(assignedRoute());
      const result = await service.getActiveRouteWithPayout(300);
      expect(result.route?.id).toBe(300);
      expect(result.stops).toHaveLength(2);
      const where = prisma.dispatch_routes.findFirst.mock.calls[0][0].where;
      expect(where).toEqual({
        id: 300,
        store_id: STORE_ID,
        driver_user_id: USER_ID,
        status: { in: ['draft', 'dispatched', 'in_transit'] },
      });
      expect(where).not.toHaveProperty('is_carrier_route');
    });

    it('con route_id ajeno o inactivo → 404 CARRIER_NO_ACTIVE_ROUTE', async () => {
      prisma.dispatch_routes.findFirst.mockResolvedValue(null);
      const err = await service.dispatch(999).catch((e) => e);
      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.getStatus()).toBe(404);
      expect(err.getResponse()).toEqual(
        expect.objectContaining({ error_code: 'CARRIER_NO_ACTIVE_ROUTE' }),
      );
      expect(routeFlow.dispatch).not.toHaveBeenCalled();
    });

    it('dispatch con route_id delega en el motor con esa ruta', async () => {
      prisma.dispatch_routes.findFirst.mockResolvedValue(
        assignedRoute({ status: 'draft' }),
      );
      await service.dispatch(300);
      expect(routeFlow.dispatch).toHaveBeenCalledWith(300);
    });

    it('startStop con route_id y parada de la ruta → delega', async () => {
      prisma.dispatch_routes.findFirst.mockResolvedValue(assignedRoute());
      await service.startStop(2, 300);
      expect(routeFlow.startStop).toHaveBeenCalledWith(300, 2);
    });

    it('startStop con route_id y parada de otra ruta → 403', async () => {
      prisma.dispatch_routes.findFirst.mockResolvedValue(assignedRoute());
      await expect(service.startStop(77, 300)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(routeFlow.startStop).not.toHaveBeenCalled();
    });
  });

  describe('claim (tomar-en-recorrido)', () => {
    it('sigue resolviendo la ruta del pool (is_carrier_route:true), nunca una asignada', async () => {
      prisma.orders.updateMany.mockResolvedValue({ count: 1 });
      prisma.dispatch_routes.findFirst.mockResolvedValue({
        id: 400,
        is_carrier_route: true,
        stops: [],
      });
      // El paso 3 (adjuntar remisión) no está mockeado: solo interesa la
      // resolución de ruta del paso 2.
      await service.claim(55).catch(() => undefined);
      const where = prisma.dispatch_routes.findFirst.mock.calls[0][0].where;
      expect(where).toEqual(
        expect.objectContaining({
          driver_user_id: USER_ID,
          is_carrier_route: true,
        }),
      );
      expect(where).not.toHaveProperty('id');
    });
  });
});
