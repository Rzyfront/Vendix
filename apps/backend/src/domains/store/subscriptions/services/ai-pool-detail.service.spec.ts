import { AiPoolDetailService } from './ai-pool-detail.service';
import { AI_POOL_DEFAULT_RATES } from '../types/ai-pool-rates';

/** QUI-1477 — what the month of the AI balance was spent on. */
describe('AiPoolDetailService (QUI-1477)', () => {
  const now = new Date('2026-12-28T15:00:00Z');
  const startsAt = new Date('2026-12-20T15:00:00Z');
  let month: Record<string, unknown> | null;
  let logs: unknown[];
  let prisma: any;
  let service: AiPoolDetailService;

  beforeEach(() => {
    month = {
      status: { windows: [{ key: 'month', tokens_used: 1_000 }] },
      tokens: 1_000,
      startsAt,
      detail: {
        since: String(new Date('2026-12-27T15:00:00Z').getTime()),
        't:chat': '600',
        'q:chat': '3',
        'd:2026-12-27': '1000',
        'm:2026-12-27': '3',
        'u:5': '600',
        't:storefront': '400',
        'q:storefront': '2',
        'u:store': '400',
      },
    };
    logs = [];
    prisma = {
      $queryRaw: jest.fn(async () => logs),
      ai_engine_applications: {
        findMany: jest.fn().mockResolvedValue([
          { key: 'vex_assistant', ai_feature_category: 'conversations' },
          { key: 'rut_scanner', ai_feature_category: 'async_queue' },
          { key: 'product_embeddings', ai_feature_category: 'rag_embeddings' },
          { key: 'vexi_voice_tts', ai_feature_category: 'realtime_voice' },
        ]),
      },
      users: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 5, first_name: 'Ana', last_name: 'Prueba' }]),
      },
    };
    const pool = {
      rates: jest.fn().mockResolvedValue({ ...AI_POOL_DEFAULT_RATES }),
      readMonth: jest.fn(async () => month),
    };
    service = new AiPoolDetailService(pool as never, prisma);
  });

  const sum = (rows: Array<{ tokens: number }>) =>
    rows.reduce((total, row) => total + row.tokens, 0);

  it('items and days add up to the month, and nothing is read from the log', async () => {
    const detail = await service.getDetail(1, { people: false }, now);
    expect(detail.month.tokens).toBe(1_000);
    expect(sum(detail.month.items)).toBe(1_000);
    expect(sum(detail.month.days)).toBe(1_000);
    expect(detail.month.people).toBeNull();
    expect(detail.rates).toHaveLength(4);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.users.findMany).not.toHaveBeenCalled();
  });

  it('who manages the plan sees people, customers of the store and their share', async () => {
    const { month: m } = await service.getDetail(1, { people: true }, now);
    expect(m.people).toEqual([
      { user_id: 5, name: 'Ana Prueba', percent: 60 },
      { user_id: null, name: 'Clientes en la tienda', percent: 40 },
    ]);
  });

  it('what was spent before the release is split with the log and still adds up', async () => {
    month!.tokens = 1_100;
    logs = [
      { app_key: 'vex_assistant', user_id: 5, day: '2026-12-21', tokens: 200n, uses: 2n },
      { app_key: 'rut_scanner', user_id: null, day: '2026-12-22', tokens: 100n, uses: 1n },
      // Neither took anything from the balance back then.
      { app_key: 'product_embeddings', user_id: null, day: '2026-12-22', tokens: 9_000n, uses: 9n },
      { app_key: 'vexi_voice_tts', user_id: 5, day: '2026-12-22', tokens: 9_000n, uses: 9n },
    ];
    const { month: m } = await service.getDetail(1, { people: true }, now);
    expect(sum(m.items)).toBe(1_100);
    expect(sum(m.days)).toBe(1_100);
    expect(m.items.find((i) => i.kind === 'chat')).toMatchObject({ tokens: 667, quantity: 5 });
    expect(m.items.find((i) => i.kind === 'document')).toMatchObject({ tokens: 33, quantity: 1 });
    expect(m.items.some((i) => i.kind === 'voice')).toBe(false);
    expect(m.days[0]).toEqual({ date: '2026-12-21', tokens: 67, messages: 2 });
    expect(m.people!.reduce((t, p) => t + p.percent, 0)).toBe(100);
  });

  it('the log also counts the part of the prompt that came from the cache', async () => {
    month!.tokens = 1_100;
    await service.getDetail(1, { people: false }, now);
    const { sql } = prisma.$queryRaw.mock.calls[0][0];
    for (const column of [
      'prompt_tokens',
      'cache_read_tokens',
      'cache_creation_tokens',
      'completion_tokens',
    ])
      expect(sql).toContain(column);
  });

  it('without a log the earlier part is told as other uses', async () => {
    month!.tokens = 1_100;
    prisma.$queryRaw.mockRejectedValue(new Error('db'));
    const { month: m } = await service.getDetail(1, { people: false }, now);
    expect(m.items.find((i) => i.kind === 'other')).toMatchObject({ tokens: 100, quantity: 0 });
    expect(sum(m.items)).toBe(1_100);
  });

  it('a store without a subscription gets an empty month', async () => {
    month = null;
    await expect(service.getDetail(1, { people: true }, now)).resolves.toMatchObject({
      windows: [],
      month: { tokens: 0, items: [], days: [], people: null },
    });
  });
});
