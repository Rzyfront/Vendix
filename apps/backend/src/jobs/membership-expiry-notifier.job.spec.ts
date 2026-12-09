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
    id?: { notIn?: number[]; gt?: number };
    OR?: { store_id: { in: number[] }; period_end: Window }[];
  };
  distinct?: string[];
  orderBy?: Record<string, 'asc' | 'desc'> | Array<Record<string, 'asc' | 'desc'>>;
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
      if (args.where.id?.notIn?.includes(m.id)) return false;
      if (args.where.id?.gt !== undefined && m.id <= args.where.id.gt) return false;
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
    if (Array.isArray(args.orderBy)) {
      result = [...result].sort((a, b) => a.period_end.getTime() - b.period_end.getTime() || a.id - b.id);
    } else if (args.orderBy?.id) {
      result = [...result].sort((a, b) => a.id - b.id);
    } else if (args.orderBy) {
      result = [...result].sort((a, b) => a.period_end.getTime() - b.period_end.getTime());
    }
    // Prisma anchors a cursor by its sort values even when that row is outside
    // the filter, then `skip` drops the next row: the job must not use one.
    if (args.cursor) throw new Error('cursor pagination skips rows across filters');
    if (args.take !== undefined) result = result.slice(0, args.take);
    return result.map((m) => ({ ...m, customer_id: 3, plan_id: 4 }));
  });
}

/** Flow of a store as the policy resolves it: only `enabled` matters to the job. */
const flow = (enabled: boolean) => ({ flow_key: 'x', enabled }) as never;
const STAFF_ON = flow(true);

function build(opts: {
  memberships: MembershipRow[];
  settings?: { store_id: number; settings: unknown }[];
  /** `staff` / `customer` switches by store id; stores not listed have the staff flow on and the customer one off. */
  flows?: Record<number, { staff?: boolean; customer?: boolean }>;
}) {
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
  const resolveFlow = jest.fn(async (store_id: number, key: string) => {
    const f = opts.flows?.[store_id];
    return key.endsWith('_customer') ? flow(f?.customer ?? false) : f?.staff === false ? flow(false) : STAFF_ON;
  });
  const emit = jest.fn();
  const job = new MembershipExpiryNotifierJob(
    prisma as never,
    { createAndBroadcast } as never,
    { resolveFlow } as never,
    { emit } as never,
  );
  return { job, createAndBroadcast, membershipsFindMany, settingsFindMany, resolveFlow, emit, client };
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
      { dedupe_key: `membership_expiring:1:${inDays(2).toISOString()}`, flow: STAFF_ON },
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

  it('más de 500 membresías en ventana: la primera página avisa como antes y las siguientes solo las que entraron hoy a su ventana', async () => {
    // 501 vencen en 1,5 días (ya estaban en la ventana de 3 días ayer): la 501
    // no cabía en el lote de 500 de antes y tampoco avisa ahora, sin ráfaga.
    // La 9000 vence en 2,5 días: entró a la ventana en el último día.
    const many = Array.from({ length: 501 }, (_, i) => ({ id: i + 1, store_id: 7, period_end: inDays(1.5) }));
    const { job, createAndBroadcast, membershipsFindMany } = build({
      memberships: [...many, { id: 9000, store_id: 8, period_end: inDays(2.5) }],
    });

    expect(await job.runExpiringPass()).toBe(501);
    const ids = notifiedIds(createAndBroadcast);
    expect(ids).toContain(9000);
    expect(ids).not.toContain(501);
    expect(membershipsFindMany.mock.calls[2][0]).toMatchObject({ orderBy: { id: 'asc' }, take: 500 });
    expect((membershipsFindMany.mock.calls[2][0].where.id as { notIn: number[] }).notIn).toHaveLength(500);
    expect(membershipsFindMany.mock.calls[2][0].where.OR).toEqual([
      { store_id: { in: [7, 8] }, period_end: { gte: inDays(2), lte: inDays(3) } },
    ]);
  });

  it('las páginas siguientes no se saltan ninguna membresía que entró hoy a su ventana, ni al cruzar 500', async () => {
    // Página 1: 500 que vencen en 1,5 días. Las 1000..1500 vencen en 2,5 días
    // (entraron hoy): ninguna queda fuera, tampoco la primera de cada página.
    const old = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, store_id: 7, period_end: inDays(1.5) }));
    const today = Array.from({ length: 501 }, (_, i) => ({ id: 1000 + i, store_id: 7, period_end: inDays(2.5) }));
    const { job, createAndBroadcast, membershipsFindMany } = build({ memberships: [...old, ...today] });

    expect(await job.runExpiringPass()).toBe(1001);
    const ids = notifiedIds(createAndBroadcast);
    expect(new Set(ids).size).toBe(1001);
    expect(ids).toEqual(expect.arrayContaining([1000, 1499, 1500]));
    expect(membershipsFindMany.mock.calls[3][0].where.id).toMatchObject({ gt: 1499 });
  });

  it('las páginas siguientes usan el último día de la ventana de cada tienda', async () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, store_id: 7, period_end: inDays(1) }));
    const { job, createAndBroadcast, membershipsFindMany } = build({
      memberships: [
        ...many,
        { id: 9001, store_id: 8, period_end: inDays(20) },
        { id: 9002, store_id: 8, period_end: inDays(29.5) },
      ],
      settings: [daysSetting(8, 30)],
    });

    await job.runExpiringPass();
    expect(notifiedIds(createAndBroadcast)).toContain(9002);
    expect(notifiedIds(createAndBroadcast)).not.toContain(9001);
    expect(membershipsFindMany.mock.calls[2][0].where.OR).toEqual(
      expect.arrayContaining([
        { store_id: { in: [8] }, period_end: { gte: inDays(29), lte: inDays(30) } },
      ]),
    );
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

  // QUI-1196: con la campana apagada y el correo encendido no queda fila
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
      expect(call[5]).toEqual({ dedupe_key: key, flow: STAFF_ON });
    }
  });
});

