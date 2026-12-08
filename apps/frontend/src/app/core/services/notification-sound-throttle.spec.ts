import { NotificationSoundThrottle } from './notification-sound-throttle';

/** QUI-1196 r2 H12: the 30 s anti-spam window is per sound, not global. */
describe('NotificationSoundThrottle', () => {
  it('a burst of the same sound rings once every 30 s, as before', () => {
    const throttle = new NotificationSoundThrottle(30_000);
    expect(throttle.take('bell', 0)).toBe(true);
    expect(throttle.take('bell', 10_000)).toBe(false);
    expect(throttle.take('bell', 30_000)).toBe(true);
  });

  it('another flow sound inside the window still rings', () => {
    const throttle = new NotificationSoundThrottle(30_000);
    expect(throttle.take('new-order', 0)).toBe(true);
    expect(throttle.take('waiter-call', 5_000)).toBe(true);
    expect(throttle.take('new-order', 6_000)).toBe(false);
  });
});
