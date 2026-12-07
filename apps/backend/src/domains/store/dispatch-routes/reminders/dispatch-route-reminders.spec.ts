import {
  DISPATCH_ROUTE_OVERDUE_SOURCE,
  isOverdueDispatchRoute,
  overdueDispatchRoutesWhere,
  startOfStoreToday,
} from './dispatch-route-overdue';
import { DispatchRouteRemindersJob } from './dispatch-route-reminders.job';
import { DispatchRouteReminderSource } from './dispatch-route-reminders.source';

const TZ = 'America/Bogota';
// 2026-12-06 10:00 en Bogotá (UTC-5).
const NOW = new Date('2026-12-06T15:00:00.000Z');
// Inicio del 6-dic en Bogotá.
const TODAY_START = new Date('2026-12-06T05:00:00.000Z');
// 7:00 del 6-dic en Bogotá (hora del resumen por defecto).
const DIGEST_TODAY = new Date('2026-12-06T12:00:00.000Z');

function storeSettings(settings: Record<string, unknown> = {}) {
  return jest.fn(async () => ({ settings, stores: { timezone: TZ } }));
}

describe('dispatch-route-overdue helpers', () => {
  it('el día de hoy empieza a medianoche en la zona de la tienda', () => {
    expect(startOfStoreToday(NOW, TZ)).toEqual(TODAY_START);
  });

  it('pendiente = abierta y planeada antes de hoy; hoy, cerrada o anulada no', () => {
    const yesterday = new Date('2026-12-05T20:00:00.000Z');
    const todayMorning = new Date('2026-12-06T13:00:00.000Z');
    expect(isOverdueDispatchRoute({ status: 'draft', planned_date: yesterday }, TODAY_START)).toBe(true);
    expect(isOverdueDispatchRoute({ status: 'dispatched', planned_date: yesterday }, TODAY_START)).toBe(true);
    expect(isOverdueDispatchRoute({ status: 'in_transit', planned_date: yesterday }, TODAY_START)).toBe(true);
    expect(isOverdueDispatchRoute({ status: 'in_transit', planned_date: todayMorning }, TODAY_START)).toBe(false);
    expect(isOverdueDispatchRoute({ status: 'closed', planned_date: yesterday }, TODAY_START)).toBe(false);
    expect(isOverdueDispatchRoute({ status: 'voided', planned_date: yesterday }, TODAY_START)).toBe(false);
  });

  it('el filtro es de la tienda, solo estados abiertos y antes de hoy', () => {
    expect(overdueDispatchRoutesWhere(7, TODAY_START)).toEqual({
      store_id: 7,
      status: { in: ['draft', 'dispatched', 'in_transit'] },
      planned_date: { lt: TODAY_START },
    });
  });
});

