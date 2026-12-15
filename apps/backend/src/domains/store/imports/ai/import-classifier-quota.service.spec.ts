// The real module pulls the email stack; the quota service only needs `capture`.
jest.mock('../../../../common/platform-alerts/platform-alert.service', () => ({
  PlatformAlertService: class PlatformAlertService {},
}));
// Only the class token is used: the pool is a fake below.
jest.mock('../../subscriptions/services/ai-pool.service', () => ({
  AiPoolService: class AiPoolService {},
}));

import Redis from 'ioredis';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { PlatformAlertService } from '../../../../common/platform-alerts/platform-alert.service';
import { AiPoolService } from '../../subscriptions/services/ai-pool.service';
import {
  ImportClassifierCallKey,
  ImportClassifierQuotaService,
  importClassifierGlobalKey,
  importClassifierPoolDedupId,
  importClassifierTokens,
} from './import-classifier-quota.service';

/** Redis with the semantics of the monthly counter script (SET NX + INCR). */
class FakeRedis {
  readonly values = new Map<string, number>();
  readonly markers = new Set<string>();
  failing = false;

  async eval(
    _script: string,
    _n: number,
    globalKey: string,
    seenKey: string,
  ): Promise<number> {
    if (this.failing) throw new Error('redis down');
    if (this.markers.has(seenKey)) return -1;
    this.markers.add(seenKey);
    const next = (this.values.get(globalKey) ?? 0) + 1;
    this.values.set(globalKey, next);
    return next;
  }
}

/**
 * The store pool as `AiPoolService` behaves for these calls: `consume` adds
 * tokens once per dedup id; `check` pauses when the month is full.
 */
class FakePool {
  used = 0;
  cap = 1_000_000;
  readonly ids = new Set<string>();
  readonly consumed: Array<{ store: number; tokens: number; id: string }> = [];

  check = jest.fn(async () =>
    this.used >= this.cap
      ? {
          allowed: false,
          source: 'plan' as const,
          status: null,
          blockedBy: { key: 'month', resets_at: '2027-01-01T00:00:00.000Z' },
          message: 'pausado',
          warning: null,
        }
      : {
          allowed: true,
          source: 'plan' as const,
          status: null,
          blockedBy: null,
          message: null,
          warning: null,
        },
  );

  consume = jest.fn(async (store: number, tokens: number, id: string) => {
    if (this.ids.has(id)) return;
    this.ids.add(id);
    this.used += tokens;
    this.consumed.push({ store, tokens, id });
  });
}

const NOW = new Date('2026-12-12T23:30:00.000Z');
const STORE = 12;
const KEY: ImportClassifierCallKey = {
  runPublicId: 'imp_abc123',
  revision: 3,
  attempt: 1,
  call: 0,
};
const USAGE = { requests: 1, total_tokens: 840, partial: false };

function build(metadata: unknown = {}) {
  const redis = new FakeRedis();
  const pool = new FakePool();
  const prisma = {
    ai_engine_applications: {
      findUnique: jest.fn(async () => ({ metadata })),
    },
  };
  const alerts = { capture: jest.fn() };
  const service = new ImportClassifierQuotaService(
    redis as unknown as Redis,
    prisma as unknown as GlobalPrismaService,
    pool as unknown as AiPoolService,
    alerts as unknown as PlatformAlertService,
  );
  return { service, redis, pool, prisma, alerts };
}

