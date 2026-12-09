import type { Logger } from '@nestjs/common';
import {
  EMAIL_TEST_DAILY_LIMIT,
  NOTIFICATION_TEST_COOLDOWN_MS,
  WHATSAPP_TEST_DAILY_LIMIT,
  acquireDailyTest,
  acquireDailyWhatsappTest,
  releaseDailyWhatsappTest,
  acquireNotificationTestSlot,
  releaseNotificationTestSlot,
} from './notification-test-cooldown';

describe('acquireNotificationTestSlot', () => {
  const logger = { warn: jest.fn() } as unknown as Logger;
  const down = { set: jest.fn().mockRejectedValue(new Error('redis down')) } as never;

  it('usa Redis cuando responde (SET NX PX)', async () => {
    const redis = { set: jest.fn().mockResolvedValueOnce('OK').mockResolvedValueOnce(null) } as never;
    const memory = new Map<string, number>();
    expect(await acquireNotificationTestSlot(redis, memory, logger, 'k', 1000)).toBe(true);
    expect(await acquireNotificationTestSlot(redis, memory, logger, 'k', 1001)).toBe(false);
    expect(memory.size).toBe(0);
  });

  it('devolver la espera la libera en Redis y en memoria, sin lanzar', async () => {
    const memory = new Map<string, number>();
    expect(await acquireNotificationTestSlot(down, memory, logger, 'k', 0)).toBe(true);
    await releaseNotificationTestSlot(
      { del: jest.fn().mockRejectedValue(new Error('redis down')) } as never,
      memory,
      logger,
      'k',
    );
    expect(await acquireNotificationTestSlot(down, memory, logger, 'k', 1)).toBe(true);
  });

  it('sin Redis respeta la espera en memoria', async () => {
    const memory = new Map<string, number>();
    expect(await acquireNotificationTestSlot(down, memory, logger, 'k', 0)).toBe(true);
    expect(await acquireNotificationTestSlot(down, memory, logger, 'k', NOTIFICATION_TEST_COOLDOWN_MS - 1)).toBe(false);
    expect(await acquireNotificationTestSlot(down, memory, logger, 'k', NOTIFICATION_TEST_COOLDOWN_MS)).toBe(true);
  });

  // The fallback map never grows without bound.
  it('poda las entradas vencidas de otras personas', async () => {
    const memory = new Map<string, number>([
      ['a', 0],
      ['b', 0],
      ['c', NOTIFICATION_TEST_COOLDOWN_MS],
    ]);
    await acquireNotificationTestSlot(down, memory, logger, 'd', NOTIFICATION_TEST_COOLDOWN_MS + 1);
    expect([...memory.keys()].sort()).toEqual(['c', 'd']);
  });
});

