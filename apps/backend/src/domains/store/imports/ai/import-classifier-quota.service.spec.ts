// The real module pulls the email stack; the quota service only needs `capture`.
jest.mock('../../../../common/platform-alerts/platform-alert.service', () => ({
  PlatformAlertService: class PlatformAlertService {},
}));

import Redis from 'ioredis';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { PlatformAlertService } from '../../../../common/platform-alerts/platform-alert.service';
import {
  ImportClassifierQuotaService,
  importClassifierGlobalKey,
  importClassifierStoreKey,
} from './import-classifier-quota.service';

/** Minimal Redis with `mget` and the consume script's semantics. */
class FakeRedis {
  readonly values = new Map<string, number>();
  readonly sets = new Map<string, Set<string>>();
  readonly ttls = new Map<string, number>();
  failing = false;

  async mget(...keys: string[]): Promise<Array<string | null>> {
    if (this.failing) throw new Error('redis down');
    return keys.map((k) =>
      this.values.has(k) ? String(this.values.get(k)) : null,
    );
  }

  async eval(
    _script: string,
    _n: number,
    storeKey: string,
    globalKey: string,
    dedupKey: string,
    requestId: string,
    units: string,
    dayTtl: string,
    monthTtl: string,
  ): Promise<number[]> {
    if (this.failing) throw new Error('redis down');
    const seen = this.sets.get(dedupKey) ?? new Set<string>();
    if (seen.has(requestId)) return [-1, -1];
    seen.add(requestId);
    this.sets.set(dedupKey, seen);
    const add = (key: string, ttl: string) => {
      const next = (this.values.get(key) ?? 0) + Number(units);
      this.values.set(key, next);
      this.ttls.set(key, Number(ttl));
      return next;
    };
    this.ttls.set(dedupKey, Number(dayTtl));
    return [add(storeKey, dayTtl), add(globalKey, monthTtl)];
  }
}

const NOW = new Date('2026-12-07T23:30:00.000Z');

function build(metadata: unknown = {}) {
  const redis = new FakeRedis();
  const prisma = {
    ai_engine_applications: {
      findUnique: jest.fn(async () => ({ metadata })),
    },
  };
  const alerts = { capture: jest.fn() };
  const service = new ImportClassifierQuotaService(
    redis as unknown as Redis,
    prisma as unknown as GlobalPrismaService,
    alerts as unknown as PlatformAlertService,
  );
  return { service, redis, prisma, alerts };
}

