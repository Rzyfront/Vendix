import { AiPoolService } from './ai-pool.service';
import { AI_POOL_PACE_BUCKET_MS, deriveAiPoolLimits } from '../types/ai-pool';
import { runAsAiPoolTurn } from './ai-pool-turn.context';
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
    mget: jest.Mock;
    hmget: jest.Mock;
    eval: jest.Mock;
    set: jest.Mock;
  };
  let resolver: { resolveSubscription: jest.Mock };

  let events: { emit: jest.Mock };
  const build = () =>
    new AiPoolService(resolver as never, redis as never, events as never);

  beforeEach(() => {
    events = { emit: jest.fn() };
    store = {};
    hashes = {};
    redis = {
      get: jest.fn(async (k: string) => store[k] ?? null),
      mget: jest.fn(async (keys: string[]) => keys.map((k) => store[k] ?? null)),
      hmget: jest.fn(async (k: string, ...f: string[]) =>
        f.map((x) => hashes[k]?.[x] ?? null),
      ),
      eval: jest.fn().mockResolvedValue(1),
      set: jest.fn(async (k: string, _v: string, ..._rest: unknown[]) => {
        if (store[k] !== undefined) return null;
        store[k] = '1';
        return 'OK';
      }),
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

  /** Pace bucket of `minutes` ago (5-minute buckets, QUI-1473). */
  const paceKey = (minutes: number) =>
    `ai:pool:${STORE}:p:${Math.floor((now.getTime() - minutes * 60_000) / AI_POOL_PACE_BUCKET_MS)}`;
  const windowKey = `ai:pool:${STORE}:s`;
  const openWindow = (tokens: number) => {
    hashes[windowKey] = {
      tokens: String(tokens),
      start: String(now.getTime() - 60 * 60 * 1000),
    };
  };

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
    store[weekKey] = '18000000';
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
    expect(args.slice(1, 9)).toEqual([
      6,
      monthKey,
      weekKey,
      `ai:pool:${STORE}:s`,
      `ai:pool:dedup:${STORE}:${anchor.getTime()}`,
      paceKey(0),
      `ai:pool:${STORE}:d:${anchor.getTime()}`,
      'req-1:call-1:pool',
    ]);
    expect(args[9]).toBe(1234);
  });

  it('consume without a dedup id is a bug; zero tokens do nothing', async () => {
    await expect(build().consume(STORE, 10, ' ', now)).rejects.toThrow();
    await build().consume(STORE, 0, 'x', now);
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it('fail-open when the subscription resolver fails', async () => {
    resolver.resolveSubscription.mockRejectedValue(new Error('db down'));
    const service = build();
    await expect(service.check(STORE, now)).resolves.toMatchObject({
      allowed: true,
    });
    await expect(service.assertAvailable(STORE)).resolves.toBeUndefined();
  });

  describe('QUI-1473: new limits, message in progress and notice', () => {
    /** An agent turn: one check per step, like the loop and the engine do. */
    const turnOf = (service: AiPoolService, steps: Array<() => void>) =>
      runAsAiPoolTurn(
        (async function* () {
          for (const spend of steps) {
            await service.assertAvailable(STORE);
            spend();
            yield 'step';
          }
          return 'answered';
        })(),
      );
    const drain = async (turn: AsyncGenerator<string, string>) => {
      let step = await turn.next();
      while (!step.done) step = await turn.next();
      return step.value;
    };
    const blocked = { errorCode: 'AI_POOL_001' };

    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] }).setSystemTime(now);
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it('what was already spent stays: 5 M of the old full window is half of the new one', async () => {
      openWindow(5_000_000);
      const d = await build().check(STORE, now);
      expect(d.allowed).toBe(true);
      expect(d.status!.windows.find((w) => w.key === 'window')).toMatchObject({
        tokens_used: 5_000_000,
        tokens_cap: 10_000_000,
        percent: 50,
      });
    });

    it('the window fills during a message: it finishes and the next one waits', async () => {
      const service = build();
      openWindow(9_900_000);
      await expect(
        drain(turnOf(service, [() => openWindow(10_100_000), () => openWindow(10_400_000), () => {}])),
      ).resolves.toBe('answered');
      await expect(drain(turnOf(service, [() => {}]))).rejects.toMatchObject(blocked);
      await expect(service.assertAvailable(STORE)).rejects.toMatchObject(blocked);
    });

    it('the message in progress is cut at the maximum overrun, by the window or by the month', async () => {
      const service = build();
      openWindow(9_900_000);
      await expect(
        drain(turnOf(service, [() => openWindow(11_000_000), () => {}])),
      ).rejects.toMatchObject(blocked);

      openWindow(0);
      store[monthKey] = '49900000';
      await expect(
        drain(turnOf(service, [() => (store[monthKey] = '51000000'), () => {}])),
      ).rejects.toMatchObject(blocked);
    });

    it('work left behind by a finished message gets no overrun', async () => {
      const service = build();
      openWindow(9_900_000);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let late!: Promise<unknown>;
      await drain(
        turnOf(service, [
          () => {
            openWindow(10_100_000);
            late = gate.then(() => service.assertAvailable(STORE));
          },
        ]),
      );
      release();
      await expect(late).rejects.toMatchObject(blocked);
    });

    it('a turn that continues the same message may finish it, within the same maximum', async () => {
      const service = build();
      openWindow(10_100_000);
      await expect(service.assertAvailable(STORE, { finishing: true })).resolves.toBeUndefined();
      const resumed = runAsAiPoolTurn(turnOf(service, [() => {}]), STORE);
      await expect(drain(resumed)).resolves.toBe('answered');
      openWindow(11_000_000);
      await expect(
        service.assertAvailable(STORE, { finishing: true }),
      ).rejects.toMatchObject(blocked);
    });

    it('a steady rush warns about half an hour before the window fills', async () => {
      // 110 000 tokens per minute, as in a rush of long questions.
      openWindow(7_000_000);
      for (const minutes of [0, 5, 10, 15]) store[paceKey(minutes)] = '550000';
      const at = new Date(now.getTime() + 4.9 * 60_000);
      const d = await build().check(STORE, at);
      expect(d.warning).toMatch(
        /^Tu tienda lleva el 70 % del tope de IA de 5 horas de su plan\. A este ritmo se llena en unos 2\d min\. Se renueva en 3 h 56 min\.$/,
      );
    });

    it('notice after a message: nothing with room, then the warning, then when the AI is back', async () => {
      const service = build();
      expect(await service.noticeAfterMessage(STORE, now)).toBeNull();
      openWindow(8_000_000);
      const warning = await service.noticeAfterMessage(STORE, now);
      expect(warning!.message).toContain('Se renueva en 4 h');
      openWindow(8_500_000);
      expect((await service.noticeAfterMessage(STORE, now))!.key).toBe(warning!.key);
      openWindow(10_200_000);
      const paused = await service.noticeAfterMessage(STORE, now);
      expect(paused!.message).toContain('La IA se reactiva en 4 h');
      expect(paused!.key).not.toBe(warning!.key);
    });
  });

  describe('balance notice (ai_pool.threshold_reached)', () => {
    const flush = () => new Promise((resolve) => setImmediate(resolve));

    it('emits the 80 % notice once per store, threshold and month', async () => {
      store[monthKey] = '39000000';
      await build().consume(STORE, 1_500_000, 'req-1', now);
      await build().consume(STORE, 1_000_000, 'req-2', now);
      await flush();
      expect(events.emit).toHaveBeenCalledTimes(1);
      expect(events.emit).toHaveBeenCalledWith('ai_pool.threshold_reached', {
        store_id: STORE,
        threshold: 80,
        window: 'month',
        tokens_used: 40_500_000,
        tokens_cap: 50_000_000,
        resets_at: '2026-12-15T14:00:00.000Z',
      });
    });

    it('emits the 100 % notice when the month pool is spent, separately from the 80 % one', async () => {
      store[monthKey] = '41000000';
      await build().consume(STORE, 1_000_000, 'req-1', now);
      store[monthKey] = '49500000';
      await build().consume(STORE, 1_000_000, 'req-2', now);
      await flush();
      expect(events.emit.mock.calls.map((c) => c[1].threshold)).toEqual([80, 100]);
    });

    it('with the notice off it does not spend the mark, so turning it on later this month still announces', async () => {
      let on = false;
      const flowPolicy = { resolveFlow: jest.fn(async () => ({ enabled: on })) };
      const withFlow = () =>
        new AiPoolService(resolver as never, redis as never, events as never, undefined, flowPolicy as never);
      store[monthKey] = '39000000';
      await withFlow().consume(STORE, 1_500_000, 'req-1', now);
      await flush();
      expect(flowPolicy.resolveFlow).toHaveBeenCalledWith(STORE, 'ai_balance_low');
      expect(events.emit).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalledWith(
        expect.stringContaining('ai:pool:alert:'),
        '1',
        'EX',
        expect.any(Number),
        'NX',
      );

      on = true;
      await withFlow().consume(STORE, 1_500_000, 'req-2', now);
      await flush();
      expect(events.emit).toHaveBeenCalledWith('ai_pool.threshold_reached', expect.objectContaining({ threshold: 80 }));
    });

    it('with the notice off, the flow is read once a minute, not on every consume', async () => {
      let on = false;
      const flowPolicy = { resolveFlow: jest.fn(async () => ({ enabled: on })) };
      const service = new AiPoolService(resolver as never, redis as never, events as never, undefined, flowPolicy as never);
      store[monthKey] = '41000000';
      await service.consume(STORE, 1_000, 'req-1', now);
      await service.consume(STORE, 1_000, 'req-2', now);
      await service.consume(STORE, 1_000, 'req-3', new Date(now.getTime() + 59_000));
      await flush();
      expect(flowPolicy.resolveFlow).toHaveBeenCalledTimes(1);
      expect(events.emit).not.toHaveBeenCalled();

      // A minute later it is read again: the store turned it on meanwhile.
      on = true;
      await service.consume(STORE, 1_000, 'req-4', new Date(now.getTime() + 61_000));
      await flush();
      expect(flowPolicy.resolveFlow).toHaveBeenCalledTimes(2);
      expect(events.emit).toHaveBeenCalledWith('ai_pool.threshold_reached', expect.objectContaining({ threshold: 80 }));
    });

    it('a store already past 80 % when the notice starts on gets it once, whatever the process (QUI-1485)', async () => {
      const flowPolicy = { resolveFlow: jest.fn(async () => ({ enabled: true })) };
      const process = () =>
        new AiPoolService(resolver as never, redis as never, events as never, undefined, flowPolicy as never);
      store[monthKey] = '45000000';
      await process().consume(STORE, 1_000, 'req-1', now);
      await flush();
      await process().consume(STORE, 1_000, 'req-2', now);
      await flush();
      expect(events.emit).toHaveBeenCalledTimes(1);
      expect(events.emit).toHaveBeenCalledWith('ai_pool.threshold_reached', expect.objectContaining({ threshold: 80 }));
    });

    it('once the month notice went out, later consumes neither read the flow nor try the mark again', async () => {
      const flowPolicy = { resolveFlow: jest.fn(async () => ({ enabled: true })) };
      const service = new AiPoolService(resolver as never, redis as never, events as never, undefined, flowPolicy as never);
      store[monthKey] = '41000000';
      await service.consume(STORE, 1_000, 'req-1', now);
      await flush();
      await service.consume(STORE, 1_000, 'req-2', now);
      await flush();
      await service.consume(STORE, 1_000, 'req-3', now);
      await flush();
      expect(events.emit).toHaveBeenCalledTimes(1);
      expect(flowPolicy.resolveFlow).toHaveBeenCalledTimes(1);
      const marks = redis.set.mock.calls.filter((c: unknown[]) => String(c[0]).startsWith('ai:pool:alert:'));
      expect(marks).toHaveLength(1);
    });

    it('does not emit below 80 %, for a deduplicated consumption, or when the notice cannot be claimed', async () => {
      store[monthKey] = '1000';
      await build().consume(STORE, 1_000, 'req-1', now);
      store[monthKey] = '45000000';
      redis.eval.mockResolvedValueOnce(0);
      await build().consume(STORE, 1_000, 'req-2', now);
      redis.set.mockRejectedValueOnce(new Error('redis down'));
      await build().consume(STORE, 1_000, 'req-3', now);
      await flush();
      expect(events.emit).not.toHaveBeenCalled();
    });
  });

  describe('paid top-up (AiTopupService, R18, R23, R28)', () => {
    const DAY = 24 * 60 * 60 * 1000;
    type Topup = { purchased: number; used: number; expires: Date };
    let topups: Topup[];
    let dedup: Set<string>;
    /**
     * Same contract as AiTopupService (its own spec pins the SQL): only
     * unexpired rows count, consumption never goes negative.
     */
    let topupService: {
      getActiveBalance: jest.Mock;
      consume: jest.Mock;
    };
    const live = (at: Date) => topups.filter((t) => t.expires > at);

    const buildWithTopup = () =>
      new AiPoolService(
        resolver as never,
        redis as never,
        events as never,
        topupService as never,
      );

    beforeEach(() => {
      topups = [];
      dedup = new Set();
      topupService = {
        getActiveBalance: jest.fn(async (_s: number, at: Date) => ({
          tokens: live(at).reduce((n, t) => n + (t.purchased - t.used), 0),
          next_expires_at: null,
        })),
        consume: jest.fn(async (_s: number, tokens: number, at: Date) => {
          let left = tokens;
          for (const t of live(at)) {
            const take = Math.min(left, t.purchased - t.used);
            t.used += take;
            left -= take;
          }
          return { consumed: tokens - left, unconsumed: left };
        }),
      };
      redis.eval.mockImplementation(async (lua: string, n: number, ...rest: unknown[]) => {
        // TOPUP_DEDUP_LUA: 1 key, then id.
        if (n === 1) {
          const id = String(rest[1]);
          if (dedup.has(id)) return 0;
          dedup.add(id);
          return 1;
        }
        return 1;
      });
    });

    const planEvals = () => redis.eval.mock.calls.filter((c) => c[1] === 6);

    it('plan full + live top-up: allowed, charged ONLY to the top-up', async () => {
      store[monthKey] = '50000000';
      topups.push({ purchased: 100_000_000, used: 0, expires: new Date(now.getTime() + 20 * DAY) });
      const service = buildWithTopup();

      expect(await service.check(STORE, now)).toMatchObject({
        allowed: true,
        source: 'topup',
        topupTokens: 100_000_000, // r2 P2-1: the meter shows the balance
      });
      await service.consume(STORE, 300, 'req-2:pool', now);

      expect(topupService.consume).toHaveBeenCalledWith(STORE, 300, now);
      expect(topups[0].used).toBe(300);
      expect(planEvals()).toHaveLength(0);
    });

    it('the same request retried is charged to the top-up once', async () => {
      store[monthKey] = '50000000';
      topups.push({ purchased: 100_000_000, used: 0, expires: new Date(now.getTime() + 20 * DAY) });
      const service = buildWithTopup();
      await service.consume(STORE, 300, 'req-r:pool', now);
      await service.consume(STORE, 300, 'req-r:pool', now);
      expect(topups[0].used).toBe(300);
    });

    it('5 h window renewed: back to the plan, the top-up stays intact', async () => {
      hashes[`ai:pool:${STORE}:s`] = {
        tokens: '10000000',
        start: String(now.getTime() - 60 * 60 * 1000),
      };
      topups.push({ purchased: 100_000_000, used: 0, expires: new Date(now.getTime() + 20 * DAY) });
      const service = buildWithTopup();
      expect(await service.check(STORE, now)).toMatchObject({ source: 'topup' });

      const later = new Date(now.getTime() + 5 * 60 * 60 * 1000);
      expect(await service.check(STORE, later)).toMatchObject({ allowed: true, source: 'plan' });
      await service.consume(STORE, 300, 'req-3:pool', later);
      expect(topupService.consume).not.toHaveBeenCalled();
      expect(topups[0].used).toBe(0);
      expect(planEvals()).toHaveLength(1);
    });

    it('plan with room: the top-up is not touched', async () => {
      topups.push({ purchased: 100_000_000, used: 0, expires: new Date(now.getTime() + 20 * DAY) });
      const service = buildWithTopup();
      expect(await service.check(STORE, now)).toMatchObject({ source: 'plan' });
      await service.consume(STORE, 300, 'req-4:pool', now);
      expect(topupService.consume).not.toHaveBeenCalled();
      expect(planEvals()).toHaveLength(1);
    });

    it('expired top-up does not count: the pause stands', async () => {
      store[monthKey] = '50000000';
      topups.push({ purchased: 100_000_000, used: 0, expires: new Date(now.getTime() - 1) });
      const service = buildWithTopup();
      const d = await service.check(STORE, now);
      expect(d.allowed).toBe(false);
      // `assertAvailable` reads the clock: pin it inside the seeded period.
      jest.useFakeTimers().setSystemTime(now);
      try {
        await expect(service.assertAvailable(STORE)).rejects.toBeInstanceOf(VendixHttpException);
      } finally {
        jest.useRealTimers();
      }
      expect(topupService.getActiveBalance).toHaveBeenCalledWith(STORE, expect.any(Date));
    });

    it('top-up runs out: never negative, the rest goes to the plan and the next request is paused', async () => {
      store[monthKey] = '50000000';
      topups.push({ purchased: 1_000, used: 0, expires: new Date(now.getTime() + 20 * DAY) });
      const service = buildWithTopup();
      expect((await service.check(STORE, now)).allowed).toBe(true);

      await service.consume(STORE, 1_500, 'req-5:pool', now);
      expect(topups[0].used).toBe(1_000);
      expect(planEvals()).toHaveLength(1);
      expect(planEvals()[0][9]).toBe(500);

      const d = await service.check(STORE, now);
      expect(d).toMatchObject({ allowed: false, source: 'plan' });
      expect(d.blockedBy?.key).toBe('month');
    });

    it('plan without AI (API plan, cap 0) never spends a top-up', async () => {
      resolver.resolveSubscription.mockResolvedValue({
        found: true,
        aiPool: deriveAiPoolLimits('esencial', 0),
        currentPeriodStart: anchor,
      });
      topups.push({ purchased: 100_000_000, used: 0, expires: new Date(now.getTime() + 20 * DAY) });
      expect((await buildWithTopup().check(STORE, now)).allowed).toBe(false);
      expect(topupService.getActiveBalance).not.toHaveBeenCalled();
    });

    it('top-up balance read fails: fail-open', async () => {
      store[monthKey] = '50000000';
      topupService.getActiveBalance.mockRejectedValue(new Error('db down'));
      expect((await buildWithTopup().check(STORE, now)).allowed).toBe(true);
    });

    it('without the top-up service (not wired): the pause stands', async () => {
      store[monthKey] = '50000000';
      expect((await build().check(STORE, now)).allowed).toBe(false);
    });
  });

  describe('QUI-1477: one balance for images, voice and classifications', () => {
    const charge = () => redis.eval.mock.calls.filter((c) => c[1] === 6);
    const service = (rates?: object, topupTokens = 0) =>
      new AiPoolService(
        resolver as never,
        redis as never,
        events as never,
        {
          getActiveBalance: jest.fn().mockResolvedValue({ tokens: topupTokens }),
          consume: jest.fn(async (_s: number, tokens: number) => ({
            consumed: Math.min(tokens, topupTokens),
            unconsumed: Math.max(0, tokens - topupTokens),
          })),
        } as never,
        undefined,
        rates ? ({ get: jest.fn().mockResolvedValue(rates) } as never) : undefined,
      );

    it('charges each use with the equivalence in force', async () => {
      const pool = service();
      await expect(pool.consumeUse(STORE, 'image', 1, 'i', { userId: 4 }, now)).resolves.toBe(350_000);
      await pool.consumeUse(STORE, 'voice', 30, 'v', {}, now);
      await pool.consumeUse(STORE, 'classification', 1, 'c', {}, now);
      expect(charge().map((c) => [c[9], c[16], c[17], c[20]])).toEqual([
        [350_000, 'image', 1, '4'],
        [160_000, 'voice', 30_000, 'auto'],
        [1_600, 'other', '', 'auto'],
      ]);
    });

    it('a changed equivalence only moves what is spent afterwards', async () => {
      const rates = { image: 350_000, voice_minute: 1, dictation_minute: 1, classification: 1 };
      const pool = service(rates);
      await pool.consumeUse(STORE, 'image', 1, 'a', {}, now);
      rates.image = 500_000;
      await pool.consumeUse(STORE, 'image', 1, 'b', {}, now);
      expect(charge().map((c) => c[9])).toEqual([350_000, 500_000]);
    });

    it('an image that does not fit is stopped before it is created, a message is not', async () => {
      openWindow(9_800_000);
      const pool = service();
      await expect(pool.check(STORE, now)).resolves.toMatchObject({ allowed: true });
      const image = await pool.check(STORE, now, { images: 1 });
      expect(image).toMatchObject({ allowed: false, blockedBy: { key: 'window' } });
      expect(image.message).toContain('unos 2 mensajes');
      expect(image.message).toContain('4 h');
      // A message in progress gets no margin for an image either.
      await expect(
        pool.check(STORE, now, { images: 1, finishing: true }),
      ).resolves.toMatchObject({ allowed: false });
    });

    it('a top-up pays the image the plan cannot, if it reaches', async () => {
      store[monthKey] = '50000000';
      await expect(service(undefined, 400_000).check(STORE, now, { images: 1 })).resolves.toMatchObject({
        allowed: true,
        source: 'topup',
      });
      await expect(service(undefined, 100_000).check(STORE, now, { images: 1 })).resolves.toMatchObject({
        allowed: false,
      });
    });

    it('an image that does not fit in the plan is split; the voice is not', async () => {
      openWindow(9_900_000);
      await service(undefined, 1_000_000).consumeUse(STORE, 'image', 1, 'i', {}, now);
      expect(charge().map((c) => c[9])).toEqual([100_000]);

      openWindow(9_900_000);
      await service(undefined, 1_000_000).consumeUse(STORE, 'voice', 60, 'v', {}, now);
      expect(charge().map((c) => c[9])).toEqual([100_000, 320_000]);
    });

    it('QUI-1541: voice that has not sounded yet already counts as spent', async () => {
      openWindow(9_900_000);
      const pool = service();
      await expect(pool.check(STORE, now)).resolves.toMatchObject({ allowed: true });
      // 15 s = 80,000 tokens fit; 30 s = 160,000 do not.
      await expect(pool.check(STORE, now, { unheardSeconds: 15 })).resolves.toMatchObject({
        allowed: true,
      });
      await expect(pool.check(STORE, now, { unheardSeconds: 30 })).resolves.toMatchObject({
        allowed: false,
        blockedBy: { key: 'window' },
      });
      // Only the 60,000 the plan cannot pay come out of the top-up.
      await expect(
        service(undefined, 60_001).check(STORE, now, { unheardSeconds: 30 }),
      ).resolves.toMatchObject({ allowed: true, source: 'topup' });
      await expect(
        service(undefined, 60_000).check(STORE, now, { unheardSeconds: 30 }),
      ).resolves.toMatchObject({ allowed: false });
    });

    it('a plan without AI creates no image', async () => {
      resolver.resolveSubscription.mockResolvedValue({
        found: true,
        aiPool: deriveAiPoolLimits(null, 0),
        currentPeriodStart: anchor,
      });
      await expect(service(undefined, 9e8).check(STORE, now, { images: 1 })).resolves.toMatchObject({
        allowed: false,
        message: 'Tu plan no incluye uso de IA.',
      });
    });
  });
});
