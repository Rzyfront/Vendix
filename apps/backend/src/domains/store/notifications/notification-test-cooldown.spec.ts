import type { Logger } from '@nestjs/common';
import {
  NOTIFICATION_TEST_COOLDOWN_MS,
  WHATSAPP_TEST_DAILY_LIMIT,
  acquireDailyWhatsappTest,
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

  it('cuenta en Redis por tienda y día y corta al pasar el tope', async () => {
    let count = 0;
    const redis = { incr: jest.fn(async () => ++count), expire: jest.fn() } as never;
    const memory = new Map<string, number>();
    for (let i = 0; i < WHATSAPP_TEST_DAILY_LIMIT; i++) {
      expect(await acquireDailyWhatsappTest(redis, memory, logger, 7, DAY)).toBe(true);
    }
    expect(await acquireDailyWhatsappTest(redis, memory, logger, 7, DAY)).toBe(false);
    expect((redis as any).incr).toHaveBeenCalledWith('notification-flows:test-whatsapp:7:2026-12-08');
    expect((redis as any).expire).toHaveBeenCalledTimes(1);
  });

  it('sin Redis cuenta en memoria y un día nuevo empieza de cero', async () => {
    const down = { incr: jest.fn().mockRejectedValue(new Error('redis down')) } as never;
    const memory = new Map<string, number>();
    for (let i = 0; i < WHATSAPP_TEST_DAILY_LIMIT; i++) {
      await acquireDailyWhatsappTest(down, memory, logger, 7, DAY);
    }
    expect(await acquireDailyWhatsappTest(down, memory, logger, 7, DAY)).toBe(false);
    expect(await acquireDailyWhatsappTest(down, memory, logger, 7, DAY + 24 * 60 * 60 * 1000)).toBe(true);
    expect(memory.size).toBe(1);
  });
});
