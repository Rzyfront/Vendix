import { DelayedError } from 'bullmq';
import { PROVIDER_OUTAGE_KEY } from '../../common/queue/provider-hold';
import { EmbeddingQueueHoldService } from '../queue/embedding-queue-hold.service';
import { AIEmbeddingProcessor } from '../queue/processors/ai-embedding.processor';
import { withFailureCause } from '../providers/provider-failure';
import { AI_CONFIG_KEY_INCLUDE } from '../ai-config-security';
import { AiProviderHealthService } from './ai-provider-health.service';
import { AiProviderSignalsService } from './ai-provider-signals.service';

const MIN = 60_000;
const SECRETS: Record<string, string> = {
  OLD_KEY: 'old-secret',
  NEW_KEY: 'new-secret',
};
const START = Date.UTC(2026, 5, 1, 12);

class FakeRedis {
  readonly data = new Map<string, string>();
  readonly hashes = new Map<string, Map<string, string>>();
  get = async (k: string) => this.data.get(k) ?? null;
  set = async (k: string, v: string, ...options: unknown[]) => {
    if (options.includes('NX') && this.data.has(k)) return null;
    this.data.set(k, v);
    return 'OK';
  };
  del = async (...keys: string[]) => keys.forEach((k) => this.data.delete(k));
  hgetall = async (k: string) => Object.fromEntries(this.hashes.get(k) ?? []);
  hset = async (k: string, f: string, v: string) => {
    this.hashes.set(k, (this.hashes.get(k) ?? new Map()).set(f, v));
  };
  hdel = async (k: string, f: string) => void this.hashes.get(k)?.delete(f);
}

/**
 * QUI-1478, end to end with only the outside faked: the provider refuses for
 * an hour, nothing is lost or repeated, and there is one alert and one close.
 */
