/** Anti-spam window of one sound (live notices). */
export const NOTIFICATION_SOUND_THROTTLE_MS = 30_000;

/**
 * Anti-spam per sound (QUI-1196 r2 H12): a burst of the SAME sound rings once
 * every 30 s, as before, but a notice with another sound (another flow) is
 * not silenced by it. Notices inside the window are not queued.
 */
export class NotificationSoundThrottle {
  private readonly lastPlayedAt = new Map<string, number>();

  constructor(private readonly windowMs = NOTIFICATION_SOUND_THROTTLE_MS) {}

  /** True (and remembered) when `soundId` may ring at `now`. */
  take(soundId: string, now: number): boolean {
    const last = this.lastPlayedAt.get(soundId);
    if (last !== undefined && now - last < this.windowMs) return false;
    this.lastPlayedAt.set(soundId, now);
    return true;
  }
}
