import type { Logger } from '@nestjs/common';
import {
  NOTIFICATION_TEST_COOLDOWN_MS,
  acquireNotificationTestSlot,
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

  it('sin Redis respeta la espera en memoria', async () => {
    const memory = new Map<string, number>();
    expect(await acquireNotificationTestSlot(down, memory, logger, 'k', 0)).toBe(true);
    expect(await acquireNotificationTestSlot(down, memory, logger, 'k', NOTIFICATION_TEST_COOLDOWN_MS - 1)).toBe(false);
    expect(await acquireNotificationTestSlot(down, memory, logger, 'k', NOTIFICATION_TEST_COOLDOWN_MS)).toBe(true);
  });

  // r3 H17: the fallback map never grows without bound.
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