describe('AI provider outage', () => {
  let redis: FakeRedis;
  let paused: boolean;
  let key: string;
  /** What each key gets from the provider. */
  let provider: Record<string, 'ok' | 'rejected' | 'down'>;
  let balance: number | null;
  let expiresAt: string | null;
  let alerts: {
    settings: { enabled: boolean };
    recordNow: jest.Mock;
    resolveGroup: jest.Mock;
    isGroupOpen: jest.Mock;
  };
  let engine: { refreshConfigurationsIfChanged: jest.Mock };
  let hold: EmbeddingQueueHoldService;
  let signals: AiProviderSignalsService;
  let health: AiProviderHealthService;
  let queue: Record<
    'pause' | 'resume' | 'isPaused' | 'getJobCounts',
    jest.Mock
  >;
  let config: { provider: string; base_url: string };
  /** Configurations (one model each) with the key each one uses. */
  let configKeys: Record<number, () => string>;
  let searchConfigId: number;
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    redis = new FakeRedis();
    paused = false;
    key = 'OLD_KEY';
    provider = { OLD_KEY: 'ok', NEW_KEY: 'ok' };
    balance = null;
    expiresAt = null;
    config = {
      provider: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
    };
    configKeys = { 1: () => key };
    searchConfigId = 1;
    fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (url, init) => {
        if (String(url).endsWith('/credits'))
          return { status: 403, ok: false } as Response;
        const used = String(
          (init?.headers as Record<string, string>).Authorization,
        ).includes('old-secret')
          ? 'OLD_KEY'
          : 'NEW_KEY';
        if (provider[used] === 'down') throw new Error('no route');
        if (provider[used] === 'rejected')
          return {
            status: 401,
            ok: false,
            json: async () => ({ error: { message: 'API key expired' } }),
          } as Response;
        return {
          status: 200,
          ok: true,
          json: async () => ({
            data: {
              limit_remaining: balance,
              expires_at: expiresAt,
              usage_weekly: 0,
            },
          }),
        } as Response;
      });
    queue = {
      pause: jest.fn(async () => void (paused = true)),
      resume: jest.fn(async () => void (paused = false)),
      isPaused: jest.fn(async () => paused),
      getJobCounts: jest.fn(async () => ({ wait: 1, paused: 2, delayed: 3 })),
    };
    alerts = {
      settings: { enabled: true },
      recordNow: jest.fn(),
      resolveGroup: jest.fn(),
      isGroupOpen: jest.fn(async () => true),
    };
    engine = { refreshConfigurationsIfChanged: jest.fn(async () => false) };
    hold = new EmbeddingQueueHoldService(queue as any, redis as any);
    signals = new AiProviderSignalsService(redis as any);
    health = new AiProviderHealthService(
      {
        ai_engine_configs: {
          // Without the include, a model with a saved API key looks keyless.
          findMany: async ({ include }: { include?: unknown }) =>
            Object.entries(
              include === AI_CONFIG_KEY_INCLUDE ? configKeys : {},
            ).map(([id, keyOf]) => ({
              id: Number(id),
              ...config,
              label: `Modelo ${id}`,
              is_default: id === '1',
              api_key_ref: SECRETS[keyOf()],
            })),
          findFirst: async () => ({ id: 1 }),
        },
        ai_engine_applications: {
          findUnique: async () => ({ config_id: searchConfigId }),
        },
      } as any,
      { get: () => undefined } as any,
      redis as any,
      engine as any,
      signals,
      hold,
      alerts as any,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const opened = () => alerts.recordNow.mock.calls.map(([e]) => e.errorType);

  /** Three pending jobs, minute by minute, against the real processor. */
  async function runQueue(
    minutes: number,
    refused: () => boolean,
    onMinute: (minute: number) => void,
  ) {
    jest.useFakeTimers({ now: START, doNotFake: ['nextTick', 'setImmediate'] });
    const stored: number[] = [];
    const embeddingService = {
      storeEmbedding: jest.fn(async ({ entity_id }: { entity_id: number }) => {
        if (refused()) {
          const cause = { code: 'credentials_rejected', status: 401 };
          await signals.note(1, 'error', cause);
          throw withFailureCause(new Error('refused'), { status: 401 });
        }
        await signals.note(1, 'success');
        stored.push(entity_id);
      }),
    };
    const processor = new AIEmbeddingProcessor(
      embeddingService as any,
      {
        storeOf: async () => ({ store_id: 7, organization_id: 3 }),
        contentOf: async () => 'texto',
      } as any,
      { refusalOf: async () => null } as any,
      hold,
      {} as any,
    );
    const jobs = [101, 102, 103].map((id) => ({
      id: String(id),
      name: 'embed',
      data: { store_id: 7, entity_type: 'product', entity_id: id },
      opts: { attempts: 5 },
      attemptsMade: 0,
      timestamp: START,
      runAt: START,
      done: false,
      moveToDelayed: jest.fn(async function (this: any, at: number) {
        this.runAt = at;
      }),
    }));

    for (let minute = 0; minute <= minutes; minute++) {
      jest.setSystemTime(START + minute * MIN);
      onMinute(minute);
      for (const job of jobs) {
        if (paused || job.done || job.runAt > Date.now()) continue;
        try {
          await processor.process(job as any, 'token');
          job.done = true;
        } catch (error) {
          expect(error).toBeInstanceOf(DelayedError);
        }
      }
      await health.tick();
      redis.data.delete('ai:provider-health:lock'); // It expires in 50 s.
    }
    jest.useRealTimers();
    return { stored, jobs, calls: embeddingService.storeEmbedding };
  }

  it('an hour refused: everything pending completes after, once, with its tries intact', async () => {
    provider.OLD_KEY = 'rejected';
    const { stored, jobs, calls } = await runQueue(
      65,
      () => provider[key] === 'rejected',
      (minute) => {
        if (minute === 60) key = 'NEW_KEY';
      },
    );

    expect(stored.sort()).toEqual([101, 102, 103]);
    expect(jobs.every((job) => job.done && job.attemptsMade === 0)).toBe(true);
    // Refused once, then the queue waited: no call was spent on the others.
    expect(calls).toHaveBeenCalledTimes(1 + 3);
    expect(opened()).toEqual(['ai_provider_rejected']);
    expect(
      alerts.resolveGroup.mock.calls.filter(([group]) =>
        group.endsWith('|rejected'),
      ),
    ).toEqual([['ai_provider|openrouter.ai|rejected', 'recovered']]);
    expect(paused).toBe(false);
  });

  it('refused by the traffic while the free check says the key is good: one try every 5 minutes, one alert', async () => {
    let refused = true;
    const { stored, jobs, calls } = await runQueue(
      80,
      () => refused,
      (minute) => {
        if (minute === 60) refused = false;
      },
    );

    expect(stored.sort()).toEqual([101, 102, 103]);
    expect(jobs.every((job) => job.done && job.attemptsMade === 0)).toBe(true);
    // Minutes 0 to 5, until the refusal is believed; then one try each time the
    // queue is let through: 11, 17, 23, 29, 35, 41, 47, 53 and 59.
    expect(calls).toHaveBeenCalledTimes(6 + 9 + 3);
    expect(opened()).toEqual(['ai_provider_rejected']);
    expect(alerts.resolveGroup).toHaveBeenLastCalledWith(
      'ai_provider|openrouter.ai|rejected',
      'recovered',
    );
    expect(paused).toBe(false);
  });

  it('warns at 7 days and at 1 day, and the urgent one replaces the other', async () => {
    const day = 24 * 60 * MIN;
    expiresAt = new Date(START + 6 * day).toISOString();
    await health.check(START);
    await health.check(START + 10 * MIN);
    expect(opened()).toEqual(['ai_provider_expires_7d']);
    alerts.resolveGroup.mockClear();

    await health.check(START + 5.5 * day);
    expect(opened()).toEqual([
      'ai_provider_expires_7d',
      'ai_provider_expires_1d',
    ]);
    expect(alerts.resolveGroup.mock.calls).toEqual([
      ['ai_provider|openrouter.ai|expires_7d', 'superseded'],
    ]);
  });

  it('stops answering in the last week of the key: it says so, and the expiry comes back after', async () => {
    expiresAt = new Date(START + 6 * 24 * 60 * MIN).toISOString();
    await health.check(START);
    alerts.resolveGroup.mockClear();
    provider.OLD_KEY = 'down';
    for (const minute of [5, 10, 15]) await health.check(START + minute * MIN);
    expect(opened()).toEqual([
      'ai_provider_expires_7d',
      'ai_provider_unreachable',
    ]);
    provider.OLD_KEY = 'ok';
    await health.check(START + 20 * MIN);
    expect(opened().at(-1)).toBe('ai_provider_expires_7d');
    expect(alerts.resolveGroup.mock.calls).toEqual([
      ['ai_provider|openrouter.ai|expires_7d', 'superseded'],
      ['ai_provider|openrouter.ai|unreachable', 'recovered'],
    ]);
  });

  it('its alert closed by hand with the AI still down: the other failures speak alone', async () => {
    provider.OLD_KEY = 'rejected';
    await health.check(START);
    expect(redis.data.has(PROVIDER_OUTAGE_KEY)).toBe(true);
    alerts.isGroupOpen.mockResolvedValue(false);
    await health.check(START + MIN);
    expect(redis.data.has(PROVIDER_OUTAGE_KEY)).toBe(false);
    // Whoever closed it is not told again; the screen still shows it.
    expect(alerts.recordNow).toHaveBeenCalledTimes(1);
    expect((await health.snapshot()).connections[0].ok).toBe(false);
  });

  describe('an active configuration without a usable key', () => {
    const NO_KEY = 'NO_KEY'; // Not in SECRETS: it resolves to nothing.
    const CAUSE = 'falta la clave del proveedor o no se puede leer';

    it('the main key emptied is an outage, not a recovery; with a key again it closes', async () => {
      provider.OLD_KEY = 'rejected';
      await health.check(START);
      alerts.resolveGroup.mockClear();
      key = NO_KEY;
      await health.check(START + MIN);
      expect(alerts.resolveGroup).not.toHaveBeenCalled();
      expect(paused).toBe(true);
      expect((await health.snapshot()).connections).toMatchObject([
        { ok: false, problems: [`La IA de Vendix está caída: ${CAUSE}`] },
      ]);
      key = 'NEW_KEY';
      await health.check(START + 2 * MIN);
      expect(alerts.resolveGroup.mock.calls).toEqual([
        ['ai_provider|openrouter.ai|rejected', 'recovered'],
      ]);
      expect(paused).toBe(false);
    });

    it('one that worked and lost its key opens its alert, though the main one works', async () => {
      configKeys = { 1: () => 'NEW_KEY', 2: () => key };
      await health.check(START);
      expect(opened()).toEqual([]);
      key = NO_KEY;
      await health.check(START + MIN);
      await health.check(START + 2 * MIN);
      expect(alerts.recordNow).toHaveBeenCalledTimes(1);
      expect(alerts.recordNow.mock.calls[0][0].title).toBe(
        `La conexión de IA con OpenRouter («Modelo 2») está caída: ${CAUSE}`,
      );
      expect(paused).toBe(false);
    });

    it('one that never had a key was never set up: no alert', async () => {
      configKeys = { 1: () => 'NEW_KEY', 2: () => NO_KEY };
      await health.check(START);
      expect(opened()).toEqual([]);
      expect((await health.snapshot()).connections).toHaveLength(1);
    });
  });

  it('tells the screen when the provider does not say the balance', async () => {
    await health.check(START);
    expect((await health.snapshot()).connections[0].balance_unknown).toBe(true);
    balance = 10;
    await health.check(START + 5 * MIN);
    expect((await health.snapshot()).connections[0].balance_unknown).toBe(
      false,
    );
    provider.OLD_KEY = 'down';
    await health.check(START + 10 * MIN);
    expect((await health.snapshot()).connections[0].balance_unknown).toBe(
      false,
    );
  });

  it('no balance holds the queue and it resumes when there is again', async () => {
    balance = 0;
    await health.check(START);
    expect(opened()).toEqual(['ai_provider_no_balance']);
    expect(paused).toBe(true);
    balance = 10;
    await health.check(START + 5 * MIN);
    expect(paused).toBe(false);
    expect(alerts.resolveGroup).toHaveBeenLastCalledWith(
      'ai_provider|openrouter.ai|no_balance',
      'recovered',
    );
  });

  describe('a function that nobody uses again after the top-up', () => {
    const noFunds = { code: 'credits_exhausted', status: 402 };
    const closed = ['ai_provider|openrouter.ai|no_balance', 'recovered'];
    beforeEach(() => {
      configKeys = { 1: () => key, 2: () => key };
    });

    it('another one working with the same key closes the alert', async () => {
      await signals.note(2, 'error', noFunds, START);
      await health.check(START);
      expect(opened()).toEqual(['ai_provider_no_balance']);

      await signals.note(1, 'success', undefined, START + 5 * MIN);
      await health.check(START + 11 * MIN);
      expect(alerts.resolveGroup).toHaveBeenLastCalledWith(...closed);
      expect(redis.data.has(PROVIDER_OUTAGE_KEY)).toBe(false);
      expect((await health.snapshot()).connections[0].ok).toBe(true);

      // The old refusal is gone: a new one starts from zero.
      await signals.note(2, 'error', noFunds, START + 60 * MIN);
      const { refusal } = await signals.read(2);
      expect(refusal?.first_at).toBe(START + 60 * MIN);
    });

    it('one working with ANOTHER key does not close it', async () => {
      configKeys[1] = () => 'NEW_KEY';
      await signals.note(2, 'error', noFunds, START);
      await health.check(START);
      await signals.note(1, 'success', undefined, START + 5 * MIN);
      await health.check(START + 11 * MIN);
      expect(alerts.resolveGroup).not.toHaveBeenCalledWith(
        'ai_provider|openrouter.ai#2|no_balance',
        'recovered',
      );
      expect((await health.snapshot()).connections).toMatchObject([
        { label: 'OpenRouter («Modelo 1»)', ok: true },
        { label: 'OpenRouter («Modelo 2»)', ok: false },
      ]);
    });

    it.each([0, 0.02])(
      'the reported balance going up from %s closes it, even through a check without answer',
      async (before) => {
        balance = before;
        await signals.note(2, 'error', noFunds, START - 6 * MIN);
        await signals.note(2, 'error', noFunds, START);
        await health.check(START);
        expect(opened()).toEqual(['ai_provider_no_balance']);

        provider.OLD_KEY = 'down';
        await health.check(START + 5 * MIN);
        expect(alerts.resolveGroup).not.toHaveBeenCalledWith(...closed);

        provider.OLD_KEY = 'ok';
        balance = 50;
        await health.check(START + 10 * MIN);
        expect(alerts.resolveGroup).toHaveBeenLastCalledWith(...closed);
        expect((await health.snapshot()).connections[0].ok).toBe(true);
      },
    );

    it('with the balance still, refusals that last keep it open', async () => {
      balance = 5;
      await health.check(START - 10 * MIN);
      alerts.resolveGroup.mockClear(); // The first check tidies old alerts.
      await signals.note(2, 'error', noFunds, START - 6 * MIN);
      await signals.note(2, 'error', noFunds, START);
      await health.check(START);
      await health.check(START + 5 * MIN);
      expect(opened()).toEqual(['ai_provider_no_balance']);
      expect(alerts.resolveGroup).not.toHaveBeenCalledWith(...closed);
    });
  });

  describe('several keys of the same provider', () => {
    const titles = () => alerts.recordNow.mock.calls.map(([e]) => e.title);
    beforeEach(() => {
      configKeys = { 1: () => 'NEW_KEY', 2: () => key };
      provider.OLD_KEY = 'rejected';
    });

    it('an old key in another configuration neither stops the search nor says the AI is down', async () => {
      await health.check(START);
      expect(paused).toBe(false);
      expect(redis.data.has(PROVIDER_OUTAGE_KEY)).toBe(false);
      expect(titles()).toEqual([
        'La conexión de IA con OpenRouter («Modelo 2») está caída: la clave del proveedor venció',
      ]);
      const [[alert]] = alerts.recordNow.mock.calls;
      expect(alert.groupKey).toBe('ai_provider|openrouter.ai#2|rejected');
      expect(alert.message).toContain('en la configuración «Modelo 2»');
      expect(alert.message).not.toContain('búsqueda inteligente');
      expect((await health.snapshot()).connections).toMatchObject([
        { label: 'OpenRouter («Modelo 1»)', ok: true },
        { label: 'OpenRouter («Modelo 2»)', ok: false },
      ]);

      // Fixed with the good key: its alert closes and nothing else opens.
      key = 'NEW_KEY';
      await health.check(START + MIN);
      expect(alerts.resolveGroup).toHaveBeenLastCalledWith(
        'ai_provider|openrouter.ai#2|rejected',
        'recovered',
      );
      expect(alerts.recordNow).toHaveBeenCalledTimes(1);
      expect((await health.snapshot()).connections).toMatchObject([
        { label: 'OpenRouter', ok: true },
      ]);
    });

    it('the search waits for its own key, though the main one works', async () => {
      searchConfigId = 2;
      await health.check(START);
      expect(paused).toBe(true);
      expect(redis.data.has(PROVIDER_OUTAGE_KEY)).toBe(false);
      expect(alerts.recordNow.mock.calls[0][0].message).toContain(
        'Afecta a la búsqueda inteligente',
      );
    });

    it('the main key down does not stop a search that uses another one', async () => {
      configKeys = { 1: () => key, 2: () => 'NEW_KEY' };
      searchConfigId = 2;
      await health.check(START);
      expect(paused).toBe(false);
      expect(titles()).toEqual([
        'La IA de Vendix está caída: la clave del proveedor venció',
      ]);
      expect(redis.data.has(PROVIDER_OUTAGE_KEY)).toBe(true);
    });

    it('what was refused with the old key does not count against the good one', async () => {
      const refused = { code: 'credentials_rejected', status: 401 };
      await signals.note(2, 'error', refused, START - 10 * MIN);
      await signals.note(2, 'error', refused, START);
      await health.check(START);
      key = 'NEW_KEY';
      await health.check(START + MIN);
      expect(alerts.recordNow).toHaveBeenCalledTimes(1);
      expect((await signals.read(2)).refusal).toBeNull();
      expect(paused).toBe(false);
    });
  });

  it.each([
    ['2099-01-01T00:00:00Z', 'el proveedor rechaza la clave'],
    ['2026-05-01T00:00:00Z', 'la clave del proveedor venció'],
  ])('the real use is refused with a key valid until %s: %s', async (until, cause) => {
    expiresAt = until;
    const refused = { code: 'credentials_rejected', status: 401 };
    await signals.note(1, 'error', refused, START - 6 * MIN);
    await signals.note(1, 'error', refused, START);
    await health.check(START);
    expect(alerts.recordNow.mock.calls.map(([e]) => e.title)).toEqual([
      `La IA de Vendix está caída: ${cause}`,
    ]);
  });

  it('without a free check, lets work through every 5 minutes to find out', async () => {
    config = { provider: 'other', base_url: 'https://ai.example.test/v1' };
    await signals.note(
      1,
      'error',
      { code: 'credentials_rejected', status: 401 },
      START,
    );
    await hold.hold('credentials_rejected', START);
    await health.check(START + MIN);
    expect(paused).toBe(true);
    await health.check(START + 5 * MIN);
    expect(paused).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(opened()).toEqual(['ai_provider_rejected']);
  });

  it('a queue paused by hand is never resumed', async () => {
    paused = true;
    await hold.hold('credentials_rejected', START);
    await hold.release();
    expect(paused).toBe(true);
    expect(queue.resume).not.toHaveBeenCalled();
  });

  it('an alert that could not be sent is tried again', async () => {
    provider.OLD_KEY = 'rejected';
    alerts.recordNow.mockRejectedValueOnce(new Error('db'));
    await health.check(START);
    await health.check(START + MIN);
    await health.check(START + 2 * MIN);
    expect(alerts.recordNow).toHaveBeenCalledTimes(2);
  });

  it('one alert says the whole AI is down, whom it affects and what to do', async () => {
    provider.OLD_KEY = 'rejected';
    await health.check(START);
    const [[alert]] = alerts.recordNow.mock.calls;
    expect(alert.title).toBe(
      'La IA de Vendix está caída: la clave del proveedor venció',
    );
    expect(alert.message).toContain('Afecta a todas las tiendas');
    expect(alert.message).toContain('Crea una clave nueva');
    // While it lasts, the other AI failures join this alert.
    expect(redis.data.get(PROVIDER_OUTAGE_KEY)).toBe(alert.groupKey);
    provider.OLD_KEY = 'ok';
    await health.check(START + 5 * MIN);
    expect(redis.data.has(PROVIDER_OUTAGE_KEY)).toBe(false);
  });

  it('neither the alerts nor the screen carry the key', async () => {
    provider.OLD_KEY = 'rejected';
    await health.check(START);
    const shown = JSON.stringify([
      alerts.recordNow.mock.calls,
      await health.snapshot(),
    ]);
    expect(shown).not.toMatch(/old-secret|OLD_KEY/);
    expect(await health.snapshot()).toMatchObject({
      connections: [{ label: 'OpenRouter', ok: false }],
      queue: { on_hold: true, waiting: 6 },
    });
  });
});
