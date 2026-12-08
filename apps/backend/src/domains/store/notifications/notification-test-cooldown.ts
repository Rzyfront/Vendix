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
    // Expired entries are dropped, so the fallback never grows without bound (r3 H17).
    for (const [stored, at] of memory) {
      if (now - at >= NOTIFICATION_TEST_COOLDOWN_MS) memory.delete(stored);
    }
    const last = memory.get(key);
    if (last !== undefined && now - last < NOTIFICATION_TEST_COOLDOWN_MS) return false;
    memory.set(key, now);
    return true;
  }
}
