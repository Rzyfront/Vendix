import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors';
import { ProductionSessionsService } from './production-sessions.service';

/**
 * Sesión de producción del día. Fake en memoria que interpreta el `where` REAL
 * que el servicio pasa (tienda, usuario, estado) y que reproduce el índice
 * único parcial `production_sessions_one_open_per_user` con un P2002.
 *
 * Reloj fijo: 2026-11-30 15:00 UTC = 10:00 en America/Bogota → hoy es
 * 2026-11-30 en la tienda.
 */

const STORE_ID = 7;
const USER_ID = 11;
const OTHER_USER_ID = 12;

type FakeSession = {
  id: number;
  store_id: number;
  user_id: number;
  business_date: Date;
  status: 'open' | 'closed';
  started_at: Date;
  ended_at: Date | null;
  closed_by: number | null;
  closing_notes: string | null;
  summary: unknown;
  plant_id?: number | null;
  user: { id: number; first_name: string; last_name: string };
};

type FakePlant = { id: number; store_id: number; name: string; is_active: boolean; is_default: boolean };

type FakeTxn = {
  production_session_id: number | null;
  production_plant_id?: number | null;
  production_business_date?: Date | null;
  product_id: number;
  product_variant_id: number | null;
  quantity_change: number;
  products: { name: string; sku: string | null; stock_unit: string | null; store_id?: number };
  product_variants: { name: string } | null;
};

function same(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return (a ?? null) === (b ?? null);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !(v instanceof Date) && !Array.isArray(v);
}

function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v === undefined) return true;
    // `{ in: [...] }` (plants of the user, QUI-1013 fase 2).
    if (isPlainObject(v) && Array.isArray(v.in)) return (v.in as unknown[]).includes(row[k]);
    // Relation filter (e.g. `products: { store_id }`): match the nested row.
    if (isPlainObject(v)) return isPlainObject(row[k]) && matches(row[k] as Record<string, unknown>, v);
    return same(row[k], v);
  });
}

