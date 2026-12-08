import { Injectable } from '@angular/core';

@Injectable({ providedIn: 'root' })
export class NotificationSoundPlayerService {
  private cache = new Map<string, HTMLAudioElement>();
  private lastPlayedAt = 0;
  // Anti-spam: si suena, espera 30s antes de volver a sonar.
  // Notificaciones recibidas en esa ventana NO se encolan — se dan por
  // notificadas por el sonido anterior.
  private readonly THROTTLE_MS = 30_000;
  private readonly PREVIEW_MS = 1_500;
  private previewAudio: HTMLAudioElement | null = null;
  private previewTimer: ReturnType<typeof setTimeout> | null = null;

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
    // Anti-spam: si suena, espera 30s. Notificaciones en esa ventana NO se
    // encolan — se dan por notificadas por el primer play.
    const now = Date.now();
    if (now - this.lastPlayedAt < this.THROTTLE_MS) return;
    this.lastPlayedAt = now;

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
   * «Escuchar» in the settings: plays `url` once at `volume` (0-100), without
   * the anti-spam window of live notifications. A new preview stops the
   * previous one; each stops by itself after 1.5 s.
   */
  preview(url: string, volume: number): void {
    this.stopPreview();
    const audio = new Audio(url);
    audio.volume = Math.max(0, Math.min(1, volume / 100));
    this.previewAudio = audio;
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

  /** Clear all cached audio elements (e.g., on logout). */
  clearCache(): void {
    this.cache.forEach((audio) => {
      audio.pause();
      audio.src = '';
    });
    this.cache.clear();
  }
}
