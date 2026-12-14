import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import {
  IMPORT_LEGACY_LOCK_TYPES,
  importApplyLockKey,
  importApplyLockKeys,
  importLegacyLockKey,
  importLockValue,
  type ImportTargetKey,
} from '../contracts/imports-contract';
import { IMPORT_LIMITS } from '../contracts/import-decisions';

/**
 * Registry of the lock keys a run holds: lets `releaseAllForRun(public_id)`
 * (the reconciler of u2-07) find every key without recomputing the plan.
 */
export const importApplyHeldKey = (publicId: string): string =>
  `import:apply:held:${publicId}`;

/**
 * Organization lock of an organization-scope run (u3-19; C5 point 4 and the
 * «Locks» row of §5.3.2: «la central con clave de organización»). The
 * central warehouse has no store (`store_id = null`), so it is guarded by
 * this key: two organization runs of the same organization never write the
 * central at once. No legacy job uses it (the legacy organization
 * adjustments are synchronous and only the probe covers them, R-K3).
 */
export const importApplyOrgLockKey = (organizationId: number): string =>
  `bulk-upload:active:org:${organizationId}:import`;

/**
 * All or nothing (C5 point 2). KEYS = lock keys in the fixed order + the
 * registry; ARGV = value, ttl. A key held by ANOTHER value (a legacy job's
 * numeric `logId`, another run) blocks everything and nothing is written; a
 * key already holding OUR value is taken again («Continuar» and a chained
 * job keep their own lock). Returns `{0, ''}` or `{index, holder}`.
 */
export const IMPORT_LOCK_ACQUIRE_ALL = `
local n = #KEYS - 1
for i = 1, n do
  local v = redis.call('get', KEYS[i])
  if v and v ~= ARGV[1] then return {i, v} end
end
for i = 1, n do
  redis.call('set', KEYS[i], ARGV[1], 'EX', tonumber(ARGV[2]))
  redis.call('sadd', KEYS[#KEYS], KEYS[i])
end
redis.call('expire', KEYS[#KEYS], tonumber(ARGV[2]))
return {0, ''}
`;

/**
 * Compare-and-expire (C5 point 3). Our keys get the TTL again; an own key
 * that expired is taken back if still free; a key held by another value is
 * counted as lost (never overwritten). Returns the number of lost keys.
 */
export const IMPORT_LOCK_RENEW_ALL = `
local lost = 0
local n = #KEYS - 1
for i = 1, n do
  local v = redis.call('get', KEYS[i])
  if v == ARGV[1] then
    redis.call('expire', KEYS[i], tonumber(ARGV[2]))
  elseif not v then
    redis.call('set', KEYS[i], ARGV[1], 'EX', tonumber(ARGV[2]))
  else
    lost = lost + 1
  end
end
redis.call('expire', KEYS[#KEYS], tonumber(ARGV[2]))
return lost
`;

/**
 * Compare-and-delete of every key (C5 point 3): only keys whose value is
 * exactly ours are deleted, so an orphan numeric holder of the legacy path is
 * never touched. Clears the registry entries. Returns the deleted count.
 */
export const IMPORT_LOCK_RELEASE_ALL = `
local deleted = 0
local n = #KEYS - 1
for i = 1, n do
  if redis.call('get', KEYS[i]) == ARGV[1] then
    deleted = deleted + redis.call('del', KEYS[i])
  end
  redis.call('srem', KEYS[#KEYS], KEYS[i])
end
if redis.call('scard', KEYS[#KEYS]) == 0 then redis.call('del', KEYS[#KEYS]) end
return deleted
`;

/** What a run writes in one store (the store of the run, or an affected one). */
export interface ImportStoreLockPlan {
  store_id: number;
  targets: readonly ImportTargetKey[];
}

export type ImportLockAcquireResult =
  | { acquired: true; keys: string[] }
  | { acquired: false; key: string; holder: string };

/** Every legacy type a run could ever hold (for `releaseAllForRun` hints). */
const ALL_LEGACY_TYPES: readonly string[] = [
  ...new Set(Object.values(IMPORT_LEGACY_LOCK_TYPES).flatMap((types) => [...(types ?? [])])),
].sort();

/**
 * Locks of the load and the undo (C5 in §2.2, the one source of the lock
 * rules): the SAME keys as the legacy durable jobs,
 * `bulk-upload:active:{store}:{type}`, plus the store lock
 * `bulk-upload:active:{store}:import` (`importApplyLockKey`: one load or
 * undo per store), all with the value
 * `import:<public_id>`.
 *
 * - Never through `BulkUploadJobLockService.acquire` (it takes a numeric
 *   `logId`). The legacy acquire `SET NX` fails on our value and its holder
 *   parses to `NaN → null`, so it answers 409 `BULK_JOB_ALREADY_ACTIVE` and
 *   its reconciliation can never free our key. The legacy code is unchanged.
 * - The legacy synchronous paths take no lock: only the probe covers them
 *   (C5 point 5, R-K3).
 * - Keys are ordered by `store_id`, then store lock, then type (sorted);
 *   acquisition is one Lua script, all or nothing.
 */
