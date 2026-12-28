import { Injectable } from '@angular/core';
import { NotificationSoundThrottle } from './notification-sound-throttle';

@Injectable({ providedIn: 'root' })
export class NotificationSoundPlayerService {
  private cache = new Map<string, HTMLAudioElement>();
  private readonly throttle = new NotificationSoundThrottle();
  /** Safety cap: notification sounds are short and play in full; a long file stops here. */
  private readonly PREVIEW_MS = 10_000;
  private previewAudio: HTMLAudioElement | null = null;
  private previewTimer: ReturnType<typeof setTimeout> | null = null;
  /** QUI-1272: a spoken KDS announcement is on; live sounds stay silent. */
  private heldByVoice = false;

  /**
   * Preload an audio element for a given sound, keyed by id.
   * Subsequent play() calls reuse the cached instance.
   */
  preload(soundId: string, url: string): HTMLAudioElement {
    let audio = this.cache.get(soundId);
    if (!audio) {
      audio = new Audio(url);
      audio.preload = 'auto';
      this.cache.set(soundId, audio);
    }
    return audio;
  }

  /**
   * Play a cached sound at the given volume (0-100). Silently swallows
   * autoplay errors (NotAllowedError) — first user interaction unlocks audio.
   */
  async play(soundId: string, url: string, volume: number): Promise<void> {
    if (this.heldByVoice) return;
    if (!this.throttle.take(soundId, Date.now())) return;

    const audio = this.preload(soundId, url);
    audio.volume = Math.max(0, Math.min(1, volume / 100));

    try {
      audio.currentTime = 0;
      await audio.play();
    } catch {
      // Autoplay blocked or audio failed — ignore silently
    }
  }

  /**
   * While the kitchen display speaks, notification sounds neither start nor
   * keep playing on this screen: they would cover the announcement.
   */
  holdForVoice(held: boolean): void {
    this.heldByVoice = held;
    if (held) this.cache.forEach((audio) => audio.pause());
  }

  /**
   * «Escuchar» in the settings: plays `url` once at `volume` (0-100), without
   * the anti-spam window of live notifications. A new preview stops the
   * previous one; each plays to its end (at most 10 s).
   */
  preview(url: string, volume: number): void {
    this.stopPreview();
    const audio = new Audio(url);
    audio.volume = Math.max(0, Math.min(1, volume / 100));
    this.previewAudio = audio;
    audio.addEventListener('ended', () => {
      if (this.previewAudio === audio) this.stopPreview();
    });
    audio.play().catch(() => {
      // Autoplay blocked until the first interaction with the page — ignore.
    });
    this.previewTimer = setTimeout(() => this.stopPreview(), this.PREVIEW_MS);
  }

  stopPreview(): void {
    if (this.previewTimer) {
      clearTimeout(this.previewTimer);
      this.previewTimer = null;
    }
    if (this.previewAudio) {
      this.previewAudio.pause();
      this.previewAudio = null;
    }
  }

  /** Un aviso (o su prueba) está sonando ahora mismo. */
  isPlaying(): boolean {
    return [...this.cache.values(), this.previewAudio].some(
      (audio) => !!audio && !audio.paused && !audio.ended,
    );
  }

  /** Clear all cached audio elements (e.g., on logout). */
  clearCache(): void {
    this.cache.forEach((audio) => {
      audio.pause();
      audio.src = '';
    });
    this.cache.clear();
  }
}
