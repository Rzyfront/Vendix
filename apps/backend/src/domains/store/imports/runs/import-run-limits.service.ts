import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import {
  importAnalyzeActiveKey,
  importRunsHourlyKey,
} from '../contracts/imports-contract';
import { IMPORT_LIMITS } from '../contracts/import-decisions';

/**
 * INCR the hourly counter; refuse (and undo the increment) above the cap, so a
 * refused attempt never eats the next allowed one.
 * KEYS[1] counter · ARGV[1] limit · ARGV[2] ttl seconds.
 */
const CONSUME_HOURLY = `
local n = redis.call('incr', KEYS[1])
if n == 1 then redis.call('expire', KEYS[1], ARGV[2]) end
if n > tonumber(ARGV[1]) then
  redis.call('decr', KEYS[1])
  return 0
end
return n`;

/**
 * Per-store analysis slots. A sorted set (member = run public_id, score = the
 * moment that slot expires) instead of a bare INCR/DECR counter:
 * - re-acquiring with the same run (a stalled job retried by BullMQ) refreshes
 *   its slot instead of counting it twice;
 * - a slot whose worker died frees itself after the TTL, without driving a
 *   counter negative when a late DECR arrives;
 * - the key itself also carries the TTL (§2.1 «con TTL de 15 min»).
 * KEYS[1] set · ARGV[1] member · ARGV[2] limit · ARGV[3] now ms · ARGV[4] ttl s.
 * Shared with the AI lane readers (`ImportAiLaneSlotsService`).
 */
export const ACQUIRE_SLOT = `
local now = tonumber(ARGV[3])
local ttl = tonumber(ARGV[4])
redis.call('zremrangebyscore', KEYS[1], '-inf', now)
if redis.call('zscore', KEYS[1], ARGV[1]) == false then
  if redis.call('zcard', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
end
redis.call('zadd', KEYS[1], now + ttl * 1000, ARGV[1])
redis.call('expire', KEYS[1], ttl)
return 1`;

/**
 * Abuse limits of the importer (§7 Abuso, §2.1): new runs per store per hour
 * and simultaneous analyses per store. The values live in `IMPORT_LIMITS`.
 */
@Injectable()
export class ImportRunLimitsService {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  /** `true` when the store may open one more run this UTC hour. */
  async consumeHourlyRun(storeId: number, now = new Date()): Promise<boolean> {
    const result = await this.redis.eval(
      CONSUME_HOURLY,
      1,
      importRunsHourlyKey(storeId, now),
      String(IMPORT_LIMITS.maxNewRunsPerHourPerStore),
      String(60 * 60),
    );
    return Number(result) > 0;
  }

  /** Takes one of the store's analysis slots for this run, if any is free. */
  async acquireAnalysisSlot(
    storeId: number,
    publicId: string,
    nowMs = Date.now(),
  ): Promise<boolean> {
    const result = await this.redis.eval(
      ACQUIRE_SLOT,
      1,
      importAnalyzeActiveKey(storeId),
      publicId,
      String(IMPORT_LIMITS.maxConcurrentAnalysesPerStore),
      String(nowMs),
      String(IMPORT_LIMITS.analyzeCounterTtlSeconds),
    );
    return Number(result) === 1;
  }

  async releaseAnalysisSlot(storeId: number, publicId: string): Promise<void> {
    await this.redis.zrem(importAnalyzeActiveKey(storeId), publicId);
  }
}