@Injectable()
export class ImportApplyLockService {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  /**
   * Lock keys of a run in the fixed order: stores ascending, and per store
   * the store lock followed by the legacy types its targets write
   * (`IMPORT_LEGACY_LOCK_TYPES`, from u0-03). An organization-scope run
   * passes its `organization_id`: the organization key goes last.
   */
  keysFor(plans: readonly ImportStoreLockPlan[], organizationId?: number): string[] {
    const byStore = new Map<number, Set<ImportTargetKey>>();
    for (const plan of plans) {
      if (!Number.isSafeInteger(plan.store_id) || plan.store_id <= 0) continue;
      const set = byStore.get(plan.store_id) ?? new Set<ImportTargetKey>();
      for (const target of plan.targets) set.add(target);
      byStore.set(plan.store_id, set);
    }
    const keys: string[] = [];
    for (const storeId of [...byStore.keys()].sort((a, b) => a - b)) {
      keys.push(...importApplyLockKeys(storeId, [...(byStore.get(storeId) ?? [])]));
    }
    if (organizationId !== undefined && Number.isSafeInteger(organizationId) && organizationId > 0) {
      keys.push(importApplyOrgLockKey(organizationId));
    }
    return keys;
  }

  /** Keys the run registered when it acquired them (`import:apply:held:<id>`). */
  async heldKeys(publicId: string): Promise<string[]> {
    return (await this.redis.smembers(importApplyHeldKey(publicId))) ?? [];
  }

  async acquireAll(
    publicId: string,
    keys: readonly string[],
  ): Promise<ImportLockAcquireResult> {
    if (keys.length === 0) return { acquired: true, keys: [] };
    const reply = (await this.redis.eval(
      IMPORT_LOCK_ACQUIRE_ALL,
      keys.length + 1,
      ...keys,
      importApplyHeldKey(publicId),
      importLockValue(publicId),
      String(IMPORT_LIMITS.lockTtlSeconds),
    )) as [number | string, string];
    const index = Number(reply?.[0] ?? 0);
    if (index === 0) return { acquired: true, keys: [...keys] };
    return { acquired: false, key: keys[index - 1], holder: String(reply[1] ?? '') };
  }

  /** Renews every key of the run; returns how many are held by someone else. */
  async renewAll(publicId: string, keys: readonly string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const lost = await this.redis.eval(
      IMPORT_LOCK_RENEW_ALL,
      keys.length + 1,
      ...keys,
      importApplyHeldKey(publicId),
      importLockValue(publicId),
      String(IMPORT_LIMITS.lockTtlSeconds),
    );
    return Number(lost ?? 0);
  }

  /**
   * Exit of `applying` (C5 point 3): compare-and-delete of `keys` AND of
   * every key the run registered. A chained job or a continuation computes
   * its keys without the tables already applied, so their keys are only
   * found through the registry; without it they would stay taken until the
   * TTL (70 min) after the run ended.
   */
  async releaseRun(publicId: string, keys: readonly string[]): Promise<number> {
    const all = new Set<string>([...keys, ...(await this.heldKeys(publicId))]);
    return this.release(publicId, [...all]);
  }

  /** Compare-and-delete of `keys`; returns how many were ours and got deleted. */
  async release(publicId: string, keys: readonly string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const deleted = await this.redis.eval(
      IMPORT_LOCK_RELEASE_ALL,
      keys.length + 1,
      ...keys,
      importApplyHeldKey(publicId),
      importLockValue(publicId),
    );
    return Number(deleted ?? 0);
  }

  /**
   * Releases EVERY key of the run (the legacy type keys of
   * `IMPORT_LEGACY_LOCK_TYPES` and the store lock), by compare-and-delete
   * with `import:<public_id>`: a key held by a legacy job's `logId` or by
   * another run is never touched. The reconciler of u2-07 calls it in the
   * same pass that leaves a run `partial` (interrupted). `store_ids` adds the
   * keys of those stores in case the registry expired; `organization_id`,
   * the organization key of an organization-scope run.
   */
  async releaseAllForRun(
    publicId: string,
    options: { store_ids?: readonly number[]; organization_id?: number } = {},
  ): Promise<number> {
    const keys = new Set<string>(await this.heldKeys(publicId));
    if (
      options.organization_id !== undefined &&
      Number.isSafeInteger(options.organization_id) &&
      options.organization_id > 0
    ) {
      keys.add(importApplyOrgLockKey(options.organization_id));
    }
    for (const storeId of options.store_ids ?? []) {
      if (!Number.isSafeInteger(storeId) || storeId <= 0) continue;
      keys.add(importApplyLockKey(storeId));
      for (const type of ALL_LEGACY_TYPES) keys.add(importLegacyLockKey(storeId, type));
    }
    return this.release(publicId, [...keys]);
  }
}