describe('DispatchRouteRemindersJob', () => {
  function setup(opts: {
    routes: Array<{
      id: number;
      store_id: number;
      planned_date: Date;
      store?: { industries: string[] };
    }>;
    existing?: number[];
    settings?: Record<string, unknown>;
  }) {
    const routes = opts.routes.map((route) => ({
      store: { industries: ['retail'] },
      ...route,
    }));
    const prisma = {
      dispatch_routes: { findMany: jest.fn(async () => routes) },
      store_settings: { findFirst: storeSettings(opts.settings) },
      scheduled_reminders: {
        findMany: jest.fn(async () => (opts.existing ?? []).map((source_id) => ({ source_id }))),
        createMany: jest.fn(async ({ data }: { data: unknown[] }) => ({ count: data.length })),
      },
    };
    const job = new DispatchRouteRemindersJob(prisma as any);
    return { job, prisma };
  }

  it('programa un aviso por ruta abierta vencida, hoy a la hora del resumen de la tienda', async () => {
    const { job, prisma } = setup({
      routes: [
        { id: 1, store_id: 7, planned_date: new Date('2026-12-04T14:00:00.000Z') },
        { id: 2, store_id: 7, planned_date: new Date('2026-12-06T13:00:00.000Z') }, // hoy
      ],
    });

    const result = await job.run(NOW);

    expect(prisma.dispatch_routes.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: { in: ['draft', 'dispatched', 'in_transit'] },
          // 31 días antes de NOW: tope de 30 días + 1 de margen por zona horaria.
          planned_date: { lt: NOW, gte: new Date('2026-11-05T15:00:00.000Z') },
        },
      }),
    );
    expect(prisma.scheduled_reminders.createMany).toHaveBeenCalledWith({
      data: [
        {
          store_id: 7,
          source_type: DISPATCH_ROUTE_OVERDUE_SOURCE,
          source_id: 1,
          kind: 'overdue',
          fire_at: DIGEST_TODAY,
        },
      ],
      skipDuplicates: true,
    });
    expect(result).toEqual({ stores: 1, overdue: 1, scheduled: 1 });
  });

  it('como máximo un aviso por ruta por día: no crea otro si ya hay fila de hoy', async () => {
    const { job, prisma } = setup({
      routes: [{ id: 1, store_id: 7, planned_date: new Date('2026-12-04T14:00:00.000Z') }],
      existing: [1],
      settings: { notifications: { daily_digest_hour: 9 } },
    });

    const result = await job.run(NOW);

    expect(prisma.scheduled_reminders.findMany).toHaveBeenCalledWith({
      where: {
        source_type: DISPATCH_ROUTE_OVERDUE_SOURCE,
        source_id: { in: [1] },
        fire_at: { gte: TODAY_START, lt: new Date('2026-12-07T05:00:00.000Z') },
      },
      select: { source_id: true },
    });
    expect(prisma.scheduled_reminders.createMany).not.toHaveBeenCalled();
    expect(result.scheduled).toBe(0);
  });

  it('respeta la hora del resumen configurada por la tienda', async () => {
    const { job, prisma } = setup({
      routes: [{ id: 3, store_id: 7, planned_date: new Date('2026-12-01T14:00:00.000Z') }],
      settings: { notifications: { daily_digest_hour: 9 } },
    });

    await job.run(NOW);

    const call = (prisma.scheduled_reminders.createMany.mock.calls[0] as any)[0];
    expect(call.data[0].fire_at).toEqual(new Date('2026-12-06T14:00:00.000Z'));
  });

  it('no programa avisos para tiendas cuya industria no tiene el módulo de Rutas', async () => {
    const { job, prisma } = setup({
      routes: [
        {
          id: 1,
          store_id: 8,
          planned_date: new Date('2026-12-04T14:00:00.000Z'),
          store: { industries: ['restaurant'] },
        },
      ],
    });

    expect(await job.run(NOW)).toEqual({ stores: 0, overdue: 0, scheduled: 0 });
    expect(prisma.store_settings.findFirst).not.toHaveBeenCalled();
    expect(prisma.scheduled_reminders.createMany).not.toHaveBeenCalled();
  });

  it('deja de avisar rutas abiertas con más de 30 días desde la fecha planeada', async () => {
    const { job, prisma } = setup({
      routes: [
        // 30 días antes del inicio de hoy en Bogotá: todavía avisa.
        { id: 1, store_id: 7, planned_date: new Date('2026-11-06T05:00:00.000Z') },
        // Un instante antes: abandonada, ya no avisa.
        { id: 2, store_id: 7, planned_date: new Date('2026-11-06T04:59:59.000Z') },
      ],
    });

    const result = await job.run(NOW);

    const call = (prisma.scheduled_reminders.createMany.mock.calls[0] as any)[0];
    expect(call.data.map((row: { source_id: number }) => row.source_id)).toEqual([1]);
    expect(result).toEqual({ stores: 1, overdue: 1, scheduled: 1 });
  });

  it('sin rutas abiertas vencidas no toca la tabla de recordatorios', async () => {
    const { job, prisma } = setup({ routes: [] });
    expect(await job.run(NOW)).toEqual({ stores: 0, overdue: 0, scheduled: 0 });
    expect(prisma.scheduled_reminders.createMany).not.toHaveBeenCalled();
  });
});