describe('acquireDailyWhatsappTest', () => {
  const logger = { warn: jest.fn() } as unknown as Logger;
  const DAY = Date.UTC(2026, 11, 8, 15);
  const TWO_DAYS = 2 * 24 * 60 * 60;

  /** ioredis MULTI over plain mocks: replies [error, result] per queued call. */
  function multiRedis(
    incr: jest.Mock,
    expire: jest.Mock = jest.fn().mockResolvedValue(1),
    execError?: Error,
  ) {
    const multi = jest.fn(() => {
      const queued: Array<() => Promise<unknown>> = [];
      const chain = {
        incr: (key: string) => (queued.push(() => incr(key)), chain),
        expire: (key: string, ttl: number) => (queued.push(() => expire(key, ttl)), chain),
        exec: async () => {
          if (execError) throw execError;
          const replies: Array<[Error | null, unknown]> = [];
          for (const run of queued) {
            try {
              replies.push([null, await run()]);
            } catch (error) {
              replies.push([error as Error, null]);
            }
          }
          return replies;
        },
      };
      return chain;
    });
    return { redis: { multi, incr, expire } as never, multi };
  }

  it('el correo tiene su propio contador y su propio tope', async () => {
    let count = 0;
    const incr = jest.fn(async () => ++count);
    const { redis } = multiRedis(incr);
    const memory = new Map<string, number>();
    for (let i = 0; i < EMAIL_TEST_DAILY_LIMIT; i++) {
      expect(await acquireDailyTest(redis, memory, logger, 'email', 7, DAY)).toBe(true);
    }
    expect(await acquireDailyTest(redis, memory, logger, 'email', 7, DAY)).toBe(false);
    expect(incr).toHaveBeenCalledWith('notification-flows:test-email:7:2026-12-08');
    expect(EMAIL_TEST_DAILY_LIMIT).toBeGreaterThan(WHATSAPP_TEST_DAILY_LIMIT);
  });

  it('cuenta en Redis por tienda y día y corta al pasar el tope', async () => {
    let count = 0;
    const incr = jest.fn(async () => ++count);
    const expire = jest.fn().mockResolvedValue(1);
    const { redis } = multiRedis(incr, expire);
    const memory = new Map<string, number>();
    for (let i = 0; i < WHATSAPP_TEST_DAILY_LIMIT; i++) {
      expect(await acquireDailyWhatsappTest(redis, memory, logger, 7, DAY)).toBe(true);
    }
    expect(await acquireDailyWhatsappTest(redis, memory, logger, 7, DAY)).toBe(false);
    expect(incr).toHaveBeenCalledWith('notification-flows:test-whatsapp:7:2026-12-08');
    // Every INCR carries its EXPIRE in the same MULTI: the counter always expires.
    expect(expire).toHaveBeenCalledTimes(WHATSAPP_TEST_DAILY_LIMIT + 1);
    expect(expire).toHaveBeenCalledWith('notification-flows:test-whatsapp:7:2026-12-08', TWO_DAYS);
  });

  it('una respuesta de error del INCR dentro del MULTI cae a memoria y cuenta una sola vez', async () => {
    const { redis } = multiRedis(jest.fn().mockRejectedValue(new Error('OOM')));
    const memory = new Map<string, number>();
    expect(await acquireDailyWhatsappTest(redis, memory, logger, 7, DAY)).toBe(true);
    expect(memory.get('notification-flows:test-whatsapp:7:2026-12-08')).toBe(1);
  });

  it('sin Redis cuenta en memoria y un día nuevo empieza de cero', async () => {
    const { redis: down } = multiRedis(jest.fn(), undefined, new Error('redis down'));
    const memory = new Map<string, number>();
    for (let i = 0; i < WHATSAPP_TEST_DAILY_LIMIT; i++) {
      await acquireDailyWhatsappTest(down, memory, logger, 7, DAY);
    }
    expect(await acquireDailyWhatsappTest(down, memory, logger, 7, DAY)).toBe(false);
    expect(await acquireDailyWhatsappTest(down, memory, logger, 7, DAY + 24 * 60 * 60 * 1000)).toBe(true);
    expect(memory.size).toBe(1);
  });
});

describe('releaseDailyWhatsappTest', () => {
  const logger = { warn: jest.fn() } as unknown as Logger;
  const DAY = Date.UTC(2026, 11, 8, 15);
  const KEY = 'notification-flows:test-whatsapp:7:2026-12-08';

  it('descuenta la prueba en Redis y no deja el contador por debajo de cero', async () => {
    const redis = { decr: jest.fn().mockResolvedValueOnce(2).mockResolvedValueOnce(-1), del: jest.fn() };
    await releaseDailyWhatsappTest(redis as never, new Map(), logger, 7, DAY);
    expect(redis.decr).toHaveBeenCalledWith(KEY);
    expect(redis.del).not.toHaveBeenCalled();
    await releaseDailyWhatsappTest(redis as never, new Map(), logger, 7, DAY);
    expect(redis.del).toHaveBeenCalledWith(KEY);
  });

  it('sin Redis descuenta en memoria, sin lanzar', async () => {
    const redis = { decr: jest.fn().mockRejectedValue(new Error('redis down')), del: jest.fn() };
    const memory = new Map([[KEY, 1]]);
    await releaseDailyWhatsappTest(redis as never, memory, logger, 7, DAY);
    await releaseDailyWhatsappTest(redis as never, memory, logger, 7, DAY);
    expect(memory.get(KEY)).toBe(0);
  });
});
