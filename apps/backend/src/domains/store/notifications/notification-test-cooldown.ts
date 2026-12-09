import type { Logger } from '@nestjs/common';
import type Redis from 'ioredis';

/** Between two test notices of the same user in the same store. */
export const NOTIFICATION_TEST_COOLDOWN_MS = 30_000;

/**
 * One test per `key` every {@link NOTIFICATION_TEST_COOLDOWN_MS}, shared by
 * every API replica through Redis (`SET NX PX`). If Redis is unreachable,
 * falls back to `memory` (this process) so the test button keeps working.
 * Used by "Mis notificaciones" and by the per-flow test (QUI-1196, S6.6).
 */
export async function acquireNotificationTestSlot(
  redis: Redis,
  memory: Map<string, number>,
  logger: Logger,
  key: string,
  now: number,
): Promise<boolean> {
  try {
    const ok = await redis.set(key, String(now), 'PX', NOTIFICATION_TEST_COOLDOWN_MS, 'NX');
    return ok === 'OK';
  } catch (error) {
    logger.warn(`Test cooldown falls back to memory: ${(error as Error)?.message}`);
    // Expired entries are dropped, so the fallback never grows without bound.
    for (const [stored, at] of memory) {
      if (now - at >= NOTIFICATION_TEST_COOLDOWN_MS) memory.delete(stored);
    }
    const last = memory.get(key);
    if (last !== undefined && now - last < NOTIFICATION_TEST_COOLDOWN_MS) return false;
    memory.set(key, now);
    return true;
  }
}

/**
 * Gives the 30 s slot back when the test was refused after taking it (the
 * daily WhatsApp quota is spent): the person sees the real reason at once
 * instead of waiting. Never throws.
 */
export async function releaseNotificationTestSlot(
  redis: Redis,
  memory: Map<string, number>,
  logger: Logger,
  key: string,
): Promise<void> {
  memory.delete(key);
  try {
    await redis.del(key);
  } catch (error) {
    logger.warn(`Test cooldown not released: ${(error as Error)?.message}`);
  }
}

/** WhatsApp tests a store may send per day (each one is a Meta message billed to the store). */
export const WHATSAPP_TEST_DAILY_LIMIT = 10;
/** Email tests a store may send per day (each one goes out of the store sender). */
export const EMAIL_TEST_DAILY_LIMIT = 20;

export type DailyTestChannel = 'whatsapp' | 'email';

const DAILY_TEST_LIMIT: Record<DailyTestChannel, number> = {
  whatsapp: WHATSAPP_TEST_DAILY_LIMIT,
  email: EMAIL_TEST_DAILY_LIMIT,
};

/**
 * Counts one test of `channel` for the store today and answers whether it
 * stays within its daily limit. A test goes to the address of the person
 * asking, which nobody verified: the cap bounds what tests can send from the
 * store per day. Redis first (shared by every process), in-memory fallback.
 * Never throws.
 */
export async function acquireDailyTest(
  redis: Redis,
  memory: Map<string, number>,
  logger: Logger,
  channel: DailyTestChannel,
  store_id: number,
  now: number,
): Promise<boolean> {
  const day = new Date(now).toISOString().slice(0, 10);
  const key = dailyTestKey(channel, store_id, now);
  const limit = DAILY_TEST_LIMIT[channel];
  try {
    // INCR and EXPIRE go in one MULTI: a counter that never expires would
    // block the store's tests for good once it reaches the limit.
    const replies = await redis.multi().incr(key).expire(key, 2 * 24 * 60 * 60).exec();
    const [incrError, count] = replies?.[0] ?? [new Error('MULTI aborted'), null];
    if (incrError) throw incrError;
    return Number(count) <= limit;
  } catch (error) {
    logger.warn(`${channel} test quota falls back to memory: ${(error as Error)?.message}`);
    // Only today's counters are kept, so the fallback never grows without bound.
    for (const stored of memory.keys()) if (!stored.endsWith(`:${day}`)) memory.delete(stored);
    const count = (memory.get(key) ?? 0) + 1;
    memory.set(key, count);
    return count <= limit;
  }
}

function dailyTestKey(channel: DailyTestChannel, store_id: number, now: number): string {
  return `notification-flows:test-${channel}:${store_id}:${new Date(now).toISOString().slice(0, 10)}`;
}

/**
 * Gives back the test counted by {@link acquireDailyTest} when nothing went
 * out (a MARKETING template without opt-in, a header file that cannot be
 * signed, the email master switch off...): only a message that leaves uses
 * the quota. Same day key as the count (`now` of the request). Never throws.
 */
export async function releaseDailyTest(
  redis: Redis,
  memory: Map<string, number>,
  logger: Logger,
  channel: DailyTestChannel,
  store_id: number,
  now: number,
): Promise<void> {
  const key = dailyTestKey(channel, store_id, now);
  try {
    const count = await redis.decr(key);
    // Never below zero: a counter that expired meanwhile is simply dropped.
    if (count < 0) await redis.del(key);
  } catch (error) {
    logger.warn(`${channel} test quota not released: ${(error as Error)?.message}`);
    const count = memory.get(key);
    if (count !== undefined) memory.set(key, Math.max(0, count - 1));
  }
}

/** {@link acquireDailyTest} for WhatsApp. */
export function acquireDailyWhatsappTest(
  redis: Redis,
  memory: Map<string, number>,
  logger: Logger,
  store_id: number,
  now: number,
): Promise<boolean> {
  return acquireDailyTest(redis, memory, logger, 'whatsapp', store_id, now);
}

/** {@link releaseDailyTest} for WhatsApp. */
export function releaseDailyWhatsappTest(
  redis: Redis,
  memory: Map<string, number>,
  logger: Logger,
  store_id: number,
  now: number,
): Promise<void> {
  return releaseDailyTest(redis, memory, logger, 'whatsapp', store_id, now);
}
