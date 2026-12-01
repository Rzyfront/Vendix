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
  user: { id: number; first_name: string; last_name: string };
};

type FakeTxn = {
  production_session_id: number | null;
  product_id: number;
  product_variant_id: number | null;
  quantity_change: number;
  products: { name: string; sku: string | null; stock_unit: string | null };
  product_variants: { name: string } | null;
};

function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([k, v]) => v === undefined || row[k] === v);
}

describe('ProductionSessionsService', () => {
  let sessions: FakeSession[];
  let txns: FakeTxn[];
  let ordersBySession: Record<number, number>;
  let service: ProductionSessionsService;
  let roles: string[];
  let nextId: number;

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
    roles = [];
    nextId = 1;

    const prismaMock: any = {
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
      },
      production_orders: {
        count: jest.fn(async ({ where }: any) => ordersBySession[where.production_session_id] ?? 0),
      },
    };

    jest
      .spyOn(RequestContextService, 'getContext')
      .mockImplementation(() => ({ store_id: STORE_ID, user_id: USER_ID, roles }) as any);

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
});
