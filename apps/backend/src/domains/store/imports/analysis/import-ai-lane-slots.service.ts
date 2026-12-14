import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { importAiReadersKey } from '../contracts/imports-contract';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { ACQUIRE_SLOT } from '../runs/import-run-limits.service';
import { IMPORT_ANALYZE_AI_SLOT_TTL_SECONDS } from './import-analyze-ai.types';

/**
 * Per-store AI readers (`import:ai-readers:<store_id>`, §8.4): at most
 * `IMPORT_LIMITS.maxConcurrentAiReadersPerStore` runs of one store read with
 * AI at once; the next one is delayed, never failed. Separate from the fast
 * lane's slots (`import:analyze:active:<store_id>`), so a store's long PDFs
 * never take the slots its spreadsheets need.
 *
 * Same slot script as the fast lane (`ACQUIRE_SLOT` of
 * `ImportRunLimitsService`): a sorted set (member = run public_id, score =
 * the moment that slot expires), so a retried job refreshes its own slot
 * instead of counting twice and a dead worker's slot frees itself after the
 * TTL.
 */
@Injectable()
export class ImportAiLaneSlotsService {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async acquire(
    storeId: number,
    publicId: string,
    nowMs = Date.now(),
  ): Promise<boolean> {
    const result = await this.redis.eval(
      ACQUIRE_SLOT,
      1,
      importAiReadersKey(storeId),
      publicId,
      String(IMPORT_LIMITS.maxConcurrentAiReadersPerStore),
      String(nowMs),
      String(IMPORT_ANALYZE_AI_SLOT_TTL_SECONDS),
    );
    return Number(result) === 1;
  }

  async release(storeId: number, publicId: string): Promise<void> {
    await this.redis.zrem(importAiReadersKey(storeId), publicId);
  }
}
