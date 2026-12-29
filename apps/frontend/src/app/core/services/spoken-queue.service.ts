import { Injectable, inject } from '@angular/core';
import { BrowserSpeechService, type BrowserSpeakResult } from './browser-speech.service';
import { NotificationSoundPlayerService } from './notification-sound-player.service';

export type SpokenOwner = 'kitchen' | 'payments' | 'vex';

export interface SpokenItem {
  text: string;
  voiceURI: string | null;
  rate: number;
  /** 0-100. */
  volume: number;
  /** Suena justo antes de la voz, dentro del mismo turno. */
  before?: () => Promise<void>;
  /** Al llegar su turno, ¿ya no vale la pena decirlo? */
  expired?: () => boolean;
}

export type SpokenOutcome =
  | 'spoken'
  | 'expired'
  | Extract<BrowserSpeakResult, { ok: false }>['reason'];

/** Reintentos si otro módulo corta la voz del equipo a mitad de una frase. */
const MAX_CANCEL_RETRIES = 2;
const RETRY_DELAY_MS = 300;
/** Cuánto se espera a que termine una lectura que no pide turno (probar la voz). */
const MAX_WAIT_FOR_OTHERS_MS = 15_000;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * QUI-1465 — una sola fila para todo lo que esta pantalla dice en voz alta
 * (cocina, pagos y Vex): cada uno espera su turno y ninguno corta a otro. Vex
 * pide turno por frase, así que un anuncio entra entre dos y Vex sigue después.
 */
@Injectable({ providedIn: 'root' })
export class SpokenQueueService {
  private readonly speech = inject(BrowserSpeechService);
  private readonly sounds = inject(NotificationSoundPlayerService);

  private current: SpokenOwner | null = null;
  private readonly waiting: Array<{ owner: SpokenOwner; start: () => void }> = [];

  /** Quién habla ahora: nadie debe callar un anuncio que no es suyo. */
  owner(): SpokenOwner | null {
    return this.current;
  }

  /** Corre `task` cuando terminen los anteriores, en orden de llegada. */
  async turn<T>(owner: SpokenOwner, task: () => Promise<T>): Promise<T> {
    if (this.current === null) this.current = owner;
    else await new Promise<void>((start) => this.waiting.push({ owner, start }));
    try {
      return await task();
    } finally {
      // El turno pasa directo al siguiente: nadie se cuela en medio.
      const next = this.waiting.shift();
      this.current = next?.owner ?? null;
      next?.start();
    }
  }

  /** Dice una frase con la voz del equipo cuando le toque. Nunca lanza. */
  say(owner: SpokenOwner, item: SpokenItem): Promise<SpokenOutcome> {
    return this.turn(owner, async () => {
      await this.waitForOthers();
      if (item.expired?.()) return 'expired';
      this.sounds.holdForVoice(true);
      try {
        await item.before?.();
        for (let retries = 0; ; retries++) {
          const result = await this.speech.speak(item.text, {
            voiceURI: item.voiceURI,
            rate: item.rate,
            volume: item.volume / 100,
          });
          if (result.ok) return 'spoken';
          if (result.reason !== 'cancelled' || retries >= MAX_CANCEL_RETRIES) return result.reason;
          await pause(RETRY_DELAY_MS);
          await this.waitForOthers();
        }
      } catch {
        return 'error';
      } finally {
        this.sounds.holdForVoice(false);
      }
    });
  }

  private async waitForOthers(): Promise<void> {
    const until = Date.now() + MAX_WAIT_FOR_OTHERS_MS;
    while (this.speech.isSpeaking() && Date.now() < until) await pause(RETRY_DELAY_MS);
  }
}
