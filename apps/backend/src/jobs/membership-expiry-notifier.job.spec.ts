// El hub de notificaciones se sustituye: solo importa su contrato.
jest.mock('../domains/store/notifications/notifications.service', () => ({
  NotificationsService: class {},
}));

import { MembershipExpiryNotifierJob } from './membership-expiry-notifier.job';

/**
 * QUI-1196 (ticket §2.6) — el aviso «Membresía por vencer» usa los días de
 * anticipación de cada tienda (`notifications.membership_expiring_days`,
 * 1-30, default 3: el valor fijo de antes).
 */
const NOW = new Date('2026-12-08T06:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const inDays = (days: number) => new Date(NOW.getTime() + days * DAY);

interface MembershipRow {
  id: number;
  store_id: number;
  period_end: Date;
}

interface Window {
  gte: Date;
  lte: Date;
}

interface FindManyArgs {
  where: {
    period_end?: Window;
    OR?: { store_id: { in: number[] }; period_end: Window }[];
  };
  distinct?: string[];
  orderBy?: { period_end: 'asc' | 'desc' } | Array<Record<string, 'asc' | 'desc'>>;
  take?: number;
  cursor?: { id: number };
  skip?: number;
}

const inWindow = (date: Date, window: Window) => date >= window.gte && date <= window.lte;

/** In-memory `memberships.findMany` that honors the filters the job sends. */
function membershipsTable(rows: MembershipRow[]) {
  return jest.fn(async (args: FindManyArgs) => {
    let result = rows.filter((m) => {
      if (args.where.period_end && !inWindow(m.period_end, args.where.period_end)) return false;
      if (args.where.OR) {
        return args.where.OR.some(
          (clause) => clause.store_id.in.includes(m.store_id) && inWindow(m.period_end, clause.period_end),
        );
      }
      return true;
    });
    if (args.distinct) {
      result = result.filter((m, i) => result.findIndex((o) => o.store_id === m.store_id) === i);
    }
    if (args.orderBy) {
      result = [...result].sort((a, b) => a.period_end.getTime() - b.period_end.getTime() || a.id - b.id);
    }
    if (args.cursor) result = result.slice(result.findIndex((m) => m.id === args.cursor!.id) + (args.skip ?? 0));
    if (args.take !== undefined) result = result.slice(0, args.take);
    return result.map((m) => ({ ...m, customer_id: 3, plan_id: 4 }));
  });
}

function build(opts: { memberships: MembershipRow[]; settings?: { store_id: number; settings: unknown }[] }) {
  const membershipsFindMany = membershipsTable(opts.memberships);
  const settingsFindMany = jest.fn(async (args: { where: { store_id: { in: number[] } } }) =>
    (opts.settings ?? []).filter((row) => args.where.store_id.in.includes(row.store_id)),
  );
  const client = {
    memberships: { findMany: membershipsFindMany },
    notifications: { findFirst: jest.fn(async () => null) },
    store_settings: { findMany: settingsFindMany },
  };
  const prisma = { withoutScope: () => client };
  const createAndBroadcast = jest.fn(async () => ({ id: 1 }));
  const job = new MembershipExpiryNotifierJob(prisma as never, { createAndBroadcast } as never);
  return { job, createAndBroadcast, membershipsFindMany, settingsFindMany };
}

const notifiedIds = (mock: jest.Mock) =>
  mock.mock.calls.map((call) => (call[4] as { membership_id: number }).membership_id);

const daysSetting = (store_id: number, value: unknown) => ({
  store_id,
  settings: { notifications: { membership_expiring_days: value } },
});

describe('MembershipExpiryNotifierJob · días de anticipación por tienda', () => {
  beforeAll(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
  });
  afterAll(() => jest.useRealTimers());

  it('sin configuración avisa con 3 días de anticipación y el mismo aviso de antes (S1.15)', async () => {
    const { job, createAndBroadcast } = build({
      memberships: [
        { id: 1, store_id: 7, period_end: inDays(2) },
        { id: 2, store_id: 7, period_end: inDays(3) },
        { id: 3, store_id: 7, period_end: inDays(5) },
      ],
    });

    expect(await job.runExpiringPass()).toBe(2);
    expect(notifiedIds(createAndBroadcast)).toEqual([1, 2]);
    expect(createAndBroadcast).toHaveBeenCalledWith(
      7,
      'membership_expiring',
      'Membresía por vencer',
      `La membresía #1 vence el ${inDays(2).toISOString().slice(0, 10)}.`,
      { membership_id: 1, customer_id: 3, plan_id: 4, period_end: inDays(2).toISOString() },
      { dedupe_key: `membership_expiring:1:${inDays(2).toISOString()}` },
    );
  });

  it('una tienda cuyos ajustes no traen el campo usa los 3 días de siempre', async () => {
    const { job, createAndBroadcast } = build({
      memberships: [
        { id: 1, store_id: 7, period_end: inDays(3) },
        { id: 2, store_id: 7, period_end: inDays(4) },
      ],
      settings: [{ store_id: 7, settings: { notifications: { sound_id: null } } }],
    });

    await job.runExpiringPass();
    expect(notifiedIds(createAndBroadcast)).toEqual([1]);
  });

  it('cada tienda usa sus propios días; cambiarlos en una no afecta a otra (S1.16)', async () => {
    const { job, createAndBroadcast } = build({
      memberships: [
        { id: 1, store_id: 7, period_end: inDays(5) },
        { id: 2, store_id: 8, period_end: inDays(5) },
        { id: 3, store_id: 9, period_end: inDays(2) },
        { id: 4, store_id: 9, period_end: inDays(0.5) },
      ],
      settings: [daysSetting(7, 10), daysSetting(9, 1)],
    });

    expect(await job.runExpiringPass()).toBe(2);
    expect(notifiedIds(createAndBroadcast).sort()).toEqual([1, 4]);
  });

  it.each([[0], [31], [400], [2.5], ['10'], [null]])(
    'un valor inválido (%p) vale el default de 3 días',
    async (value) => {
      const { job, createAndBroadcast } = build({
        memberships: [
          { id: 1, store_id: 7, period_end: inDays(2) },
          { id: 2, store_id: 7, period_end: inDays(9) },
        ],
        settings: [daysSetting(7, value)],
      });

      await job.runExpiringPass();
      expect(notifiedIds(createAndBroadcast)).toEqual([1]);
    },
  );

  it('sin membresías activas dentro del máximo de 30 días no lee ajustes ni avisa', async () => {
    const { job, createAndBroadcast, membershipsFindMany, settingsFindMany } = build({
      memberships: [{ id: 1, store_id: 7, period_end: inDays(31) }],
    });

    expect(await job.runExpiringPass()).toBe(0);
    const discovery = membershipsFindMany.mock.calls[0][0];
    expect(discovery.where.period_end).toEqual({ gte: NOW, lte: inDays(30) });
    expect(discovery.distinct).toEqual(['store_id']);
    expect(settingsFindMany).not.toHaveBeenCalled();
    expect(createAndBroadcast).not.toHaveBeenCalled();
  });

  it('las membresías fuera de la ventana de su tienda no ocupan el tope del lote', async () => {
    const outsideDefaultWindow = Array.from({ length: 600 }, (_, i) => ({
      id: 1000 + i,
      store_id: 7,
      period_end: inDays(5),
    }));
    const { job, createAndBroadcast, membershipsFindMany } = build({
      memberships: [...outsideDefaultWindow, { id: 1, store_id: 8, period_end: inDays(25) }],
      settings: [daysSetting(8, 30)],
    });

    expect(await job.runExpiringPass()).toBe(1);
    expect(notifiedIds(createAndBroadcast)).toEqual([1]);
    const batch = membershipsFindMany.mock.calls[1][0];
    expect(batch.take).toBe(500);
    expect(batch.orderBy).toEqual([{ period_end: 'asc' }, { id: 'asc' }]);
  });

  it('más de 500 membresías en ventana: lee las páginas siguientes en la misma corrida (r5 H7)', async () => {
    const many = Array.from({ length: 501 }, (_, i) => ({ id: i + 1, store_id: 7, period_end: inDays(2) }));
    const { job, createAndBroadcast, membershipsFindMany } = build({
      memberships: [...many, { id: 9000, store_id: 8, period_end: inDays(2) }],
    });

    expect(await job.runExpiringPass()).toBe(502);
    expect(notifiedIds(createAndBroadcast)).toContain(9000);
    expect(membershipsFindMany.mock.calls[2][0]).toMatchObject({ cursor: { id: 500 }, skip: 1 });
  });

  it('lee los ajustes una sola vez por corrida y solo de las tiendas con candidatas', async () => {
    const { job, settingsFindMany } = build({
      memberships: [
        { id: 1, store_id: 7, period_end: inDays(1) },
        { id: 2, store_id: 8, period_end: inDays(20) },
        { id: 3, store_id: 9, period_end: inDays(40) },
      ],
    });

    await job.runExpiringPass();
    expect(settingsFindMany).toHaveBeenCalledTimes(1);
    expect(settingsFindMany.mock.calls[0][0].where.store_id.in.sort()).toEqual([7, 8]);
  });

  // QUI-1196 r1 H2: con la campana apagada y el correo encendido no queda fila
  // de campana que el job encuentre; la clave estable que envía hace que la
  // cola no repita el correo en la corrida siguiente.
  it('dos corridas con la campana apagada envían la misma clave estable por membresía y periodo', async () => {
    const { job, createAndBroadcast } = build({
      memberships: [{ id: 5, store_id: 7, period_end: inDays(2) }],
    });
    createAndBroadcast.mockResolvedValue(null as never);

    await job.runExpiringPass();
    await job.runExpiringPass();

    const key = `membership_expiring:5:${inDays(2).toISOString()}`;
    expect(createAndBroadcast).toHaveBeenCalledTimes(2);
    for (const call of createAndBroadcast.mock.calls as unknown[][]) {
      expect(call[5]).toEqual({ dedupe_key: key });
    }
  });
});
