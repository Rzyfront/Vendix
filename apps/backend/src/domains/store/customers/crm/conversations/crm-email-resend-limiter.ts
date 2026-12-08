import { Inject, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../../../../../common/redis/redis.module';

/** One resend of the same original email every 60 s. */
export const RESEND_COOLDOWN_MS = 60_000;
/** Resends of the same original email in 24 h. */
export const RESEND_MAX_PER_ORIGINAL = 3;
export const RESEND_ORIGINAL_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Resends per user and store in one hour. */
export const RESEND_MAX_PER_USER = 30;
export const RESEND_USER_WINDOW_MS = 60 * 60 * 1000;

export type ResendLimitResult =
  | 'ok'
  | 'cooldown'
  | 'original_limit'
  | 'user_limit';

/**
 * Checks the three limits and, only when all pass, takes one slot of each in
 * the same atomic step: a rejected attempt never consumes quota.
 * Returns 0 (ok), 1 (cooldown), 2 (per original) or 3 (per user).
 */
const ACQUIRE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 1 end
if tonumber(redis.call('GET', KEYS[2]) or '0') >= tonumber(ARGV[2]) then return 2 end
if tonumber(redis.call('GET', KEYS[3]) or '0') >= tonumber(ARGV[4]) then return 3 end
redis.call('SET', KEYS[1], '1', 'PX', ARGV[1])
if redis.call('INCR', KEYS[2]) == 1 then redis.call('PEXPIRE', KEYS[2], ARGV[3]) end
if redis.call('INCR', KEYS[3]) == 1 then redis.call('PEXPIRE', KEYS[3], ARGV[5]) end
return 0
`;

const RESULTS: ResendLimitResult[] = [
  'ok',
  'cooldown',
  'original_limit',
  'user_limit',
];

interface MemoryCounter {
  count: number;
  expires_at: number;
}

/**
 * Anti-abuse limits of the inbox resend (QUI-1198, plan S7), shared by every
 * API replica through Redis. If Redis is unreachable it falls back to this
 * process' memory with the same limits, so the button keeps working without
 * ever lifting them.
 */
@Injectable()
export class CrmEmailResendLimiter {
  private readonly logger = new Logger(CrmEmailResendLimiter.name);
  private readonly memory = new Map<string, MemoryCounter>();

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async acquire(
    store_id: number,
    user_id: number,
    original_message_id: number,
    now: number = Date.now(),
  ): Promise<ResendLimitResult> {
    const keys = [
      `crm:email:resend:cooldown:${store_id}:${original_message_id}`,
      `crm:email:resend:original:${store_id}:${original_message_id}`,
      `crm:email:resend:user:${store_id}:${user_id}`,
    ];
    try {
      const code = await this.redis.eval(
        ACQUIRE_SCRIPT,
        keys.length,
        ...keys,
        RESEND_COOLDOWN_MS,
        RESEND_MAX_PER_ORIGINAL,
        RESEND_ORIGINAL_WINDOW_MS,
        RESEND_MAX_PER_USER,
        RESEND_USER_WINDOW_MS,
      );
      return RESULTS[Number(code)] ?? 'cooldown';
    } catch (error) {
      this.logger.warn(
        `Resend limits fall back to memory: ${(error as Error)?.message}`,
      );
      return this.acquireInMemory(keys, now);
    }
  }

  private acquireInMemory(keys: string[], now: number): ResendLimitResult {
    const [cooldownKey, originalKey, userKey] = keys;
    if (this.current(cooldownKey, now) > 0) return 'cooldown';
    if (this.current(originalKey, now) >= RESEND_MAX_PER_ORIGINAL) {
      return 'original_limit';
    }
    if (this.current(userKey, now) >= RESEND_MAX_PER_USER) return 'user_limit';
    this.memory.set(cooldownKey, { count: 1, expires_at: now + RESEND_COOLDOWN_MS });
    this.increment(originalKey, now, RESEND_ORIGINAL_WINDOW_MS);
    this.increment(userKey, now, RESEND_USER_WINDOW_MS);
    return 'ok';
  }

  private current(key: string, now: number): number {
    const entry = this.memory.get(key);
    if (!entry) return 0;
    if (entry.expires_at <= now) {
      this.memory.delete(key);
      return 0;
    }
    return entry.count;
  }

  private increment(key: string, now: number, windowMs: number): void {
    const count = this.current(key, now);
    const entry = this.memory.get(key);
    this.memory.set(key, {
      count: count + 1,
      expires_at: entry && count > 0 ? entry.expires_at : now + windowMs,
    });
  }
}