describe('ImportClassifierQuotaService (D1/D3, u1-02)', () => {
  it('la clave del pool es import-run-<id>:k:<revisión>:<intento>:<n>:pool', () => {
    expect(importClassifierPoolDedupId(KEY)).toBe('import-run-imp_abc123:k:3:1:0:pool');
    expect(() => importClassifierPoolDedupId({ ...KEY, runPublicId: '' })).toThrow();
    expect(() => importClassifierPoolDedupId({ ...KEY, runPublicId: 'a:b' })).toThrow();
    expect(() => importClassifierPoolDedupId({ ...KEY, attempt: -1 })).toThrow();
    expect(() => importClassifierPoolDedupId({ ...KEY, call: 1.5 })).toThrow();
  });

  it('cobra: descuenta del pool de la tienda los tokens reales de la llamada', async () => {
    const { service, pool } = build();

    const charge = await service.charge(STORE, KEY, { usage: USAGE, promptChars: 4000 }, NOW);

    expect(charge).toEqual({ tokens: 840, estimated: false });
    expect(pool.consume).toHaveBeenCalledWith(
      STORE,
      840,
      'import-run-imp_abc123:k:3:1:0:pool',
      NOW,
    );
    expect(pool.used).toBe(840);
  });

  it('estima: sin usage cobra ⌈caracteres/4⌉ + 50 por petición y lo marca estimated', async () => {
    const { service, pool } = build();

    const charge = await service.charge(
      STORE,
      KEY,
      { usage: null, promptChars: 4001, completionChars: 199 },
      NOW,
    );

    expect(charge).toEqual({ tokens: 1050 + 50, estimated: true });
    expect(pool.used).toBe(1100);
  });

  it('estima también con usage parcial (nunca por debajo de lo reportado) o con total 0', () => {
    expect(
      importClassifierTokens({
        usage: { requests: 2, total_tokens: 300, partial: true },
        promptChars: 400,
      }),
    ).toEqual({ tokens: 300, estimated: true });
    expect(
      importClassifierTokens({
        usage: { requests: 2, total_tokens: 100, partial: true },
        promptChars: 400,
      }),
    ).toEqual({ tokens: 300, estimated: true });
    expect(
      importClassifierTokens({
        usage: { requests: 1, total_tokens: 0, partial: false },
        promptChars: 0,
      }),
    ).toEqual({ tokens: 50, estimated: true });
  });

  it('un reintento se cobra (otro intento, otra entrada) pero repetir la misma llamada no duplica', async () => {
    const { service, pool } = build();

    await service.charge(STORE, KEY, { usage: USAGE, promptChars: 1 }, NOW);
    // The job crashed after the call and its result was saved: replaying the
    // same call key never charges twice.
    await service.charge(STORE, KEY, { usage: USAGE, promptChars: 1 }, NOW);
    expect(pool.used).toBe(840);

    // A retry of the job is a new attempt: a real provider call, charged.
    await service.charge(STORE, { ...KEY, attempt: 2 }, { usage: USAGE, promptChars: 1 }, NOW);
    expect(pool.used).toBe(1680);
    expect(pool.consumed.map((c) => c.id)).toEqual([
      'import-run-imp_abc123:k:3:1:0:pool',
      'import-run-imp_abc123:k:3:2:0:pool',
    ]);
  });

  it('pausa → U: con el pool agotado check responde allowed false sin lanzar', async () => {
    const { service, pool } = build();
    pool.used = pool.cap;

    const check = await service.check(STORE, NOW);

    expect(check).toEqual({
      allowed: false,
      reason: 'pool_paused',
      source: 'plan',
      window: 'month',
      resets_at: '2027-01-01T00:00:00.000Z',
    });
    expect(pool.check).toHaveBeenCalledWith(STORE, NOW);
  });

  it('con saldo, check permite y no consume nada', async () => {
    const { service, pool } = build();

    const check = await service.check(STORE, NOW);

    expect(check.allowed).toBe(true);
    expect(check.reason).toBeNull();
    expect(pool.consume).not.toHaveBeenCalled();
  });

  it('pool ilegible: check deja pasar (fail-open, como el pool y el motor)', async () => {
    const { service, pool } = build();
    pool.check.mockRejectedValueOnce(new Error('boom'));

    expect((await service.check(STORE, NOW)).allowed).toBe(true);
  });

  it('250 y 300 llamadas K en un día con cuota disponible: ninguna cortada por tope diario y cada una suma al pool', async () => {
    const { service, pool } = build({ daily_calls_per_store: 200 });

    for (let n = 0; n < 300; n++) {
      expect((await service.check(STORE, NOW)).allowed).toBe(true);
      await service.charge(STORE, { ...KEY, call: n }, { usage: USAGE, promptChars: 1 }, NOW);
      if (n === 249) expect(pool.consumed).toHaveLength(250);
    }

    expect(pool.consumed).toHaveLength(300);
    expect(pool.used).toBe(300 * 840);
  });

  it('el techo global mensual solo alerta: al alcanzarlo check sigue permitiendo y se sigue cobrando', async () => {
    const { service, redis, pool, alerts } = build({
      monthly_calls_global: 3,
      global_alert_ratio: 0.5,
    });

    for (let n = 0; n < 5; n++) {
      await service.charge(STORE, { ...KEY, call: n }, { usage: USAGE, promptChars: 1 }, NOW);
    }

    expect(redis.values.get(importClassifierGlobalKey(NOW))).toBe(5);
    expect((await service.check(STORE, NOW)).allowed).toBe(true);
    expect(pool.consumed).toHaveLength(5);
    const types = alerts.capture.mock.calls.map((c) => c[0].errorType);
    expect(types).toEqual([
      'IMPORT_CLASSIFIER_GLOBAL_CEILING_NEAR',
      'IMPORT_CLASSIFIER_GLOBAL_CEILING_REACHED',
    ]);
  });

  it('una llamada repetida no cuenta dos veces en el techo global', async () => {
    const { service, redis } = build();

    await service.charge(STORE, KEY, { usage: USAGE, promptChars: 1 }, NOW);
    await service.charge(STORE, KEY, { usage: USAGE, promptChars: 1 }, NOW);

    expect(redis.values.get(importClassifierGlobalKey(NOW))).toBe(1);
  });

  it('sin Redis el cobro al pool ocurre igual y no lanza', async () => {
    const { service, redis, pool } = build();
    redis.failing = true;

    await expect(
      service.charge(STORE, KEY, { usage: USAGE, promptChars: 1 }, NOW),
    ).resolves.toEqual({ tokens: 840, estimated: false });
    expect(pool.used).toBe(840);
  });

  it('tienda inválida: check niega sin consultar el pool y charge no cobra', async () => {
    const { service, pool } = build();

    expect((await service.check(0, NOW)).reason).toBe('invalid_store');
    await service.charge(0, KEY, { usage: USAGE, promptChars: 1 }, NOW);

    expect(pool.check).not.toHaveBeenCalled();
    expect(pool.consume).not.toHaveBeenCalled();
  });
});
