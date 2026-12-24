/* eslint-disable @typescript-eslint/no-explicit-any */
import Redis from 'ioredis';
import { RequestContextService } from '@common/context/request-context.service';
import { BulkUploadJobLockService } from '../../bulk-uploads/bulk-upload-job-lock.service';
import { BulkUploadJobsService } from '../../bulk-uploads/bulk-upload-jobs.service';
import { bulkJobLockKey } from '../../bulk-uploads/bulk-upload-job.types';
import {
  importApplyLockKey,
  importLegacyLockKey,
  importLockValue,
} from '../contracts/imports-contract';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { ImportApplyLockService, importApplyHeldKey, importApplyOrgLockKey } from './import-apply-lock.service';
import { FakeRedis } from './import-apply.fakes-spec';

/**
 * u2-05 · C5 (odd/tasks/importador-universal.md §2.2): the importer writes in
 * the SAME keys as the legacy durable jobs with the value `import:<public_id>`,
 * all or nothing, and the legacy code — unchanged — answers 409
 * `BULK_JOB_ALREADY_ACTIVE`. Uses the REAL `BulkUploadJobLockService` and
 * `BulkUploadJobsService` over an in-memory Redis with the scripts' semantics;
 * `IMPORT_APPLY_REDIS_URL=redis://localhost:6379/15` runs the same cases on a
 * real Redis (the Lua scripts themselves). The «Backend Importador» CI job
 * sets it with a Redis service, so CI always executes the real scripts.
 */

const RUN = '11111111-1111-4111-8111-111111111111';
const OTHER_RUN = '22222222-2222-4222-8222-222222222222';

type Client = FakeRedis | Redis;

const backends: [string, () => Client][] = [['memoria', () => new FakeRedis()]];
if (process.env.IMPORT_APPLY_REDIS_URL) {
  backends.push(['redis real', () => new Redis(process.env.IMPORT_APPLY_REDIS_URL as string)]);
}

