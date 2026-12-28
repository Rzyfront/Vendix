import { contentFingerprint } from './embedding-source.service';
import {
  RECONCILE_DAILY_MAX,
  RECONCILE_STORE_MAX,
  SearchIndexReconcilerService,
} from './search-index-reconciler.service';

/** QUI-1478: what should be in the search against what is there. */
describe('SearchIndexReconcilerService', () => {
  let redis: Map<string, string>;
  let records: Record<number, Array<{ id: number; content: string }>>;
  let stored: Record<number, Record<number, string>>;
  let queue: { add: jest.Mock; addBulk: jest.Mock; getJob: jest.Mock };
  /** Orders and expenses of the store, besides its products. */
  let others: Record<string, Array<{ id: number; content: string }>>;
  let refusalOf: jest.Mock;
  let service: SearchIndexReconcilerService;

  const many = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: n - i, content: `p${n - i}` }));
  const queued = () =>
    queue.addBulk.mock.calls.flatMap(([jobs]) =>
      jobs.map((job: any) => [job.data.store_id, job.data.entity_id]),
    );

  beforeEach(() => {
    redis = new Map();
    records = {};
    stored = {};
    others = {};
    queue = { add: jest.fn(), addBulk: jest.fn(), getJob: jest.fn() };
    refusalOf = jest.fn(async () => null);
    const client = {
      get: async (k: string) => redis.get(k) ?? null,
      set: async (k: string, v: string) => void redis.set(k, v),
      pipeline: () => {
        const chain = {
          incrby: (k: string, n: number) => {
            redis.set(k, String(Number(redis.get(k) ?? 0) + n));
            return chain;
          },
          expire: () => chain,
          exec: async () => [],
        };
        return chain;
      },
    };
    service = new SearchIndexReconcilerService(
      queue as any,
      client as any,
      {
        stores: {
          findMany: async () =>
            Object.keys(records).map((id) => ({
              id: Number(id),
              organization_id: 1,
            })),
        },
        $queryRawUnsafe: async (
          _sql: string,
          store: number,
          type: string,
          from: number,
          before: number,
        ) =>
          type === 'product'
            ? Object.entries(stored[store] ?? {})
                .map(([id, content]) => ({
                  entity_id: Number(id),
                  fingerprint: contentFingerprint(content),
                }))
                .filter((r) => r.entity_id >= from && r.entity_id < before)
            : [],
      } as any,
      {
        page: async (
          store: { store_id: number },
          type: string,
          page: { before_id?: number; take: number },
        ) =>
          (type === 'product' ? records[store.store_id] : (others[type] ?? []))
            .filter((r) => r.id < (page.before_id ?? Infinity))
            .slice(0, page.take),
      } as any,
      { refusalOf } as any,
    );
  });

  it('queues only what is missing or changed', async () => {
    records[1] = [
      { id: 3, content: 'nuevo' },
      { id: 2, content: 'cambiado' },
      { id: 1, content: 'igual' },
    ];
    stored[1] = { 2: 'antes', 1: 'igual' };
    const report = await service.run({ check_only: false });
    expect(queued()).toEqual([
      [1, 3],
      [1, 2],
    ]);
    expect(report).toMatchObject({
      records_checked: 3,
      pending: 2,
      queued: 2,
      capped: false,
    });
    await expect(service.lastReport()).resolves.toEqual(report);
  });

  it('what no longer belongs leaves the index, once, wherever it is', async () => {
    // Two full pages and a bit, with archived products above, between and below.
    records[1] = many(1_202).filter(({ id }) => ![1_202, 600, 1].includes(id));
    stored[1] = Object.fromEntries(many(1_202).map((r) => [r.id, r.content]));
    const report = await service.run({ check_only: false });
    expect(queued()).toEqual([
      [1, 1_202],
      [1, 600],
      [1, 1],
    ]);
    expect(report).toMatchObject({ pending: 3, queued: 3, capped: false });
    // Removing calls no provider: it does not use up the day.
    expect([...redis.keys()].some((k) => k.includes(':queued:'))).toBe(false);
  });

  it('a store left without records empties its index', async () => {
    records[1] = [];
    stored[1] = { 4: 'archivado' };
    expect((await service.run({ check_only: true })).pending).toBe(1);
    expect(queue.addBulk).not.toHaveBeenCalled();
    await service.run({ check_only: false });
    expect(queued()).toEqual([[1, 4]]);
  });

  it('check only: counts everything and spends nothing', async () => {
    records[1] = many(1_200);
    const report = await service.run({ check_only: true });
    expect(report).toMatchObject({ pending: 1_200, queued: 0, capped: false });
    expect(queue.addBulk).not.toHaveBeenCalled();
  });

  it('a store whose plan does not include it is not compared nor counted as failed', async () => {
    records[1] = many(2);
    refusalOf.mockResolvedValue('SUBSCRIPTION_005');
    const report = await service.run({ check_only: false });
    expect(report).toMatchObject({
      stores_not_included: 1,
      stores_checked: 0,
      queued: 0,
    });
  });

  it('caps each store and the day, and the next run starts where it stopped', async () => {
    for (let id = 1; id <= 7; id++)
      records[id] = many(RECONCILE_STORE_MAX + 10);
    const first = await service.run({ check_only: false });
    expect(first).toMatchObject({ queued: RECONCILE_DAILY_MAX, capped: true });
    expect(new Set(queued().map(([store]) => store))).toEqual(
      new Set([1, 2, 3, 4, 5]),
    );

    // Same day: nothing left to spend.
    queue.addBulk.mockClear();
    expect((await service.run({ check_only: false })).queued).toBe(0);

    // Next day: the stores left out go first.
    [...redis.keys()]
      .filter((k) => k.includes(':queued:'))
      .forEach((k) => redis.delete(k));
    await service.run({ check_only: false });
    expect(queued()[0][0]).toBe(6);
  });

  it('thousands of orders do not leave suppliers and expenses out', async () => {
    records[1] = [];
    others = { order: many(3_000), supplier: many(2), expense: many(3) };
    const report = await service.run({ check_only: false });
    const types = queue.addBulk.mock.calls.flatMap(([jobs]) =>
      jobs.map((job: any) => job.data.entity_type),
    );
    const count = (type: string) => types.filter((t) => t === type).length;
    expect([count('supplier'), count('expense'), count('order')]).toEqual([
      2,
      3,
      RECONCILE_STORE_MAX - 5,
    ]);
    expect(report).toMatchObject({ queued: RECONCILE_STORE_MAX, capped: true });
  });

  it.each([
    [400, true],
    [300, false],
  ])(
    'the store cap reached in its last page (%d orders after 700 products): the rest is told → %s',
    async (orders, capped) => {
      records[1] = many(700);
      others = { order: many(orders) };
      const report = await service.run({ check_only: false });
      expect(report).toMatchObject({ queued: RECONCILE_STORE_MAX, capped });
    },
  );

  it('what failed goes again the same day; what still waits is neither repeated nor counted', async () => {
    records[1] = many(3);
    const remove = jest.fn();
    const known: Record<string, unknown> = {
      'reindex-1-product-3': { finishedOn: 1, remove },
      'reindex-1-product-2': { remove },
    };
    queue.getJob.mockImplementation(async (id: string) => known[id]);
    const report = await service.run({ check_only: false });
    expect(queued()).toEqual([
      [1, 3],
      [1, 1],
    ]);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(report).toMatchObject({ pending: 3, queued: 2 });
    const spent = [...redis].find(([k]) => k.includes(':queued:'));
    expect(spent?.[1]).toBe('2');
  });

  it('one automatic run per day, even with two processes', async () => {
    const now = new Date('2026-06-01T07:00:00Z');
    await service.enqueue(false, 'cron:embedding-sync', now);
    expect(queue.add).toHaveBeenCalledWith(
      'reconcile-index',
      expect.objectContaining({ check_only: false }),
      expect.objectContaining({ jobId: 'reconcile-20260601' }),
    );
  });
});