describe('MembershipExpiryNotifierJob · flujos resueltos una vez por tienda y mensaje al cliente', () => {
  beforeAll(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
  });
  afterAll(() => jest.useRealTimers());

  it('con el aviso del equipo y el del cliente apagados no recorre membresías ni busca filas de campana', async () => {
    const { job, createAndBroadcast, membershipsFindMany, settingsFindMany, client, emit } = build({
      memberships: [{ id: 1, store_id: 7, period_end: inDays(2) }],
      flows: { 7: { staff: false, customer: false } },
    });

    expect(await job.runExpiringPass()).toBe(0);
    expect(membershipsFindMany).toHaveBeenCalledTimes(1); // only the store discovery
    expect(settingsFindMany).not.toHaveBeenCalled();
    expect(client.notifications.findFirst).not.toHaveBeenCalled();
    expect(createAndBroadcast).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('resuelve cada flujo una sola vez por tienda y no por membresía', async () => {
    const { job, resolveFlow } = build({
      memberships: [
        { id: 1, store_id: 7, period_end: inDays(1) },
        { id: 2, store_id: 7, period_end: inDays(2) },
        { id: 3, store_id: 8, period_end: inDays(2) },
      ],
    });

    await job.runExpiringPass();
    expect(resolveFlow.mock.calls.filter(([, key]) => key === 'membership_expiring')).toHaveLength(2);
    expect(resolveFlow.mock.calls.filter(([, key]) => key === 'membership_expiring_customer')).toHaveLength(2);
  });

  it('con solo el mensaje al cliente encendido emite el evento sin crear fila de campana', async () => {
    const { job, createAndBroadcast, client, emit } = build({
      memberships: [{ id: 1, store_id: 7, period_end: inDays(2) }],
      flows: { 7: { staff: false, customer: true } },
    });

    expect(await job.runExpiringPass()).toBe(0);
    expect(client.notifications.findFirst).not.toHaveBeenCalled();
    expect(createAndBroadcast).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith('membership.customer_expiring', {
      store_id: 7,
      membership_id: 1,
      customer_id: 3,
      plan_id: 4,
      period_end: inDays(2).toISOString(),
    });
  });

  it('con los dos encendidos avisa al equipo con el flujo ya resuelto y también al cliente', async () => {
    const { job, createAndBroadcast, emit } = build({
      memberships: [{ id: 1, store_id: 7, period_end: inDays(2) }],
      flows: { 7: { staff: true, customer: true } },
    });

    expect(await job.runExpiringPass()).toBe(1);
    expect(createAndBroadcast).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('el aviso del cliente no depende de la fila de campana: una fila previa del equipo no lo frena', async () => {
    const { job, client, emit } = build({
      memberships: [{ id: 1, store_id: 7, period_end: inDays(2) }],
      flows: { 7: { staff: true, customer: true } },
    });
    client.notifications.findFirst.mockResolvedValue({ id: 99 } as never);

    await job.runExpiringPass();
    expect(emit).toHaveBeenCalledTimes(1);
  });

  describe('vencidas', () => {
    function buildExpired(flows: Record<number, { staff?: boolean; customer?: boolean }>) {
      const ctx = build({ memberships: [], flows });
      const rows = [{ id: 11, store_id: 7, customer_id: 3, plan_id: 4, period_end: inDays(-1) }];
      const updateMany = jest.fn(async () => ({ count: 1 }));
      (ctx.client as any).memberships.findMany = jest.fn(async () => rows);
      (ctx.client as any).memberships.updateMany = updateMany;
      return { ...ctx, updateMany };
    }

    it('transiciona siempre; con ambos flujos apagados no avisa a nadie', async () => {
      const { job, updateMany, createAndBroadcast, emit } = buildExpired({ 7: { staff: false, customer: false } });
      expect(await job.runExpiredPass()).toBe(1);
      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(createAndBroadcast).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });

    it('con ambos flujos encendidos avisa al equipo con su flujo y emite el evento del cliente', async () => {
      const { job, createAndBroadcast, emit } = buildExpired({ 7: { staff: true, customer: true } });
      await job.runExpiredPass();
      expect(createAndBroadcast).toHaveBeenCalledTimes(1);
      expect((createAndBroadcast.mock.calls[0] as unknown[])[5]).toEqual({ flow: STAFF_ON });
      expect(emit).toHaveBeenCalledWith('membership.customer_expired', expect.objectContaining({ store_id: 7, membership_id: 11, customer_id: 3 }));
    });
  });
});