describe.each(backends)('ImportApplyLockService (%s)', (_name, make) => {
  let redis: Client;
  let locks: ImportApplyLockService;
  let legacy: BulkUploadJobLockService;
  // Store ids far from real data so a real Redis is never touched elsewhere.
  const base = 900_000_000 + Math.floor(Math.random() * 1_000_000);
  const A = base + 1;
  const C = base + 3;
  const ORG = base + 9;
  const used: string[] = [];

  beforeEach(() => {
    redis = make();
    locks = new ImportApplyLockService(redis as any);
    legacy = new BulkUploadJobLockService(redis as any);
  });

  afterEach(async () => {
    if (redis instanceof Redis) {
      const keys = [
        ...[A, C].flatMap((s) => [
          importApplyLockKey(s),
          ...['products', 'inventory_adjustments', 'customers', 'employees'].map((t) => importLegacyLockKey(s, t)),
        ]),
        importApplyHeldKey(RUN),
        importApplyHeldKey(OTHER_RUN),
        importApplyOrgLockKey(ORG),
        ...used,
      ];
      await redis.del(...keys);
      await redis.quit();
    }
  });

  it('ordena las llaves por tienda y luego llave de tienda + tipos ordenados', () => {
    const keys = locks.keysFor([
      { store_id: C, targets: ['inventory_adjustments'] },
      { store_id: A, targets: ['products', 'customers'] },
    ]);
    expect(keys).toEqual([
      importApplyLockKey(A),
      importLegacyLockKey(A, 'customers'),
      importLegacyLockKey(A, 'products'),
      importApplyLockKey(C),
      importLegacyLockKey(C, 'inventory_adjustments'),
      importLegacyLockKey(C, 'products'),
    ]);
  });

  it('con un job viejo de productos activo, el run no toma NINGUNA llave (todo o nada)', async () => {
    expect(await legacy.acquire(A, 'products', 42)).toEqual({ acquired: true });
    const keys = locks.keysFor([{ store_id: A, targets: ['products'] }]);
    const got = await locks.acquireAll(RUN, keys);
    expect(got).toEqual({ acquired: false, key: bulkJobLockKey(A, 'products'), holder: '42' });
    // The store lock (first key) was NOT written.
    expect(await redis.get(importApplyLockKey(A))).toBeNull();
    expect(await redis.get(bulkJobLockKey(A, 'products'))).toBe('42');
  });

  it('un run de conteo (ajustes) también queda bloqueado por el job viejo de productos', async () => {
    await legacy.acquire(A, 'products', 7);
    const keys = locks.keysFor([{ store_id: A, targets: ['inventory_adjustments'] }]);
    expect(keys).toContain(bulkJobLockKey(A, 'products'));
    const got = await locks.acquireAll(RUN, keys);
    expect(got.acquired).toBe(false);
    expect(await redis.get(bulkJobLockKey(A, 'inventory_adjustments'))).toBeNull();
  });

  it('con el run cargando, el acquire viejo falla con holder null y su release no suelta la llave del run', async () => {
    const keys = locks.keysFor([{ store_id: A, targets: ['inventory_adjustments'] }]);
    expect((await locks.acquireAll(RUN, keys)).acquired).toBe(true);
    for (const type of ['products', 'inventory_adjustments'] as const) {
      // Number('import:…') = NaN → holder null: the legacy reconciliation never steals it.
      expect(await legacy.acquire(A, type, 99)).toEqual({ acquired: false, holder: null });
      await legacy.release(A, type, 99);
      expect(await redis.get(bulkJobLockKey(A, type))).toBe(importLockValue(RUN));
    }
  });

  it('con el run cargando, POST de carga vieja de productos responde BULK_JOB_ALREADY_ACTIVE y el lock sigue', async () => {
    const keys = locks.keysFor([{ store_id: A, targets: ['products'] }]);
    await locks.acquireAll(RUN, keys);
    const prisma = {
      bulk_upload_logs: {
        create: jest.fn().mockResolvedValue({ id: 555, status: 'queued' }),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        findFirst: jest.fn(),
      },
    };
    const queue = { add: jest.fn(), getJob: jest.fn() };
    const service = new BulkUploadJobsService(queue as any, prisma as any, redis as any, legacy, { report: jest.fn() } as any);
    const attempt = RequestContextService.runIsolated(
      { store_id: A, organization_id: 1, user_id: 1, roles: [], permissions: [], is_super_admin: false, is_owner: false } as any,
      () => service.enqueue({ upload_type: 'products', file_name: 'productos.xlsx', file_hash: 'h', total_rows: 3 } as any),
    );
    await expect(attempt).rejects.toMatchObject({ errorCode: 'BULK_JOB_ALREADY_ACTIVE' });
    expect(queue.add).not.toHaveBeenCalled();
    expect(prisma.bulk_upload_logs.findFirst).not.toHaveBeenCalled();
    expect(await redis.get(bulkJobLockKey(A, 'products'))).toBe(importLockValue(RUN));
  });

  it('TTL ≥ 70 min, la renovación lo repone y otro run no lo roba', async () => {
    const keys = locks.keysFor([{ store_id: A, targets: ['products'] }]);
    await locks.acquireAll(RUN, keys);
    for (const key of keys) {
      expect(await redis.ttl(key)).toBeGreaterThanOrEqual(70 * 60 - 2);
      expect(await redis.ttl(key)).toBeLessThanOrEqual(IMPORT_LIMITS.lockTtlSeconds);
    }
    if (redis instanceof FakeRedis) {
      redis.advance(30 * 60_000);
      expect(await redis.ttl(keys[0])).toBeLessThanOrEqual(40 * 60);
    }
    expect(await locks.renewAll(RUN, keys)).toBe(0);
    expect(await redis.ttl(keys[0])).toBeGreaterThanOrEqual(70 * 60 - 2);
    expect((await locks.acquireAll(OTHER_RUN, keys)).acquired).toBe(false);
    expect(await locks.renewAll(OTHER_RUN, keys)).toBe(keys.length);
    expect(await redis.get(keys[0])).toBe(importLockValue(RUN));
  });

  it('«Continuar» retoma su propio lock (mismo valor import:<public_id>)', async () => {
    const keys = locks.keysFor([{ store_id: A, targets: ['products'] }]);
    await locks.acquireAll(RUN, keys);
    const again = await locks.acquireAll(RUN, keys);
    expect(again).toEqual({ acquired: true, keys });
  });

  it('compare-and-delete: release solo borra las llaves con el valor del run', async () => {
    const keys = locks.keysFor([{ store_id: A, targets: ['products'] }]);
    await locks.acquireAll(RUN, keys);
    expect(await locks.release(OTHER_RUN, keys)).toBe(0);
    expect(await redis.get(keys[0])).toBe(importLockValue(RUN));
    expect(await locks.release(RUN, keys)).toBe(keys.length);
    for (const key of keys) expect(await redis.get(key)).toBeNull();
  });

  it('releaseAllForRun libera solo import:<public_id>; la llave con logId de un job viejo no se toca', async () => {
    const keys = locks.keysFor([{ store_id: A, targets: ['products', 'customers'] }]);
    await locks.acquireAll(RUN, keys);
    // Legacy orphan on another type of the same store, and on C.
    await legacy.acquire(A, 'employees', 31);
    await legacy.acquire(C, 'products', 32);
    const freed = await locks.releaseAllForRun(RUN, { store_ids: [A, C] });
    expect(freed).toBe(keys.length);
    for (const key of keys) expect(await redis.get(key)).toBeNull();
    expect(await redis.get(bulkJobLockKey(A, 'employees'))).toBe('31');
    expect(await redis.get(bulkJobLockKey(C, 'products'))).toBe('32');
    expect(await redis.exists(importApplyHeldKey(RUN))).toBe(0);
  });

  it('releaseAllForRun sin pistas encuentra las llaves por el registro del run', async () => {
    const keys = locks.keysFor([
      { store_id: A, targets: ['inventory_adjustments'] },
      { store_id: C, targets: ['inventory_adjustments'] },
    ]);
    await locks.acquireAll(RUN, keys);
    expect(await locks.releaseAllForRun(RUN)).toBe(keys.length);
    for (const key of keys) expect(await redis.get(key)).toBeNull();
  });

  it('organización: tiendas A y C, lock viejo de ajustes en C → no toma ninguna llave de A', async () => {
    await legacy.acquire(C, 'inventory_adjustments', 77);
    const keys = locks.keysFor([
      { store_id: A, targets: ['org_inventory_adjustments'] },
      { store_id: C, targets: ['org_inventory_adjustments'] },
    ]);
    const got = await locks.acquireAll(RUN, keys);
    expect(got).toEqual({ acquired: false, key: bulkJobLockKey(C, 'inventory_adjustments'), holder: '77' });
    for (const key of keys.filter((k) => k.includes(`:${A}:`))) {
      expect(await redis.get(key)).toBeNull();
    }
  });

  it('organización sin locks ajenos: toma A y luego C, en orden', async () => {
    const keys = locks.keysFor([
      { store_id: C, targets: ['org_inventory_adjustments'] },
      { store_id: A, targets: ['org_inventory_adjustments'] },
    ]);
    expect(keys.map((k) => k.split(':')[2])).toEqual([
      String(A), String(A), String(A), String(C), String(C), String(C),
    ]);
    expect((await locks.acquireAll(RUN, keys)).acquired).toBe(true);
    for (const key of keys) expect(await redis.get(key)).toBe(importLockValue(RUN));
  });
  it('releaseRun suelta también las llaves registradas que el job encadenado ya no calcula', async () => {
    const all = locks.keysFor([{ store_id: A, targets: ['products', 'customers'] }]);
    await locks.acquireAll(RUN, all);
    // The chained job only computes the keys of the tables still ahead.
    const ahead = locks.keysFor([{ store_id: A, targets: ['products'] }]);
    expect(await locks.renewAll(RUN, ahead)).toBe(0);
    expect(await locks.releaseRun(RUN, ahead)).toBe(all.length);
    for (const key of all) expect(await redis.get(key)).toBeNull();
    expect(await locks.heldKeys(RUN)).toEqual([]);
  });

  it('releaseRun no toca la llave con el logId de un job viejo ni la de otro run', async () => {
    await legacy.acquire(A, 'customers', 42);
    const keys = locks.keysFor([{ store_id: A, targets: ['products'] }]);
    await locks.acquireAll(RUN, keys);
    await locks.acquireAll(OTHER_RUN, [importLegacyLockKey(C, 'products')]);
    await locks.releaseRun(RUN, [...keys, bulkJobLockKey(A, 'customers'), importLegacyLockKey(C, 'products')]);
    expect(await redis.get(bulkJobLockKey(A, 'customers'))).toBe('42');
    expect(await redis.get(importLegacyLockKey(C, 'products'))).toBe(importLockValue(OTHER_RUN));
  });

  it('organización: la llave de organización (bodega central) va al final y bloquea a otro run de la misma organización', async () => {
    const keys = locks.keysFor([{ store_id: A, targets: ['org_inventory_adjustments'] }], ORG);
    expect(keys[keys.length - 1]).toBe(importApplyOrgLockKey(ORG));
    expect((await locks.acquireAll(RUN, keys)).acquired).toBe(true);
    const other = locks.keysFor([{ store_id: C, targets: ['org_inventory_adjustments'] }], ORG);
    expect(await locks.acquireAll(OTHER_RUN, other)).toEqual({
      acquired: false,
      key: importApplyOrgLockKey(ORG),
      holder: importLockValue(RUN),
    });
    expect(await redis.get(importApplyLockKey(C))).toBeNull();
    expect(await locks.releaseAllForRun(RUN, { organization_id: ORG })).toBe(keys.length);
    expect(await redis.get(importApplyOrgLockKey(ORG))).toBeNull();
  });
});
