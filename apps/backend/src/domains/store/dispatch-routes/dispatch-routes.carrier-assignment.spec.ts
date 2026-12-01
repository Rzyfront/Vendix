import { BadRequestException, NotFoundException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from 'src/common/errors';
import { DispatchRoutesService } from './dispatch-routes.service';

/**
 * QUI-660 — asignar una planilla del panel a un repartidor (modo push).
 * `PATCH /store/dispatch-routes/:id/carrier-assignment`.
 */
describe('DispatchRoutesService — assignCarrier (QUI-660)', () => {
  const STORE_ID = 10;
  const CARRIER_ID = 7;
  const OTHER_CARRIER_ID = 8;

  let prisma: any;
  let eventEmitter: { emit: jest.Mock };
  let service: DispatchRoutesService;

  const route = (overrides: Record<string, unknown> = {}) => ({
    id: 500,
    route_number: 'PLN-500',
    status: 'draft',
    is_carrier_route: false,
    driver_user_id: null,
    assistants: [],
    ...overrides,
  });

  beforeEach(() => {
    prisma = {
      dispatch_routes: {
        findFirst: jest.fn().mockResolvedValue(route()),
        update: jest.fn((args: any) =>
          Promise.resolve({ id: args.where.id, ...args.data }),
        ),
      },
      dispatch_route_stops: { count: jest.fn().mockResolvedValue(0) },
      store_users: {
        findFirst: jest.fn().mockResolvedValue({ user_id: CARRIER_ID }),
      },
    };
    eventEmitter = { emit: jest.fn() };
    service = new DispatchRoutesService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      eventEmitter as any,
    );
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: STORE_ID,
      user_id: 1,
    } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('asigna en draft, valida rol carrier + tienda y emite el evento', async () => {
    const result: any = await service.assignCarrier(500, {
      driver_user_id: CARRIER_ID,
    });

    expect(prisma.dispatch_routes.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 500, store_id: STORE_ID } }),
    );
    expect(prisma.store_users.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          store_id: STORE_ID,
          user_id: CARRIER_ID,
          user: {
            state: 'active',
            user_roles: { some: { roles: { name: 'carrier' } } },
          },
        },
      }),
    );
    const data = prisma.dispatch_routes.update.mock.calls[0][0].data;
    expect(data).toEqual(
      expect.objectContaining({
        driver_user_id: CARRIER_ID,
        is_primary_driver_external: false,
        external_driver_name: null,
        external_driver_id_number: null,
      }),
    );
    expect(data).not.toHaveProperty('is_carrier_route');
    expect(data).not.toHaveProperty('status');
    expect(result.driver_user_id).toBe(CARRIER_ID);
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'dispatch_route.carrier_assigned',
      {
        store_id: STORE_ID,
        route_id: 500,
        route_number: 'PLN-500',
        driver_user_id: CARRIER_ID,
        previous_driver_user_id: null,
      },
    );
  });

  it('usuario sin rol carrier o de otra tienda → 400', async () => {
    prisma.store_users.findFirst.mockResolvedValue(null);
    await expect(
      service.assignCarrier(500, { driver_user_id: 99 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.dispatch_routes.update).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('repartidor que ya es auxiliar de la ruta → 400', async () => {
    prisma.dispatch_routes.findFirst.mockResolvedValue(
      route({ assistants: [{ user_id: CARRIER_ID, name: 'Aux' }] }),
    );
    await expect(
      service.assignCarrier(500, { driver_user_id: CARRIER_ID }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.dispatch_routes.update).not.toHaveBeenCalled();
  });

  it('ruta armada desde el pool (is_carrier_route) → 400', async () => {
    prisma.dispatch_routes.findFirst.mockResolvedValue(
      route({ is_carrier_route: true }),
    );
    await expect(
      service.assignCarrier(500, { driver_user_id: CARRIER_ID }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.dispatch_routes.update).not.toHaveBeenCalled();
  });

  it('ruta de otra tienda → 404', async () => {
    prisma.dispatch_routes.findFirst.mockResolvedValue(null);
    await expect(
      service.assignCarrier(500, { driver_user_id: CARRIER_ID }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('reasigna en dispatched con todas las paradas pending', async () => {
    prisma.dispatch_routes.findFirst.mockResolvedValue(
      route({ status: 'dispatched', driver_user_id: OTHER_CARRIER_ID }),
    );
    await service.assignCarrier(500, { driver_user_id: CARRIER_ID });

    expect(prisma.dispatch_route_stops.count).toHaveBeenCalledWith({
      where: { route_id: 500, status: { notIn: ['pending', 'released'] } },
    });
    expect(prisma.dispatch_routes.update).toHaveBeenCalled();
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'dispatch_route.carrier_assigned',
      expect.objectContaining({
        driver_user_id: CARRIER_ID,
        previous_driver_user_id: OTHER_CARRIER_ID,
      }),
    );
  });

  it('dispatched con una parada iniciada o liquidada → 409 DSP_ROUTE_NOT_EDITABLE_001', async () => {
    prisma.dispatch_routes.findFirst.mockResolvedValue(
      route({ status: 'dispatched', driver_user_id: OTHER_CARRIER_ID }),
    );
    prisma.dispatch_route_stops.count.mockResolvedValue(1);
    const err = await service
      .assignCarrier(500, { driver_user_id: CARRIER_ID })
      .catch((e) => e);
    expect(err).toBeInstanceOf(VendixHttpException);
    expect(err.errorCode).toBe('DSP_ROUTE_NOT_EDITABLE_001');
    expect(prisma.dispatch_routes.update).not.toHaveBeenCalled();
  });

  it('en in_transit o closed → error DSP_ROUTE_NOT_EDITABLE_001', async () => {
    prisma.dispatch_routes.findFirst.mockResolvedValue(
      route({ status: 'in_transit', driver_user_id: OTHER_CARRIER_ID }),
    );
    const err = await service
      .assignCarrier(500, { driver_user_id: CARRIER_ID })
      .catch((e) => e);
    expect(err).toBeInstanceOf(VendixHttpException);
    expect(err.errorCode).toBe('DSP_ROUTE_NOT_EDITABLE_001');
  });

  it('desasigna (null) en draft y emite el evento con el anterior', async () => {
    prisma.dispatch_routes.findFirst.mockResolvedValue(
      route({ driver_user_id: CARRIER_ID }),
    );
    await service.assignCarrier(500, { driver_user_id: null });

    expect(prisma.store_users.findFirst).not.toHaveBeenCalled();
    expect(prisma.dispatch_routes.update.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ driver_user_id: null }),
    );
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'dispatch_route.carrier_assigned',
      expect.objectContaining({
        driver_user_id: null,
        previous_driver_user_id: CARRIER_ID,
      }),
    );
  });

  it('desasignar en dispatched → 400', async () => {
    prisma.dispatch_routes.findFirst.mockResolvedValue(
      route({ status: 'dispatched', driver_user_id: CARRIER_ID }),
    );
    await expect(
      service.assignCarrier(500, { driver_user_id: null }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.dispatch_routes.update).not.toHaveBeenCalled();
  });

  it('mismo repartidor → actualiza sin emitir evento', async () => {
    prisma.dispatch_routes.findFirst.mockResolvedValue(
      route({ driver_user_id: CARRIER_ID }),
    );
    await service.assignCarrier(500, { driver_user_id: CARRIER_ID });
    expect(prisma.dispatch_routes.update).toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });
});
