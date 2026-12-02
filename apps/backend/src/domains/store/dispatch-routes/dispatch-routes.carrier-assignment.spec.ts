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
    is_primary_driver_external: false,
    assistants: [],
    ...overrides,
  });

  /** `data` de la escritura condicional (updateMany) de la asignación. */
  const writtenData = () => prisma.dispatch_routes.updateMany.mock.calls[0][0].data;
  const writtenWhere = () =>
    prisma.dispatch_routes.updateMany.mock.calls[0][0].where;

  beforeEach(() => {
    prisma = {
      dispatch_routes: {
        findFirst: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn((args: any) =>
          Promise.resolve({ id: args.where.id, ...args.data }),
        ),
      },
      $transaction: jest.fn((fn: (tx: any) => unknown) => fn(prisma)),
      // r3 P2-1: assignCarrier bloquea la fila (SELECT ... FOR UPDATE).
      $queryRaw: jest.fn(),
      dispatch_route_stops: { count: jest.fn().mockResolvedValue(0) },
      store_users: {
        findFirst: jest.fn().mockResolvedValue({ user_id: CARRIER_ID }),
      },
    };
    // Lectura inicial → la fila; relectura tras escribir (con include) → la
    // fila con lo escrito.
    setRoute(route());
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

  function setRoute(row: Record<string, unknown> | null) {
    setLockedRow(row);
    prisma.dispatch_routes.findFirst.mockImplementation((args: any) => {
      if (!row) return Promise.resolve(null);
      if (args?.include) {
        const written =
          prisma.dispatch_routes.updateMany.mock.calls.at(-1)?.[0]?.data ?? {};
        return Promise.resolve({ ...row, ...written });
      }
      return Promise.resolve(row);
    });
  }

  /** Fila que devuelve el `SELECT ... FOR UPDATE` dentro de la transacción. */
  function setLockedRow(row: Record<string, unknown> | null) {
    prisma.$queryRaw.mockResolvedValue(
      row
        ? [
            {
              status: row.status,
              driver_user_id: row.driver_user_id,
              is_primary_driver_external: row.is_primary_driver_external,
              is_carrier_route: row.is_carrier_route,
            },
          ]
        : [],
    );
  }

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
            user_roles: {
              some: {
                roles: { name: 'carrier' },
                OR: [{ store_id: null }, { store_id: STORE_ID }],
              },
            },
          },
        },
      }),
    );
    expect(writtenWhere()).toEqual({
      id: 500,
      store_id: STORE_ID,
      is_carrier_route: false,
      status: 'draft',
      driver_user_id: null,
    });
    const data = writtenData();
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

  it('rol carrier solo en otra tienda (user_roles.store_id ajeno) → 400', async () => {
    // El filtro exige el rol org-wide o de ESTA tienda: la BD no encuentra la
    // membresía para quien tiene `carrier` solo en otra tienda.
    prisma.store_users.findFirst.mockImplementation((args: any) => {
      const some = args.where.user.user_roles.some;
      const scoped =
        JSON.stringify(some.OR) ===
        JSON.stringify([{ store_id: null }, { store_id: STORE_ID }]);
      // Asignación del usuario: rol carrier con store_id = 99 (otra tienda).
      const assignmentStore: number | null = 99;
      const matches =
        !scoped ||
        assignmentStore === null ||
        assignmentStore === STORE_ID;
      return Promise.resolve(matches ? { user_id: CARRIER_ID } : null);
    });
    await expect(
      service.assignCarrier(500, { driver_user_id: CARRIER_ID }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.dispatch_routes.updateMany).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('carrera: la planilla cambió entre leer y escribir (count 0) → 409 sin aviso', async () => {
    setRoute(route({ status: 'dispatched', driver_user_id: OTHER_CARRIER_ID }));
    prisma.dispatch_routes.updateMany.mockResolvedValue({ count: 0 });

    const err = await service
      .assignCarrier(500, { driver_user_id: CARRIER_ID })
      .catch((e) => e);

    expect(err).toBeInstanceOf(VendixHttpException);
    expect(err.errorCode).toBe('DSP_ROUTE_NOT_EDITABLE_001');
    // La condición re-exige estado, conductor previo y ninguna parada iniciada.
    expect(writtenWhere()).toEqual({
      id: 500,
      store_id: STORE_ID,
      is_carrier_route: false,
      status: 'dispatched',
      driver_user_id: OTHER_CARRIER_ID,
      stops: { none: { status: { notIn: ['pending', 'released'] } } },
    });
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('r3: bloquea la fila con FOR UPDATE dentro de la tx antes de contar y escribir', async () => {
    setRoute(route({ status: 'dispatched', driver_user_id: OTHER_CARRIER_ID }));
    await service.assignCarrier(500, { driver_user_id: CARRIER_ID });

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const sql = prisma.$queryRaw.mock.calls[0][0].join('?');
    expect(sql).toContain('FROM dispatch_routes');
    expect(sql).toContain('FOR UPDATE');
    expect(prisma.$queryRaw.mock.calls[0].slice(1)).toEqual([500, STORE_ID]);
    const lockOrder = prisma.$queryRaw.mock.invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(
      prisma.dispatch_route_stops.count.mock.invocationCallOrder[0],
    );
    expect(lockOrder).toBeLessThan(
      prisma.dispatch_routes.updateMany.mock.invocationCallOrder[0],
    );
  });

  it('r3: la fila bloqueada ya tiene otro conductor → 409 sin escribir ni avisar', async () => {
    setRoute(route({ status: 'dispatched', driver_user_id: OTHER_CARRIER_ID }));
    setLockedRow(route({ status: 'dispatched', driver_user_id: 99 }));

    const err = await service
      .assignCarrier(500, { driver_user_id: CARRIER_ID })
      .catch((e) => e);

    expect(err).toBeInstanceOf(VendixHttpException);
    expect(err.errorCode).toBe('DSP_ROUTE_NOT_EDITABLE_001');
    expect(prisma.dispatch_routes.updateMany).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('r3: la fila bloqueada pasó a in_transit → 409 sin escribir', async () => {
    setRoute(route({ status: 'dispatched', driver_user_id: OTHER_CARRIER_ID }));
    setLockedRow(route({ status: 'in_transit', driver_user_id: OTHER_CARRIER_ID }));

    const err = await service
      .assignCarrier(500, { driver_user_id: CARRIER_ID })
      .catch((e) => e);

    expect(err.errorCode).toBe('DSP_ROUTE_NOT_EDITABLE_001');
    expect(prisma.dispatch_routes.updateMany).not.toHaveBeenCalled();
  });

  it('usuario sin rol carrier o de otra tienda → 400', async () => {
    prisma.store_users.findFirst.mockResolvedValue(null);
    await expect(
      service.assignCarrier(500, { driver_user_id: 99 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.dispatch_routes.updateMany).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('repartidor que ya es auxiliar de la ruta → 400', async () => {
    setRoute(
      route({ assistants: [{ user_id: CARRIER_ID, name: 'Aux' }] }),
    );
    await expect(
      service.assignCarrier(500, { driver_user_id: CARRIER_ID }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.dispatch_routes.updateMany).not.toHaveBeenCalled();
  });

  it('ruta armada desde el pool (is_carrier_route) → 400', async () => {
    setRoute(
      route({ is_carrier_route: true }),
    );
    await expect(
      service.assignCarrier(500, { driver_user_id: CARRIER_ID }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.dispatch_routes.updateMany).not.toHaveBeenCalled();
  });

  it('ruta de otra tienda → 404', async () => {
    setRoute(null);
    await expect(
      service.assignCarrier(500, { driver_user_id: CARRIER_ID }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('reasigna en dispatched con todas las paradas pending', async () => {
    setRoute(
      route({ status: 'dispatched', driver_user_id: OTHER_CARRIER_ID }),
    );
    await service.assignCarrier(500, { driver_user_id: CARRIER_ID });

    expect(prisma.dispatch_route_stops.count).toHaveBeenCalledWith({
      where: { route_id: 500, status: { notIn: ['pending', 'released'] } },
    });
    expect(prisma.dispatch_routes.updateMany).toHaveBeenCalled();
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'dispatch_route.carrier_assigned',
      expect.objectContaining({
        driver_user_id: CARRIER_ID,
        previous_driver_user_id: OTHER_CARRIER_ID,
      }),
    );
  });

  it('dispatched con una parada iniciada o liquidada → 409 DSP_ROUTE_NOT_EDITABLE_001', async () => {
    setRoute(
      route({ status: 'dispatched', driver_user_id: OTHER_CARRIER_ID }),
    );
    prisma.dispatch_route_stops.count.mockResolvedValue(1);
    const err = await service
      .assignCarrier(500, { driver_user_id: CARRIER_ID })
      .catch((e) => e);
    expect(err).toBeInstanceOf(VendixHttpException);
    expect(err.errorCode).toBe('DSP_ROUTE_NOT_EDITABLE_001');
    expect(prisma.dispatch_routes.updateMany).not.toHaveBeenCalled();
  });

  it('en in_transit o closed → error DSP_ROUTE_NOT_EDITABLE_001', async () => {
    setRoute(
      route({ status: 'in_transit', driver_user_id: OTHER_CARRIER_ID }),
    );
    const err = await service
      .assignCarrier(500, { driver_user_id: CARRIER_ID })
      .catch((e) => e);
    expect(err).toBeInstanceOf(VendixHttpException);
    expect(err.errorCode).toBe('DSP_ROUTE_NOT_EDITABLE_001');
  });

  it('desasigna (null) en draft y emite el evento con el anterior', async () => {
    setRoute(
      route({ driver_user_id: CARRIER_ID }),
    );
    await service.assignCarrier(500, { driver_user_id: null });

    expect(prisma.store_users.findFirst).not.toHaveBeenCalled();
    expect(writtenData()).toEqual(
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
    setRoute(
      route({ status: 'dispatched', driver_user_id: CARRIER_ID }),
    );
    await expect(
      service.assignCarrier(500, { driver_user_id: null }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.dispatch_routes.updateMany).not.toHaveBeenCalled();
  });

  it('mismo repartidor → actualiza sin emitir evento', async () => {
    setRoute(
      route({ driver_user_id: CARRIER_ID }),
    );
    await service.assignCarrier(500, { driver_user_id: CARRIER_ID });
    expect(prisma.dispatch_routes.updateMany).toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('reemplaza un conductor externo y avisa al nuevo (anterior efectivo = null)', async () => {
    setRoute(
      route({ is_primary_driver_external: true, driver_user_id: OTHER_CARRIER_ID }),
    );
    await service.assignCarrier(500, { driver_user_id: CARRIER_ID });
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'dispatch_route.carrier_assigned',
      expect.objectContaining({
        driver_user_id: CARRIER_ID,
        previous_driver_user_id: null,
      }),
    );
  });

  describe('update() — PATCH :id (QUI-660 P2-3 / P3-1)', () => {
    it('cambiar el conductor interno emite el aviso a nuevo y anterior', async () => {
      setRoute(route({ driver_user_id: OTHER_CARRIER_ID }));
      await service.update(500, { driver_user_id: CARRIER_ID } as any);
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'dispatch_route.carrier_assigned',
        {
          store_id: STORE_ID,
          route_id: 500,
          route_number: 'PLN-500',
          driver_user_id: CARRIER_ID,
          previous_driver_user_id: OTHER_CARRIER_ID,
        },
      );
    });

    it('editar sin tocar el conductor no reasigna, pero avisa «planilla actualizada» (edited)', async () => {
      setRoute(route({ driver_user_id: CARRIER_ID }));
      prisma.dispatch_routes.update.mockImplementation((args: any) =>
        Promise.resolve({
          ...route({ driver_user_id: CARRIER_ID }),
          ...Object.fromEntries(
            Object.entries(args.data).filter(([, v]) => v !== undefined),
          ),
        }),
      );
      await service.update(500, { notes: 'x' } as any);
      expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'dispatch_route.carrier_route_updated',
        {
          store_id: STORE_ID,
          route_id: 500,
          route_number: 'PLN-500',
          driver_user_id: CARRIER_ID,
          change: 'edited',
        },
      );
    });

    it('si el conductor edita su propia planilla no se le avisa', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: STORE_ID,
        user_id: CARRIER_ID,
      } as any);
      setRoute(route({ driver_user_id: CARRIER_ID }));
      prisma.dispatch_routes.update.mockImplementation((args: any) =>
        Promise.resolve({
          ...route({ driver_user_id: CARRIER_ID }),
          ...Object.fromEntries(
            Object.entries(args.data).filter(([, v]) => v !== undefined),
          ),
        }),
      );
      await service.update(500, { notes: 'x' } as any);
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('pasar a externo sin driver_user_id suelta al interno (null) y le avisa', async () => {
      setRoute(route({ driver_user_id: CARRIER_ID }));
      await service.update(500, {
        is_primary_driver_external: true,
        external_driver_name: 'Ext',
        external_driver_id_number: '123',
      } as any);

      expect(prisma.dispatch_routes.update.mock.calls[0][0].data).toEqual(
        expect.objectContaining({
          driver_user_id: null,
          is_primary_driver_external: true,
        }),
      );
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'dispatch_route.carrier_assigned',
        expect.objectContaining({
          driver_user_id: null,
          previous_driver_user_id: CARRIER_ID,
        }),
      );
    });
  });

  describe('remove() — borrar un borrador asignado (QUI-660 r5 P2)', () => {
    beforeEach(() => {
      prisma.dispatch_routes.delete = jest.fn().mockResolvedValue({ id: 500 });
    });

    it('borrador con conductor interno → avisa «voided» tras el delete', async () => {
      setRoute(route({ driver_user_id: CARRIER_ID }));
      const result = await service.remove(500);

      expect(result).toEqual({ id: 500, deleted: true });
      expect(prisma.dispatch_routes.delete).toHaveBeenCalledWith({
        where: { id: 500 },
      });
      expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'dispatch_route.carrier_route_updated',
        {
          store_id: STORE_ID,
          route_id: 500,
          route_number: 'PLN-500',
          driver_user_id: CARRIER_ID,
          change: 'voided',
        },
      );
      expect(prisma.dispatch_routes.delete.mock.invocationCallOrder[0]).toBeLessThan(
        eventEmitter.emit.mock.invocationCallOrder[0],
      );
    });

    it('ruta del pool (is_carrier_route) → no avisa', async () => {
      setRoute(route({ is_carrier_route: true, driver_user_id: CARRIER_ID }));
      await service.remove(500);
      expect(prisma.dispatch_routes.delete).toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('sin conductor → no avisa', async () => {
      setRoute(route({ driver_user_id: null }));
      await service.remove(500);
      expect(prisma.dispatch_routes.delete).toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('si el delete falla → no avisa', async () => {
      setRoute(route({ driver_user_id: CARRIER_ID }));
      prisma.dispatch_routes.delete.mockRejectedValue(new Error('db down'));
      await expect(service.remove(500)).rejects.toThrow('db down');
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });
  });
});
