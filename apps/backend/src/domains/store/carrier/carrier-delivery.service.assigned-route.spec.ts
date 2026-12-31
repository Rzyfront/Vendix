import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from 'src/common/errors';
import { DispatchTicketQueueService } from '../vendix-print/services/dispatch-ticket-queue.service';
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
  let dispatchNotes: any;
  let eventEmitter: { emit: jest.Mock };
  let printJobs: { enqueue: jest.Mock };
  let printFormats: { getStoreFormatDetail: jest.Mock };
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
      dispatch_route_stops: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      user_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    routeFlow = {
      dispatch: jest.fn().mockResolvedValue({ ok: true }),
      startStop: jest.fn().mockResolvedValue({ ok: true }),
      settleStop: jest.fn().mockResolvedValue({ settled: true }),
      releaseStop: jest.fn().mockResolvedValue({ released: true }),
      reorderStops: jest.fn().mockResolvedValue({ reordered: true }),
      close: jest.fn(),
    };
    dispatchNotes = {
      findOne: jest.fn().mockResolvedValue({ id: 92 }),
      updateCustomerAddressSnapshot: jest
        .fn()
        .mockResolvedValue({ id: 92, updated: true }),
    };
    eventEmitter = { emit: jest.fn() };
    printJobs = { enqueue: jest.fn().mockResolvedValue({ jobs: [{}], browser_documents: [] }) };
    printFormats = { getStoreFormatDetail: jest.fn().mockResolvedValue({ is_active: true }) };
    service = new CarrierDeliveryService(
      prisma,
      dispatchNotes,
      {} as any,
      {} as any,
      routeFlow,
      eventEmitter as unknown as EventEmitter2,
      {} as any,
      new DispatchTicketQueueService(prisma, printJobs as any, printFormats as any),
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
      expect(where).toEqual({
        store_id: STORE_ID,
        driver_user_id: USER_ID,
        is_primary_driver_external: false,
      });
      expect(where).not.toHaveProperty('is_carrier_route');
      expect(prisma.dispatch_routes.count).toHaveBeenCalledWith({ where });
    });

    it('active=true limita a estados activos', async () => {
      await service.listMyRoutes({ page: 1, limit: 20, active: true });
      const where = prisma.dispatch_routes.findMany.mock.calls[0][0].where;
      expect(where).toEqual({
        store_id: STORE_ID,
        driver_user_id: USER_ID,
        is_primary_driver_external: false,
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
        is_primary_driver_external: false,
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

    it('sin route_id (ruta del pool) también pasa el user_id del JWT al motor (r3 P2-1)', async () => {
      prisma.dispatch_routes.findFirst.mockResolvedValue(
        assignedRoute({ is_carrier_route: true }),
      );
      await service.startStop(1);
      expect(routeFlow.startStop).toHaveBeenCalledWith(300, 1, {
        expectedDriverUserId: USER_ID,
      });
      await service.dispatch();
      expect(routeFlow.dispatch).toHaveBeenCalledWith(
        300,
        { expectedDriverUserId: USER_ID },
        undefined,
      );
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
        // P3-1: con conductor externo, un driver_user_id viejo no da acceso.
        is_primary_driver_external: false,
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
      const item_serials = [{ dispatch_note_item_id: 1, serial_ids: [9] }];
      await service.dispatch(300, item_serials);
      expect(routeFlow.dispatch).toHaveBeenCalledWith(
        300,
        { expectedDriverUserId: USER_ID },
        item_serials,
      );
    });

    it('startStop con route_id y parada de la ruta → delega', async () => {
      prisma.dispatch_routes.findFirst.mockResolvedValue(assignedRoute());
      await service.startStop(2, 300);
      expect(routeFlow.startStop).toHaveBeenCalledWith(300, 2, { expectedDriverUserId: USER_ID });
    });

    it('startStop con route_id y parada de otra ruta → 403', async () => {
      prisma.dispatch_routes.findFirst.mockResolvedValue(assignedRoute());
      await expect(service.startStop(77, 300)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(routeFlow.startStop).not.toHaveBeenCalled();
    });
  });

  describe('operaciones de una planilla asignada con route_id (P2-5)', () => {
    beforeEach(() => {
      prisma.dispatch_routes.findFirst.mockResolvedValue(assignedRoute());
    });

    const expectResolvedAssigned = () => {
      const where = prisma.dispatch_routes.findFirst.mock.calls[0][0].where;
      expect(where).toEqual(
        expect.objectContaining({
          id: 300,
          store_id: STORE_ID,
          driver_user_id: USER_ID,
        }),
      );
      expect(where).not.toHaveProperty('is_carrier_route');
    };

    it('settleStop delega en el motor con la ruta asignada', async () => {
      const dto = { result: 'delivered' } as any;
      await expect(service.settleStop(2, dto, 300)).resolves.toEqual({
        settled: true,
      });
      expectResolvedAssigned();
      expect(routeFlow.settleStop).toHaveBeenCalledWith(300, 2, dto, { expectedDriverUserId: USER_ID });
    });

    it('settleStop con parada ajena → 403 sin tocar el motor', async () => {
      await expect(
        service.settleStop(77, {} as any, 300),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(routeFlow.settleStop).not.toHaveBeenCalled();
    });

    it('releaseStop delega y NO reexpone si la orden no vino del pool', async () => {
      prisma.dispatch_route_stops.findFirst.mockResolvedValue({
        dispatch_note: { order_id: 801 },
      });
      prisma.orders.findFirst.mockResolvedValue({ dispatch_pool_at: null });
      const dto = { reason: 'cliente ausente' } as any;

      await expect(service.releaseStop(2, dto, 300)).resolves.toEqual({
        released: true,
      });

      expectResolvedAssigned();
      expect(routeFlow.releaseStop).toHaveBeenCalledWith(300, 2, dto, { expectedDriverUserId: USER_ID });
      expect(prisma.dispatch_route_stops.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 2, route_id: 300 } }),
      );
      expect(prisma.orders.updateMany).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('releaseStop reexpone al pool solo si la orden venía del pool (comportamiento actual)', async () => {
      prisma.dispatch_route_stops.findFirst.mockResolvedValue({
        dispatch_note: { order_id: 801 },
      });
      prisma.orders.findFirst.mockResolvedValue({
        dispatch_pool_at: new Date('2026-12-01T10:00:00Z'),
      });

      await service.releaseStop(2, {} as any, 300);

      expect(prisma.orders.updateMany).toHaveBeenCalledWith({
        where: { id: 801, store_id: STORE_ID },
        data: { claimed_by_carrier_user_id: null },
      });
      expect(eventEmitter.emit).toHaveBeenCalledWith('order.awaiting_carrier', {
        order_id: 801,
        store_id: STORE_ID,
      });
    });

    it('close delega en el motor con la ruta asignada y calcula el payout', async () => {
      prisma.user_settings.findFirst.mockResolvedValue({
        config: {
          carrier_tariff: { mode: 'per_stop', amount: '1500', currency: 'COP' },
        },
      });
      routeFlow.close.mockResolvedValue({
        id: 300,
        cash_variance: -2000,
        stops: [
          { id: 1, result: 'delivered' },
          { id: 2, result: 'delivered' },
        ],
      });
      const dto = { cash_counted: '48000' } as any;

      const result = await service.close(dto, 300);

      expectResolvedAssigned();
      expect(routeFlow.close).toHaveBeenCalledWith(300, dto, { expectedDriverUserId: USER_ID });
      expect(result.variance).toBe('-2000');
      expect(result.payout).toEqual({
        mode: 'per_stop',
        amount: '1500',
        currency: 'COP',
        earned: '3000',
      });
    });

    it('close con route_id ajeno → 404 sin cerrar nada', async () => {
      prisma.dispatch_routes.findFirst.mockResolvedValue(null);
      const err = await service.close({} as any, 999).catch((e) => e);
      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.getStatus()).toBe(404);
      expect(routeFlow.close).not.toHaveBeenCalled();
    });

    it('reorderStops con paradas de la ruta → delega', async () => {
      const dto = {
        order: [
          { stopId: 2, sequence: 1 },
          { stopId: 1, sequence: 2 },
        ],
      } as any;
      await service.reorderStops(dto, 300);
      expectResolvedAssigned();
      expect(routeFlow.reorderStops).toHaveBeenCalledWith(300, dto, { expectedDriverUserId: USER_ID });
    });

    it('reorderStops con una parada ajena → 403', async () => {
      const dto = {
        order: [
          { stopId: 1, sequence: 1 },
          { stopId: 77, sequence: 2 },
        ],
      } as any;
      await expect(service.reorderStops(dto, 300)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(routeFlow.reorderStops).not.toHaveBeenCalled();
    });

    it('getStopDetail devuelve la remisión de la parada de la ruta asignada', async () => {
      await expect(service.getStopDetail(2, 300)).resolves.toEqual({ id: 92 });
      expectResolvedAssigned();
      expect(dispatchNotes.findOne).toHaveBeenCalledWith(92);
    });

    it('getStopDetail con parada ajena → 403', async () => {
      await expect(service.getStopDetail(77, 300)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(dispatchNotes.findOne).not.toHaveBeenCalled();
    });

    it('updateStopAddress re-snapshotea la remisión de la parada asignada', async () => {
      const dto = { address_line1: 'Calle 1 # 2-3' } as any;
      await service.updateStopAddress(1, dto, 300);
      expectResolvedAssigned();
      expect(dispatchNotes.updateCustomerAddressSnapshot).toHaveBeenCalledWith(
        91,
        dto,
      );
    });

    it('updateStopAddress con parada ajena → 403', async () => {
      await expect(
        service.updateStopAddress(77, {} as any, 300),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(
        dispatchNotes.updateCustomerAddressSnapshot,
      ).not.toHaveBeenCalled();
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

    it('un pedido sin remisión se remite por lo pendiente, sin pedir líneas a mano', async () => {
      prisma.orders.updateMany.mockResolvedValue({ count: 1 });
      prisma.dispatch_routes.findFirst.mockResolvedValue({
        id: 400,
        is_carrier_route: true,
        stops: [],
      });
      prisma.dispatch_notes = { findMany: jest.fn().mockResolvedValue([]) };
      prisma.dispatch_route_stops.findFirst.mockResolvedValue({ id: 9 });
      dispatchNotes.createFromOrder = jest.fn().mockResolvedValue({ id: 91 });

      await expect(service.claim(55)).resolves.toEqual({
        route_id: 400,
        stop_id: 9,
        order_id: 55,
      });
      // Sin líneas, `createFromOrder` deja fuera lo cancelado.
      expect(dispatchNotes.createFromOrder).toHaveBeenCalledWith(
        55,
        {
          target_status: 'confirmed',
          items: [],
          route_assignment: { mode: 'existing', route_id: 400 },
        },
        { deliver_dishes: true, awaiting_carrier: true },
      );
    });

    it('toma todas las remisiones que siguen en la tienda, nunca una ya entregada o en otra ruta', async () => {
      prisma.orders.updateMany.mockResolvedValue({ count: 1 });
      prisma.dispatch_routes.findFirst.mockResolvedValue({ id: 400, is_carrier_route: true, stops: [] });
      prisma.dispatch_notes = { findMany: jest.fn().mockResolvedValue([{ id: 91 }, { id: 92 }]) };
      prisma.dispatch_route_stops.findFirst.mockResolvedValue({ id: 9 });
      const addStops = jest.fn().mockResolvedValue({});
      Object.assign(service, { dispatchRoutesService: { addStops } });

      await expect(service.claim(55)).resolves.toMatchObject({ stop_id: 9 });

      expect(prisma.dispatch_notes.findMany.mock.calls[0][0].where).toMatchObject({
        order_id: 55,
        status: { in: ['draft', 'confirmed'] },
        dispatch_route_stops: { none: { status: { notIn: ['released', 'rejected'] } } },
      });
      expect(addStops).toHaveBeenCalledWith(400, {
        stops: [{ dispatch_note_id: 91 }, { dispatch_note_id: 92 }],
      });
    });
  });

  // La app de Repartos no puede leer órdenes ni imprimir: lo encola el servidor.
  describe('tiquete al confirmar', () => {
    const settings = (ticket_print: string | null, kitchen_mode = 'virtual') =>
      prisma.store_settings.findFirst.mockResolvedValue({
        settings: { dispatch: { ticket_print }, restaurant: { kitchen_mode } },
      });

    beforeEach(() => {
      prisma.dispatch_routes.findFirst.mockResolvedValue(assignedRoute({ status: 'draft' }));
      routeFlow.dispatch.mockResolvedValue({
        id: 300,
        confirmed_dispatch_notes: [
          { id: 91, order_id: 55 },
          { id: 92, order_id: 56 },
        ],
      });
      // La 56 no es un envío a domicilio: la consulta la deja fuera.
      prisma.orders.findMany = jest
        .fn()
        .mockResolvedValue([{ id: 55, order_number: 'ORD-55' }]);
    });

    it.each([
      ['on_dispatch', 'virtual'],
      ['both', 'virtual'],
      [null, 'physical'],
    ])('iniciar recorrido con %s y cocina %s: sale el de cada envío', async (choice, mode) => {
      settings(choice, mode);
      const result = await service.dispatch(300);
      expect(printJobs.enqueue.mock.calls).toEqual([
        [{ format_type: 'dispatch_ticket', document_id: '55:note:91', trigger: 'auto' }],
      ]);
      expect(prisma.orders.findMany.mock.calls[0][0].where).toMatchObject({
        store_id: STORE_ID,
        delivery_type: 'home_delivery',
      });
      expect(result).toMatchObject({ id: 300 });
      expect(result).not.toHaveProperty('unprinted_ticket_orders');
    });

    it.each([
      ['never', 'physical'],
      ['on_sale', 'physical'],
      [null, 'virtual'],
    ])('con %s y cocina %s no imprime', async (choice, mode) => {
      settings(choice, mode);
      await service.dispatch(300);
      expect(printJobs.enqueue).not.toHaveBeenCalled();
    });

    it('formato apagado: ni imprime ni avisa', async () => {
      settings('on_dispatch');
      printFormats.getStoreFormatDetail.mockResolvedValue({ is_active: false });
      expect(await service.dispatch(300)).not.toHaveProperty('unprinted_ticket_orders');
      expect(printJobs.enqueue).not.toHaveBeenCalled();
    });

    it('sin impresora, o si falla, la ruta sale y dice de qué orden falta el tiquete', async () => {
      settings('on_dispatch');
      printJobs.enqueue.mockResolvedValueOnce({ jobs: [], browser_documents: ['55:note:91'] });
      expect(await service.dispatch(300)).toMatchObject({
        id: 300,
        unprinted_ticket_orders: ['ORD-55'],
      });
      printJobs.enqueue.mockRejectedValueOnce(new Error('sin red'));
      expect(await service.dispatch(300)).toMatchObject({ unprinted_ticket_orders: ['ORD-55'] });
    });

    it('si falla antes de la cola, la ruta sale y avisa sin nombrar órdenes', async () => {
      settings('on_dispatch');
      printFormats.getStoreFormatDetail.mockRejectedValueOnce(new Error('sin red'));
      expect(await service.dispatch(300)).toMatchObject({ id: 300, unprinted_ticket_orders: [] });
      expect(printJobs.enqueue).not.toHaveBeenCalled();
    });

    it('tomar un pedido imprime solo lo que se confirmó al tomarlo', async () => {
      settings('on_dispatch');
      prisma.orders.updateMany.mockResolvedValue({ count: 1 });
      prisma.dispatch_notes = { findMany: jest.fn().mockResolvedValue([{ id: 90 }, { id: 91 }]) };
      prisma.dispatch_route_stops.findFirst.mockResolvedValue({ id: 9 });
      // La 90 ya estaba confirmada: su tiquete salió en la tienda.
      const addStops = jest
        .fn()
        .mockResolvedValue({ confirmed_dispatch_notes: [{ id: 91, order_id: 55 }] });
      Object.assign(service, { dispatchRoutesService: { addStops } });
      await service.claim(55);
      expect(printJobs.enqueue.mock.calls.map(([job]) => job.document_id)).toEqual(['55:note:91']);
    });

    it.each([
      ['in_transit', { unprinted_ticket_orders: ['ORD-55'] }],
      ['draft', {}],
    ])('tomar un borrador con seriales pendientes en una ruta %s', async (status, notice) => {
      settings('on_dispatch');
      prisma.orders.updateMany.mockResolvedValue({ count: 1 });
      prisma.dispatch_notes = {
        findMany: jest.fn().mockResolvedValue([{ id: 91, status: 'draft' }]),
      };
      prisma.dispatch_route_stops.findFirst.mockResolvedValue({ id: 9 });
      const addStops = jest.fn().mockResolvedValue({ status, confirmed_dispatch_notes: [] });
      Object.assign(service, { dispatchRoutesService: { addStops } });
      await expect(service.claim(55)).resolves.toEqual({
        route_id: 300,
        stop_id: 9,
        order_id: 55,
        ...notice,
      });
      expect(printJobs.enqueue).not.toHaveBeenCalled();
    });
  });
});
