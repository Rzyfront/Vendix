import { AiPoolService } from './ai-pool.service';
import { deriveAiPoolLimits } from '../types/ai-pool';
import { VendixHttpException } from '../../../../common/errors';

/**
 * cuotas-ia-planes T2 — the store's single AI token pool: windows from the
 * payment date, 5 h from the first use, pause at 100 % with a clear message,
 * 80 % notice, fail-open, and the top-up seam for T7 (R23).
 */
describe('AiPoolService', () => {
  const STORE = 7;
  const anchor = new Date('2026-11-15T14:00:00.000Z');
  const now = new Date('2026-12-02T10:00:00.000Z');

  let store: Record<string, string>;
  let hashes: Record<string, Record<string, string>>;
  let redis: {
    get: jest.Mock;
    hmget: jest.Mock;
    eval: jest.Mock;
  };
  let resolver: { resolveSubscription: jest.Mock };

  const build = () => new AiPoolService(resolver as never, redis as never);

  beforeEach(() => {
    store = {};
    hashes = {};
    redis = {
      get: jest.fn(async (k: string) => store[k] ?? null),
      hmget: jest.fn(async (k: string, ...f: string[]) =>
        f.map((x) => hashes[k]?.[x] ?? null),
      ),
      eval: jest.fn().mockResolvedValue(1),
    };
    resolver = {
      resolveSubscription: jest.fn().mockResolvedValue({
        found: true,
        aiPool: deriveAiPoolLimits('esencial', 50_000_000),
        currentPeriodStart: anchor,
      }),
    };
  });

  // Month 2026-11-15T14:00Z; week: 2 whole weeks after the anchor.
  const monthKey = `ai:pool:${STORE}:m:${anchor.getTime()}`;
  const weekKey = `ai:pool:${STORE}:w:${new Date('2026-11-29T14:00:00.000Z').getTime()}`;

  it('counters are named by the payment-date periods (R16)', async () => {
    store[monthKey] = '1000';
    store[weekKey] = '500';
    const status = await build().getStatus(STORE, now);
    const by = Object.fromEntries(status!.windows.map((w) => [w.key, w]));
    expect(by.month.tokens_used).toBe(1000);
    expect(by.week.tokens_used).toBe(500);
    expect(by.month.resets_at).toBe('2026-12-15T14:00:00.000Z');
    expect(by.week.resets_at).toBe('2026-12-06T14:00:00.000Z');
  });

  it('5 h window: open from its first use, closed after five hours', async () => {
    const started = now.getTime() - 60 * 60 * 1000;
    hashes[`ai:pool:${STORE}:s`] = { tokens: '4000000', start: String(started) };
    let s = await build().getStatus(STORE, now);
    expect(s!.windows.find((w) => w.key === 'window')!.tokens_used).toBe(4_000_000);

    hashes[`ai:pool:${STORE}:s`].start = String(now.getTime() - 5 * 3600 * 1000);
    s = await build().getStatus(STORE, now);
    expect(s!.windows.find((w) => w.key === 'window')!.tokens_used).toBe(0);
  });

  it('80 %: allowed with the notice (R8)', async () => {
    store[weekKey] = '14000000';
    const d = await build().check(STORE, now);
    expect(d.allowed).toBe(true);
    expect(d.warning).toContain('80 %');
  });

  it('100 %: blocked with AI_POOL_001 naming the window and when it is back (R9)', async () => {
    store[monthKey] = '50000000';
    const service = build();
    const d = await service.check(STORE, now);
    expect(d.allowed).toBe(false);
    expect(d.blockedBy!.key).toBe('month');
    expect(d.message).toContain('del mes');

    jest.useFakeTimers().setSystemTime(now);
    try {
      const err = (await service
        .assertAvailable(STORE)
        .catch((e: unknown) => e)) as VendixHttpException;
      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.errorCode).toBe('AI_POOL_001');
      expect(err.getResponse()).toMatchObject({
        message: expect.stringContaining('se reactiva en'),
        details: { window: 'month', resets_at: '2026-12-15T14:00:00.000Z' },
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('plan without AI (API plan, cap 0) is always paused (R33)', async () => {
    resolver.resolveSubscription.mockResolvedValue({
      found: true,
      aiPool: deriveAiPoolLimits(null, 0),
      currentPeriodStart: anchor,
    });
    const d = await build().check(STORE, now);
    expect(d.allowed).toBe(false);
    expect(d.message).toBe('Tu plan no incluye uso de IA.');
  });

  it('fail-open when Redis fails', async () => {
    redis.get.mockRejectedValue(new Error('down'));
    await expect(build().check(STORE, now)).resolves.toMatchObject({
      allowed: true,
    });
  });

  it('consume adds the real tokens to the three windows, deduplicated', async () => {
    await build().consume(STORE, 1234.9, 'req-1:call-1:pool', now);
    const args = redis.eval.mock.calls[0];
    expect(args.slice(1, 7)).toEqual([
      4,
      monthKey,
      weekKey,
      `ai:pool:${STORE}:s`,
      `ai:pool:dedup:${STORE}:${anchor.getTime()}`,
      'req-1:call-1:pool',
    ]);
    expect(args[7]).toBe(1234);
  });

  it('consume without a dedup id is a bug; zero tokens do nothing', async () => {
    await expect(build().consume(STORE, 10, ' ', now)).rejects.toThrow();
    await build().consume(STORE, 0, 'x', now);
    expect(redis.eval).not.toHaveBeenCalled();
  });

  describe('top-up contract (T7, R23)', () => {
    class WithTopup extends AiPoolService {
      charged: number[] = [];
      protected async topupBalance(): Promise<{ tokens: number }> {
        return { tokens: 100_000_000 };
      }
      protected async consumeTopup(_s: number, tokens: number): Promise<void> {
        this.charged.push(tokens);
      }
    }

    it('plan full + top-up: allowed from the top-up, plan counters untouched', async () => {
      store[monthKey] = '50000000';
      const service = new WithTopup(resolver as never, redis as never);
      const d = await service.check(STORE, now);
      expect(d).toMatchObject({ allowed: true, source: 'topup' });

      await service.consume(STORE, 300, 'req-2:pool', now);
      expect(service.charged).toEqual([300]);
      expect(redis.eval).not.toHaveBeenCalled();
    });

    it('plan with room: the top-up is not touched', async () => {
      const service = new WithTopup(resolver as never, redis as never);
      expect(await service.check(STORE, now)).toMatchObject({ source: 'plan' });
      await service.consume(STORE, 300, 'req-3:pool', now);
      expect(service.charged).toEqual([]);
      expect(redis.eval).toHaveBeenCalledTimes(1);
    });

    it('today: balance 0, the pause stands', async () => {
      store[monthKey] = '50000000';
      expect((await build().check(STORE, now)).allowed).toBe(false);
    });
  });
});