describe('ImportClassifierQuotaService', () => {
  it('usa las claves Redis del plan por día y mes UTC', () => {
    expect(importClassifierStoreKey(12, NOW)).toBe(
      'import:classifier:12:2026-12-07',
    );
    expect(importClassifierGlobalKey(NOW)).toBe(
      'import:classifier:global:2026-12',
    );
    // 23:30 UTC on the last day of the month still counts in that month.
    expect(importClassifierGlobalKey(new Date('2026-12-31T23:59:59Z'))).toBe(
      'import:classifier:global:2026-12',
    );
  });

  it('sin topes alcanzados permite la llamada y la consulta no incrementa', async () => {
    const { service, redis } = build();
    const result = await service.check(12, NOW);
    expect(result).toEqual({
      allowed: true,
      reason: null,
      store: { used: 0, cap: 200 },
      global: { used: 0, cap: 100_000 },
    });
    expect(redis.values.size).toBe(0);
  });

  it('cuenta solo llamadas exitosas, una vez por requestId, en la tienda y en la plataforma', async () => {
    const { service, redis } = build();
    await service.recordSuccess(12, 'req-1', { now: NOW });
    await service.recordSuccess(12, 'req-1', { now: NOW }); // retry of the same call
    await service.recordSuccess(12, 'req-2', { now: NOW, units: 2.7 });
    await service.recordSuccess(13, 'req-1', { now: NOW });

    expect(redis.values.get('import:classifier:12:2026-12-07')).toBe(3);
    expect(redis.values.get('import:classifier:13:2026-12-07')).toBe(1);
    expect(redis.values.get('import:classifier:global:2026-12')).toBe(4);
    expect(redis.ttls.get('import:classifier:12:2026-12-07')).toBe(48 * 3600);
    expect(redis.ttls.get('import:classifier:global:2026-12')).toBe(
      40 * 24 * 3600,
    );
  });

  it('al tope diario de la tienda degrada sin error y otra tienda sigue', async () => {
    const { service } = build({ daily_calls_per_store: 2 });
    await service.recordSuccess(12, 'a', { now: NOW });
    await service.recordSuccess(12, 'b', { now: NOW });

    await expect(service.check(12, NOW)).resolves.toMatchObject({
      allowed: false,
      reason: 'store_daily_cap',
      store: { used: 2, cap: 2 },
    });
    await expect(service.check(13, NOW)).resolves.toMatchObject({
      allowed: true,
    });
    // Next UTC day starts again.
    await expect(
      service.check(12, new Date('2026-12-08T00:00:01Z')),
    ).resolves.toMatchObject({ allowed: true, store: { used: 0 } });
  });

  it('al techo global mensual degrada a todas las tiendas', async () => {
    const { service } = build({
      monthly_calls_global: 3,
      daily_calls_per_store: 100,
    });
    await service.recordSuccess(1, 'a', { now: NOW });
    await service.recordSuccess(2, 'b', { now: NOW });
    await service.recordSuccess(3, 'c', { now: NOW });

    await expect(service.check(4, NOW)).resolves.toMatchObject({
      allowed: false,
      reason: 'global_monthly_cap',
      global: { used: 3, cap: 3 },
    });
  });

  it('alerta una sola vez al acercarse al techo y otra al alcanzarlo', async () => {
    const { service, alerts } = build({
      monthly_calls_global: 10,
      global_alert_ratio: 0.8,
      daily_calls_per_store: null,
    });
    for (let i = 1; i <= 7; i++)
      await service.recordSuccess(1, `r${i}`, { now: NOW });
    expect(alerts.capture).not.toHaveBeenCalled();

    await service.recordSuccess(1, 'r8', { now: NOW });
    await service.recordSuccess(1, 'r9', { now: NOW });
    expect(alerts.capture).toHaveBeenCalledTimes(1);
    expect(alerts.capture).toHaveBeenLastCalledWith(
      expect.objectContaining({
        source: 'ai_cost',
        severity: 'warning',
        errorType: 'IMPORT_CLASSIFIER_GLOBAL_CEILING_NEAR',
        details: { month: '2026-12', used: 8, cap: 10 },
      }),
    );

    await service.recordSuccess(1, 'r10', { now: NOW });
    await service.recordSuccess(1, 'r11', { now: NOW });
    expect(alerts.capture).toHaveBeenCalledTimes(2);
    expect(alerts.capture).toHaveBeenLastCalledWith(
      expect.objectContaining({
        severity: 'critical',
        errorType: 'IMPORT_CLASSIFIER_GLOBAL_CEILING_REACHED',
      }),
    );
  });

  it('metadata nula o 0 quita el tope; valores inválidos usan el valor por defecto', async () => {
    const unlimited = build({
      daily_calls_per_store: 0,
      monthly_calls_global: null,
    });
    await expect(unlimited.service.check(1, NOW)).resolves.toMatchObject({
      allowed: true,
      store: { cap: null },
      global: { cap: null },
    });
    const invalid = build({
      daily_calls_per_store: 'mucho',
      global_alert_ratio: 3,
    });
    expect(await invalid.service.limits()).toEqual({
      dailyPerStore: 200,
      monthlyGlobal: 100_000,
      alertRatio: 0.8,
    });
  });

  it('sin Redis la consulta degrada (cerrada) y el registro no lanza', async () => {
    const { service, redis } = build();
    redis.failing = true;
    await expect(service.check(12, NOW)).resolves.toMatchObject({
      allowed: false,
      reason: 'quota_unavailable',
    });
    await expect(
      service.recordSuccess(12, 'x', { now: NOW }),
    ).resolves.toBeUndefined();
  });

  it('sin fila o con la fila ilegible usa los valores por defecto', async () => {
    const { service, prisma } = build();
    prisma.ai_engine_applications.findUnique.mockRejectedValueOnce(
      new Error('db'),
    );
    expect(await service.limits()).toEqual({
      dailyPerStore: 200,
      monthlyGlobal: 100_000,
      alertRatio: 0.8,
    });
  });

  it('rechaza tienda inválida sin tocar Redis y exige requestId', async () => {
    const { service, redis } = build();
    await expect(service.check(0, NOW)).resolves.toMatchObject({
      allowed: false,
    });
    await service.recordSuccess(-1, 'x', { now: NOW });
    expect(redis.values.size).toBe(0);
    await expect(service.recordSuccess(12, '  ', { now: NOW })).rejects.toThrow(
      'requires a requestId',
    );
  });
});
