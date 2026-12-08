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

/** WhatsApp tests a store may send per UTC day. */
export const WHATSAPP_TEST_DAILY_LIMIT = 10;

/**
 * Counts one WhatsApp test of the store for today and says whether it is
 * within {@link WHATSAPP_TEST_DAILY_LIMIT}. A test goes to the phone of the
 * person asking, which nobody verified, on the store's number and Meta bill:
 * the 30 s cooldown alone does not bound a day. Redis is shared by every API
 * replica (`INCR` + expiry); without it, `memory` counts in this process.
 */
export async function acquireDailyWhatsappTest(
  redis: Redis,
  memory: Map<string, number>,
  logger: Logger,
  store_id: number,
  now: number,
): Promise<boolean> {
  const day = new Date(now).toISOString().slice(0, 10);
  const key = dailyWhatsappTestKey(store_id, now);
  try {
    // INCR and EXPIRE go in one MULTI: a counter that never expires would
    // block the store's tests for good once it reaches the limit.
    const replies = await redis.multi().incr(key).expire(key, 2 * 24 * 60 * 60).exec();
    const [incrError, count] = replies?.[0] ?? [new Error('MULTI aborted'), null];
    if (incrError) throw incrError;
    return Number(count) <= WHATSAPP_TEST_DAILY_LIMIT;
  } catch (error) {
    logger.warn(`WhatsApp test quota falls back to memory: ${(error as Error)?.message}`);
    // Only today's counters are kept, so the fallback never grows without bound.
    for (const stored of memory.keys()) if (!stored.endsWith(`:${day}`)) memory.delete(stored);
    const count = (memory.get(key) ?? 0) + 1;
    memory.set(key, count);
    return count <= WHATSAPP_TEST_DAILY_LIMIT;
  }
}

function dailyWhatsappTestKey(store_id: number, now: number): string {
  return `notification-flows:test-whatsapp:${store_id}:${new Date(now).toISOString().slice(0, 10)}`;
}

/**
 * Gives back the WhatsApp test counted by {@link acquireDailyWhatsappTest}
 * when nothing went out (a MARKETING template without opt-in, a header file
 * that cannot be signed...): only a message that leaves uses the quota.
 * Same day key as the count (`now` of the request). Never throws.
 */
export async function releaseDailyWhatsappTest(
  redis: Redis,
  memory: Map<string, number>,
  logger: Logger,
  store_id: number,
  now: number,
): Promise<void> {
  const key = dailyWhatsappTestKey(store_id, now);
  try {
    const count = await redis.decr(key);
    // Never below zero: a counter that expired meanwhile is simply dropped.
    if (count < 0) await redis.del(key);
  } catch (error) {
    logger.warn(`WhatsApp test quota not released: ${(error as Error)?.message}`);
    const count = memory.get(key);
    if (count !== undefined) memory.set(key, Math.max(0, count - 1));
  }
}
