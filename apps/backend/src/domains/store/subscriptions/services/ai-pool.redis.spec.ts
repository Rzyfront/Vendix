import Redis from 'ioredis';
import { AiPoolService } from './ai-pool.service';
import { deriveAiPoolLimits } from '../types/ai-pool';
import { parseAiPoolBreakdown } from '../types/ai-pool-detail';

/**
 * QUI-1477 — the script that charges the AI balance, on a real Redis: one
 * charge per id, and the breakdown always adds up to the month counter.
 * GitHub sets `QUERY_BUDGET_REDIS_PORT` («Backend Workflows Postgres»);
 * without it the cases are skipped.
 */
const port = Number(process.env.QUERY_BUDGET_REDIS_PORT);
const onRedis = port ? describe : describe.skip;

onRedis('AiPoolService on a real Redis (QUI-1477)', () => {
  const STORE = 900_000_000 + Math.floor(Math.random() * 1_000_000);
  // Real clock: the counters expire on real dates.
  const now = new Date();
  const anchor = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  let redis: Redis;
  let service: AiPoolService;

  beforeAll(() => {
    redis = new Redis({ host: 'localhost', port, db: 14 });
    const resolver = {
      resolveSubscription: jest.fn().mockResolvedValue({
        found: true,
        aiPool: deriveAiPoolLimits('esencial', 50_000_000),
        currentPeriodStart: anchor,
      }),
    };
    service = new AiPoolService(resolver as never, redis, { emit: jest.fn() } as never);
  });

  afterEach(async () => {
    const keys = await redis.keys(`ai:pool:*${STORE}*`);
    if (keys.length) await redis.del(...keys);
  });

  afterAll(async () => {
    await redis.quit();
  });

  it('charges each use once and keeps the breakdown equal to the month', async () => {
    const chat = { kind: 'chat' as const, messageId: 'm1', userId: 5 };
    await service.consume(STORE, 1_000, 'm1:a', now, chat);
    await service.consume(STORE, 2_000, 'm1:b', now, chat);
    await service.consume(STORE, 2_000, 'm1:b', now, chat);
    await service.consumeUse(STORE, 'image', 1, 'job-1', { userId: 5 }, now);
    await service.consumeUse(STORE, 'image', 1, 'job-1', { userId: 5 }, now);
    await service.consumeUse(STORE, 'voice', 30, 'v-1', { userId: 6 }, now);
    await service.consume(STORE, 700, 's-1', now, { kind: 'storefront', messageId: 's' });

    const month = await service.readMonth(STORE, now);
    const expected = 3_000 + 350_000 + 160_000 + 700;
    expect(month!.tokens).toBe(expected);
    expect(month!.status.windows.map((w) => w.tokens_used)).toEqual([
      expected,
      expected,
      expected,
    ]);

    const detail = parseAiPoolBreakdown(month!.detail);
    expect(Object.fromEntries(detail.kinds)).toEqual({
      chat: { tokens: 3_000, quantity: 1 },
      image: { tokens: 350_000, quantity: 1 },
      voice: { tokens: 160_000, quantity: 30_000 },
      storefront: { tokens: 700, quantity: 1 },
    });
    expect([...detail.days.values()]).toEqual([{ tokens: expected, messages: 2 }]);
    expect(Object.fromEntries(detail.people)).toEqual({
      '5': 353_000,
      '6': 160_000,
      store: 700,
    });
    expect(Number(month!.detail.since)).toBe(now.getTime());
  });

  it('two copies of the same job at once charge a single image', async () => {
    await Promise.all(
      Array.from({ length: 5 }, () =>
        service.consumeUse(STORE, 'image', 1, 'job-2', {}, now),
      ),
    );
    expect((await service.readMonth(STORE, now))!.tokens).toBe(350_000);
  });

  describe('a retry when the payer changed (plan ↔ top-up)', () => {
    const CAP = 50_000_000;
    let balance: number;
    let spent: number;
    let pool: AiPoolService;

    const used = async () => (await pool.readMonth(STORE, now))!.tokens;
    const closeWindows = async () => {
      const keys = await redis.keys(`ai:pool:${STORE}:*`);
      if (keys.length) await redis.del(...keys);
    };

    beforeEach(() => {
      spent = 0;
      const topups = {
        getActiveBalance: jest.fn(async () => ({ tokens: balance - spent })),
        consume: jest.fn(async (_store: number, tokens: number) => {
          const consumed = Math.min(tokens, balance - spent);
          spent += consumed;
          return { consumed, unconsumed: tokens - consumed };
        }),
      };
      const resolver = {
        resolveSubscription: jest.fn().mockResolvedValue({
          found: true,
          aiPool: deriveAiPoolLimits('esencial', CAP),
          currentPeriodStart: anchor,
        }),
      };
      pool = new AiPoolService(
        resolver as never,
        redis,
        { emit: jest.fn() } as never,
        topups as never,
      );
    });

    /** 100.000 left in the month, nothing spent in the other windows. */
    const almostFull = async () => {
      await pool.consume(STORE, CAP - 100_000, 'before', now);
      await redis.del(`ai:pool:${STORE}:s`);
      await redis.del(...(await redis.keys(`ai:pool:${STORE}:w:*`)));
    };

    it('an image between the two: the plan fills up and the top-up pays the rest, once', async () => {
      balance = 1_000_000;
      await almostFull();
      await pool.consumeUse(STORE, 'image', 1, 'job-6', {}, now);
      expect([await used(), spent]).toEqual([CAP, 250_000]);

      await pool.consumeUse(STORE, 'image', 1, 'job-6', {}, now);
      expect([await used(), spent]).toEqual([CAP, 250_000]);

      await closeWindows();
      await pool.consumeUse(STORE, 'image', 1, 'job-6', {}, now);
      expect([await used(), spent]).toEqual([0, 250_000]);
    });

    it('paid by the plan, which it filled: a top-up bought later does not pay it again', async () => {
      balance = 0;
      await almostFull();
      await pool.consumeUse(STORE, 'image', 1, 'job-3', {}, now);
      expect(await used()).toBe(CAP + 250_000);
      balance = 1_000_000;

      await pool.consumeUse(STORE, 'image', 1, 'job-3', {}, now);
      expect(spent).toBe(0);
      expect(await used()).toBe(CAP + 250_000);
    });

    it('paid by the top-up and the plan has room again: the plan does not pay it', async () => {
      balance = 1_000_000;
      await pool.consume(STORE, CAP, 'before', now);
      await pool.consumeUse(STORE, 'image', 1, 'job-4', {}, now);
      expect(spent).toBe(350_000);

      await closeWindows();
      await pool.consumeUse(STORE, 'image', 1, 'job-4', {}, now);
      expect(spent).toBe(350_000);
      expect(await used()).toBe(0);
    });

    it('paid in part by each one: the rest goes to the plan, once', async () => {
      balance = 100_000;
      await pool.consume(STORE, CAP, 'before', now);
      await pool.consumeUse(STORE, 'image', 1, 'job-5', {}, now);
      await pool.consumeUse(STORE, 'image', 1, 'job-5', {}, now);
      expect(spent).toBe(100_000);
      expect(await used()).toBe(CAP + 250_000);
    });
  });

  it('the breakdown expires with its month', async () => {
    await service.consume(STORE, 10, 'x', now);
    const [key] = await redis.keys(`ai:pool:${STORE}:d:*`);
    expect(await redis.ttl(key)).toBeGreaterThan(24 * 60 * 60);
  });
});