describe('ProductionSessionsService', () => {
  let sessions: FakeSession[];
  let txns: FakeTxn[];
  let ordersBySession: Record<number, number>;
  let plants: FakePlant[];
  let assignments: Array<{ store_id: number; user_id: number; plant_id: number }>;
  let service: ProductionSessionsService;
  let roles: string[];
  let nextId: number;
  let prismaMock: any;

  const session = (over: Partial<FakeSession>): FakeSession => ({
    id: nextId++,
    store_id: STORE_ID,
    user_id: USER_ID,
    business_date: new Date('2026-11-30T00:00:00.000Z'),
    status: 'open',
    started_at: new Date('2026-11-30T13:00:00.000Z'),
    ended_at: null,
    closed_by: null,
    closing_notes: null,
    summary: null,
    user: { id: over.user_id ?? USER_ID, first_name: 'Ana', last_name: 'Ruiz' },
    ...over,
  });

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-30T15:00:00.000Z'));
    sessions = [];
    txns = [];
    ordersBySession = {};
    plants = [];
    assignments = [];
    roles = [];
    nextId = 1;

    prismaMock = {
      store_settings: {
        findFirst: jest.fn(async () => ({
          settings: {},
          stores: { timezone: 'America/Bogota' },
        })),
      },
      production_sessions: {
        findFirst: jest.fn(async ({ where }: any) => {
          const rows = sessions
            .filter((s) => matches(s as any, where))
            .sort((a, b) => b.started_at.getTime() - a.started_at.getTime());
          return rows[0] ?? null;
        }),
        findMany: jest.fn(async ({ where }: any) =>
          sessions
            .filter((s) => matches(s as any, where))
            .sort((a, b) => a.started_at.getTime() - b.started_at.getTime()),
        ),
        create: jest.fn(async ({ data }: any) => {
          const clash = sessions.some(
            (s) => s.store_id === data.store_id && s.user_id === data.user_id && s.status === 'open',
          );
          if (clash) throw Object.assign(new Error('unique'), { code: 'P2002' });
          const row = session({ ...data, ended_at: null });
          sessions.push(row);
          return row;
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const rows = sessions.filter((s) => matches(s as any, where));
          rows.forEach((s) => Object.assign(s, data));
          return { count: rows.length };
        }),
      },
      inventory_transactions: {
        findMany: jest.fn(async ({ where }: any) =>
          txns.filter((t) => t.production_session_id === where.production_session_id),
        ),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const rows = txns.filter((t) => matches(t as any, where));
          rows.forEach((t) => Object.assign(t, data));
          return { count: rows.length };
        }),
      },
      manufacturing_plants: {
        findFirst: jest.fn(async ({ where, orderBy }: any) => {
          const rows = plants
            .filter((p) => matches(p as any, where))
            .sort((a, b) =>
              Array.isArray(orderBy) ? Number(b.is_default) - Number(a.is_default) || a.id - b.id : a.id - b.id,
            );
          return rows[0] ?? null;
        }),
        findMany: jest.fn(async ({ where }: any) =>
          plants.filter((p) => matches(p as any, where)).sort((a, b) => a.id - b.id),
        ),
      },
      manufacturing_plant_users: {
        findMany: jest.fn(async ({ where }: any) =>
          assignments.filter((a) => matches(a as any, where)).map((a) => ({ plant_id: a.plant_id })),
        ),
      },
      production_orders: {
        count: jest.fn(async ({ where }: any) => ordersBySession[where.production_session_id] ?? 0),
      },
    };

    jest
      .spyOn(RequestContextService, 'getContext')
      .mockImplementation(() => ({ store_id: STORE_ID, user_id: USER_ID, roles }) as any);

    prismaMock.$transaction = jest.fn(async (cb: (tx: unknown) => unknown) => cb(prismaMock));
    service = new ProductionSessionsService(prismaMock);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('start crea la sesión del día de negocio de la tienda, abierta y activa', async () => {
    const view = await service.start();

    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ store_id: STORE_ID, user_id: USER_ID, status: 'open' });
    expect(view).toMatchObject({ business_date: '2026-11-30', state: 'active', status: 'open' });
    expect(view.started_at).toEqual(new Date('2026-11-30T15:00:00.000Z'));
  });

  it('start es idempotente: con una sesión activa de hoy devuelve la misma sin crear otra', async () => {
    const first = await service.start();
    const second = await service.start();

    expect(second.id).toBe(first.id);
    expect(sessions).toHaveLength(1);
  });

  it('start con una sesión vencida la cierra como vencida y abre la de hoy', async () => {
    const stale = session({
      business_date: new Date('2026-11-29T00:00:00.000Z'),
      started_at: new Date('2026-11-29T14:00:00.000Z'),
    });
    sessions.push(stale);

    const view = await service.start();

    expect(stale.status).toBe('closed');
    expect(stale.ended_at).toEqual(new Date('2026-11-30T15:00:00.000Z'));
    expect(stale.summary).toMatchObject({ closed_as_expired: true });
    expect(view.id).not.toBe(stale.id);
    expect(view).toMatchObject({ business_date: '2026-11-30', state: 'active' });
  });

  it('start concurrente: si el índice parcial rechaza (P2002) devuelve la sesión que ganó', async () => {
    const winner = session({ started_at: new Date('2026-11-30T14:59:59.000Z') });
    const prisma = (service as any).prisma;
    // La primera lectura no ve la sesión (aún no existía); el create choca.
    prisma.production_sessions.findFirst.mockImplementationOnce(async () => null);
    sessions.push(winner);

    const view = await service.start();

    expect(view.id).toBe(winner.id);
    expect(sessions).toHaveLength(1);
  });

  it('getCurrent muestra la sesión abierta de un día anterior como vencida, con su started_at real', async () => {
    sessions.push(
      session({
        business_date: new Date('2026-11-29T00:00:00.000Z'),
        started_at: new Date('2026-11-29T14:00:00.000Z'),
      }),
    );

    const current = await service.getCurrent();

    expect(current.today).toBe('2026-11-30');
    expect(current.server_now).toBe('2026-11-30T15:00:00.000Z');
    expect(current.session).toMatchObject({ state: 'expired', business_date: '2026-11-29' });
    expect(current.session?.started_at).toEqual(new Date('2026-11-29T14:00:00.000Z'));
  });

  it('getCurrent sin sesión abierta devuelve session null', async () => {
    sessions.push(session({ status: 'closed' }));
    await expect(service.getCurrent()).resolves.toMatchObject({ session: null });
  });

  it('el consumo de la sesión es la suma neta de sus movimientos, agrupada por insumo y variante', async () => {
    const s = session({});
    sessions.push(s);
    ordersBySession[s.id] = 2;
    const flour = { name: 'Harina', sku: 'HAR', stock_unit: 'g' };
    txns.push(
      { production_session_id: s.id, product_id: 1, product_variant_id: null, quantity_change: -500, products: flour, product_variants: null },
      { production_session_id: s.id, product_id: 1, product_variant_id: null, quantity_change: -250, products: flour, product_variants: null },
      { production_session_id: s.id, product_id: 2, product_variant_id: 9, quantity_change: -3, products: { name: 'Azúcar', sku: null, stock_unit: 'kg' }, product_variants: { name: 'Morena' } },
      // De otra sesión: no cuenta.
      { production_session_id: 99, product_id: 1, product_variant_id: null, quantity_change: -1000, products: flour, product_variants: null },
    );

    const consumption = await service.buildConsumption(s.id);

    expect(consumption).toEqual({
      movement_count: 3,
      distinct_supplies: 2,
      orders_started: 2,
      supplies: [
        { product_id: 2, variant_id: 9, name: 'Azúcar', variant_name: 'Morena', sku: null, unit: 'kg', quantity: 3 },
        { product_id: 1, variant_id: null, name: 'Harina', variant_name: null, sku: 'HAR', unit: 'g', quantity: 750 },
      ],
    });
  });

  it('close cierra la sesión, congela el resumen y la sesión cerrada ya no es la actual', async () => {
    const s = session({});
    sessions.push(s);

    const view = await service.close(s.id, { closing_notes: 'fin' });

    expect(s).toMatchObject({ status: 'closed', closed_by: USER_ID, closing_notes: 'fin' });
    expect(s.summary).toMatchObject({ closed_as_expired: false, duration_seconds: 7200 });
    expect(view.state).toBe('closed');
    await expect(service.getCurrent()).resolves.toMatchObject({ session: null });
  });

  it('close de una sesión ya cerrada responde PRODUCTION_SESSION_ALREADY_CLOSED', async () => {
    const s = session({ status: 'closed' });
    sessions.push(s);
    await expect(service.close(s.id, {})).rejects.toMatchObject({
      errorCode: 'PRODUCTION_SESSION_ALREADY_CLOSED',
    });
  });

  it('close de la sesión de otro usuario sin rol privilegiado responde PRODUCTION_SESSION_NOT_OWNER', async () => {
    const s = session({ user_id: OTHER_USER_ID });
    sessions.push(s);

    const error = await service.close(s.id, {}).catch((e) => e);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('PRODUCTION_SESSION_NOT_OWNER');
    expect(s.status).toBe('open');
  });

  it('un owner sí puede cerrar la sesión de otro usuario', async () => {
    roles = ['owner'];
    const s = session({ user_id: OTHER_USER_ID });
    sessions.push(s);

    await service.close(s.id, {});

    expect(s).toMatchObject({ status: 'closed', closed_by: USER_ID });
  });

  it('close de una sesión de otra tienda responde PRODUCTION_SESSION_NOT_FOUND', async () => {
    const s = session({ store_id: 999 });
    sessions.push(s);
    await expect(service.close(s.id, {})).rejects.toMatchObject({
      errorCode: 'PRODUCTION_SESSION_NOT_FOUND',
    });
  });

  it('assertCanProduce: sin sesión REQUIRED, con la de ayer abierta EXPIRED, con la de hoy devuelve su id', async () => {
    await expect(service.assertCanProduce()).rejects.toMatchObject({
      errorCode: 'PRODUCTION_SESSION_REQUIRED',
      message: 'No tienes una sesión de producción activa. Inicia tu sesión de producción del día para producir.',
    });

    const stale = session({ business_date: new Date('2026-11-29T00:00:00.000Z') });
    sessions.push(stale);
    await expect(service.assertCanProduce()).rejects.toMatchObject({
      errorCode: 'PRODUCTION_SESSION_EXPIRED',
      message: 'Tu sesión de producción de un día anterior sigue abierta. Ciérrala e inicia la de hoy para producir.',
    });

    stale.status = 'closed';
    const today = session({});
    sessions.push(today);
    await expect(service.assertCanProduce()).resolves.toBe(today.id);
  });

  it('assertCanProduce: la sesión abierta de OTRO usuario no habilita a este', async () => {
    sessions.push(session({ user_id: USER_ID + 1 }));
    await expect(service.assertCanProduce()).rejects.toMatchObject({
      errorCode: 'PRODUCTION_SESSION_REQUIRED',
    });
  });

  describe('planta de la sesión', () => {
    const plant = (over: Partial<FakePlant>): FakePlant => ({
      id: 1, store_id: STORE_ID, name: 'Cocina', is_active: true, is_default: false, ...over,
    });
    const flour = { name: 'Harina', sku: 'HAR', stock_unit: 'g', store_id: STORE_ID };

    it('QUI-1013 fase 2: en Planta, con varias plantas activas, iniciar sin elegir responde MFG_PLANT_REQUIRED y no abre nada; eligiendo, abre en esa', async () => {
      plants.push(plant({ id: 1, name: 'Cocina' }), plant({ id: 2, name: 'Panadería', is_default: true }));

      await expect(service.start({ site: 'plant' })).rejects.toMatchObject({ errorCode: 'MFG_PLANT_REQUIRED' });
      expect(sessions).toHaveLength(0);
      const current = await service.getCurrent();
      expect(current).toMatchObject({
        default_plant_id: 2,
        requires_plant_choice: true,
        plants: [
          { id: 1, name: 'Cocina', is_default: false },
          { id: 2, name: 'Panadería', is_default: true },
        ],
      });

      const view = await service.start({ plant_id: 1, site: 'plant' });
      expect(sessions[0].plant_id).toBe(1);
      expect(view).toMatchObject({ plant_id: 1 });
    });

    it('QUI-1013 r1: la sesión de cocina (sin site o site kitchen) con varias plantas NO exige planta: abre en la por defecto, como antes', async () => {
      plants.push(plant({ id: 1, name: 'Cocina' }), plant({ id: 2, name: 'Panadería', is_default: true }));

      const view = await service.start();
      expect(sessions[0].plant_id).toBe(2);
      expect(view).toMatchObject({ plant_id: 2 });

      sessions.length = 0;
      await service.start({ site: 'kitchen' });
      expect(sessions[0].plant_id).toBe(2);
    });

    it('QUI-1013 r1: la cocina con una sola planta inicia en esa; en Planta también, sin pasos extra', async () => {
      plants.push(plant({ id: 3 }));
      await service.start();
      expect(sessions[0].plant_id).toBe(3);
      sessions.length = 0;
      await service.start({ site: 'plant' });
      expect(sessions[0].plant_id).toBe(3);
    });

    it('QUI-1013 fase 2: sin plantas la sesión inicia sin planta (cocina) y no pide elegir', async () => {
      await service.start();
      expect(sessions[0].plant_id).toBeNull();
      expect(await service.getCurrent()).toMatchObject({ requires_plant_choice: false, plants: [] });
    });

    it('QUI-1013 fase 2: un operario asignado a una sola de varias plantas inicia sin elegir en la suya y no puede pedir otra', async () => {
      plants.push(plant({ id: 1 }), plant({ id: 2, is_default: true }));
      assignments.push({ store_id: STORE_ID, user_id: USER_ID, plant_id: 1 });

      expect(await service.getCurrent()).toMatchObject({
        requires_plant_choice: false,
        plants: [{ id: 1 }],
      });
      await expect(service.start({ plant_id: 2 })).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_ACCESS_DENIED',
      });
      await service.start({ site: 'plant' });
      expect(sessions[0].plant_id).toBe(1);
    });

    it('QUI-1013 fase 2: el dueño ve todas las plantas aunque esté asignado; la sesión de otro en una planta ajena da 403 al operario', async () => {
      plants.push(plant({ id: 1 }), plant({ id: 2 }));
      assignments.push({ store_id: STORE_ID, user_id: USER_ID, plant_id: 1 });
      const other = session({ user_id: OTHER_USER_ID, plant_id: 2 });
      sessions.push(other);

      await expect(service.findOne(other.id)).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_ACCESS_DENIED',
      });
      roles = ['owner'];
      expect(await service.getCurrent()).toMatchObject({ requires_plant_choice: true });
      await expect(service.findOne(other.id)).resolves.toMatchObject({ id: other.id });
    });

    it('con una sola planta activa, esa es la por defecto aunque no esté marcada; elegir una planta inactiva responde MFG_PLANT_INACTIVE', async () => {
      plants.push(plant({ id: 4 }), plant({ id: 5, is_active: false }));

      await expect(service.start({ plant_id: 5 })).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_INACTIVE',
      });
      expect(sessions).toHaveLength(0);
      await service.start();
      expect(sessions[0].plant_id).toBe(4);
    });

    it('al abrirse reclama el consumo pendiente de pedidos programados de SU planta y SU día, no el de otra planta u otro día', async () => {
      plants.push(plant({ id: 1 }), plant({ id: 2, is_default: true }));
      const today = new Date('2026-11-30T00:00:00.000Z');
      const base = { product_variant_id: null, products: flour, product_variants: null };
      txns.push(
        { ...base, production_session_id: null, production_plant_id: 2, production_business_date: today, product_id: 1, quantity_change: -300 },
        { ...base, production_session_id: null, production_plant_id: 1, production_business_date: today, product_id: 1, quantity_change: -50 },
        { ...base, production_session_id: null, production_plant_id: 2, production_business_date: new Date('2026-11-29T00:00:00.000Z'), product_id: 1, quantity_change: -70 },
      );

      const view = await service.start({ plant_id: 2 });

      expect(txns.map((t) => t.production_session_id)).toEqual([view.id, null, null]);
      // Sesión y reclamo en una sola transacción, con la tienda explícita.
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(prismaMock.inventory_transactions.updateMany.mock.calls[0][0].where).toMatchObject({
        products: { store_id: STORE_ID },
      });
      expect(view.consumption.supplies).toEqual([
        expect.objectContaining({ product_id: 1, quantity: 300 }),
      ]);
    });

    it('no reclama consumo pendiente de la misma planta y día en otra tienda', async () => {
      plants.push(plant({ id: 2, is_default: true }));
      const today = new Date('2026-11-30T00:00:00.000Z');
      const otherStore = { ...flour, store_id: 999 };
      txns.push({
        product_variant_id: null, product_variants: null, products: otherStore,
        production_session_id: null, production_plant_id: 2, production_business_date: today, product_id: 1, quantity_change: -40,
      });

      await service.start({ plant_id: 2 });

      expect(txns[0].production_session_id).toBeNull();
    });

    it('attributeToPlant: la sesión del operador si es de esa planta; si no, la abierta de hoy de esa planta; sin ella, pendiente con planta y día', async () => {
      const mine = session({ plant_id: 1 });
      sessions.push(mine);
      await expect(service.attributeToPlant(mine.id, 1)).resolves.toEqual({
        production_session_id: mine.id,
        production_plant_id: null,
        production_business_date: null,
      });

      await expect(service.attributeToPlant(mine.id, 2)).resolves.toEqual({
        production_session_id: null,
        production_plant_id: 2,
        production_business_date: new Date('2026-11-30T00:00:00.000Z'),
      });

      const bakery = session({ user_id: OTHER_USER_ID, plant_id: 2 });
      sessions.push(bakery);
      await expect(service.attributeToPlant(mine.id, 2)).resolves.toMatchObject({
        production_session_id: bakery.id,
      });
    });
  });
});