describe('DispatchRouteReminderSource', () => {
  const reminder = {
    id: 50,
    store_id: 7,
    source_type: DISPATCH_ROUTE_OVERDUE_SOURCE,
    source_id: 11,
    kind: 'overdue',
    fire_at: DIGEST_TODAY,
    attempts: 1,
  };

  function route(overrides: Record<string, unknown> = {}) {
    return {
      id: 11,
      route_number: 'RUT-0011',
      route_code: 'R11',
      status: 'in_transit',
      planned_date: new Date('2026-12-04T14:00:00.000Z'),
      external_driver_name: null,
      driver_user: { first_name: 'Ana', last_name: 'Pérez' },
      store: { industries: ['retail'] },
      ...overrides,
    };
  }

  function setup(found: unknown, users: Array<{ id: number }> = [{ id: 3 }, { id: 4 }]) {
    const prisma = {
      dispatch_routes: { findFirst: jest.fn(async () => found) },
      store_settings: { findFirst: storeSettings() },
      users: { findMany: jest.fn(async () => users) },
    };
    return { source: new DispatchRouteReminderSource(prisma as any), prisma };
  }

  it('avisa a quien puede ver Rutas con código, conductor, fecha planeada y enlace al detalle', async () => {
    const { source, prisma } = setup(route());

    const result = await source.resolve(reminder, NOW);

    expect(prisma.dispatch_routes.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 11, store_id: 7 } }),
    );
    const usersWhere = (prisma.users.findMany.mock.calls[0] as any)[0].where;
    expect(usersWhere.store_users).toEqual({ some: { store_id: 7 } });
    expect(usersWhere.user_roles.some.OR).toEqual([{ store_id: null }, { store_id: 7 }]);
    expect(usersWhere.user_roles.some.roles.role_permissions.some.permissions).toEqual({
      name: 'store:dispatch_routes:read',
      status: 'active',
    });
    expect(result).toEqual({
      action: 'notify',
      notifications: [
        {
          store_id: 7,
          user_ids: [3, 4],
          type: 'dispatch_route_overdue',
          title: 'Ruta pendiente de cierre',
          body: 'R11 · Conductor: Ana Pérez · Planeada: 04/12/2026 · En ruta',
          data: {
            kind: 'dispatch_route',
            dispatch_route_id: 11,
            route_code: 'R11',
            driver_name: 'Ana Pérez',
            planned_date: '2026-12-04T14:00:00.000Z',
            url: '/admin/orders/rutas/11',
          },
          dedupe_key: `dispatch_route_overdue:11:${DIGEST_TODAY.toISOString()}`,
        },
      ],
    });
  });

  it('usa el número de ruta y el conductor externo cuando no hay código ni conductor interno', async () => {
    const { source } = setup(
      route({ route_code: null, driver_user: null, external_driver_name: 'Luis Gómez', status: 'draft' }),
    );
    const result = await source.resolve(reminder, NOW);
    expect(result.action === 'notify' && result.notifications[0].body).toBe(
      'RUT-0011 · Conductor: Luis Gómez · Planeada: 04/12/2026 · Borrador',
    );
  });

  it.each(['closed', 'voided'])('una ruta %s deja de generar recordatorios', async (status) => {
    const { source, prisma } = setup(route({ status }));
    const result = await source.resolve(reminder, NOW);
    expect(result).toEqual({ action: 'skip', reason: `Route is not pending close (${status})` });
    expect(prisma.users.findMany).not.toHaveBeenCalled();
  });

  it('una ruta re-fechada a hoy ya no es pendiente', async () => {
    const { source } = setup(route({ planned_date: new Date('2026-12-06T13:00:00.000Z') }));
    expect((await source.resolve(reminder, NOW)).action).toBe('skip');
  });

  it('nunca avisa de otra tienda: si la ruta no es de la tienda de la fila, se salta', async () => {
    const { source } = setup(null);
    expect(await source.resolve(reminder, NOW)).toEqual({
      action: 'skip',
      reason: 'Route no longer exists',
    });
  });

  it('se salta si la industria de la tienda no tiene el módulo de Rutas', async () => {
    const { source } = setup(route({ store: { industries: ['restaurant'] } }));
    const result = await source.resolve(reminder, NOW);
    expect(result).toEqual({
      action: 'skip',
      reason: 'Store industry has no dispatch routes module',
    });
  });

  it('se salta si nadie de la tienda tiene permiso sobre Rutas', async () => {
    const { source } = setup(route(), []);
    expect(await source.resolve(reminder, NOW)).toEqual({ action: 'skip', reason: 'No recipients' });
  });
});
