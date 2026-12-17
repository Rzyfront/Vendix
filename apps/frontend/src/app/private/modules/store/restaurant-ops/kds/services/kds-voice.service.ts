import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom, timeout } from 'rxjs';
import { environment } from '../../../../../../../environments/environment';
import { NotificationSoundPlayerService } from '../../../../../../core/services/notification-sound-player.service';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { ERROR_MESSAGES } from '../../../../../../core/utils/error-messages';
import type { KitchenTicket } from '../interfaces';
import {
  expiredPhrase,
  ticketPhrase,
  type KdsVoiceKind,
} from '../utils/kds-voice-phrases.util';
import { isCooking, KdsVoiceTracker, type KdsVoiceEvent } from '../utils/kds-voice-tracker.util';
import { KdsVoicePlayerService } from './kds-voice-player.service';
import { KdsVoicePreferencesService } from './kds-voice-preferences.service';

/** Lo que el tablero está mostrando en este instante. */
export interface KdsVoiceView {
  stationId: number | null;
  snapshotVersion: number;
  tickets: KitchenTicket[];
  businessDate: string;
  now: number;
  available: boolean;
}

export interface KdsVoiceNotice {
  /** `blocked`: se arregla con un toque en esta pantalla. */
  kind: 'blocked' | 'problem';
  message: string;
}

interface Announcement {
  kind: KdsVoiceKind;
  ticketId: number | null;
  phrase: string;
}

/** Una frase que no llegó en este tiempo se salta; las demás siguen. */
const REQUEST_TIMEOUT_MS = 15_000;
/** Frases guardadas en esta pantalla, para no volver a pedirlas. */
const MAX_CACHED_PHRASES = 100;
const TEST_PHRASE = 'Así suena la voz de la cocina';

/** Sin remedio por ahora: las frases en espera tampoco podrían generarse. */
const STOP_CODES = new Set([
  'KDS_VOICE_DISABLED',
  'KDS_VOICE_NOT_IN_PLAN',
  'KDS_VOICE_QUOTA_EXHAUSTED',
]);

const BLOCKED_NOTICE: KdsVoiceNotice = {
  kind: 'blocked',
  message: 'El navegador tiene bloqueado el sonido. Toca la pantalla para activarlo.',
};
const UNSUPPORTED_NOTICE: KdsVoiceNotice = {
  kind: 'problem',
  message: 'Este navegador no puede reproducir la voz. El tablero sigue funcionando.',
};

/**
 * QUI-1272 — voz del tablero de cocina: deduce los cambios, los pone en fila y
 * los dice de a uno. El audio lo genera el servidor con la IA del sistema; aquí
 * se pide solo cuando a la frase le llega el turno, para no gastar cupo en un
 * aviso que otro cambio dejó viejo. Ningún fallo sale de este servicio: a lo
 * sumo deja un `notice`.
 */
@Injectable({ providedIn: 'root' })
export class KdsVoiceService {
  private readonly http = inject(HttpClient);
  private readonly player = inject(KdsVoicePlayerService);
  private readonly sounds = inject(NotificationSoundPlayerService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly preferences = inject(KdsVoicePreferencesService);

  private readonly tracker = new KdsVoiceTracker();
  private readonly phrases = new Map<string, ArrayBuffer>();
  private queue: Announcement[] = [];
  private current: Announcement | null = null;
  private speaking = false;
  private stationId: number | null = null;
  private versionAtEntry = 0;
  private stopWaitingForTouch: (() => void) | null = null;

  /** Interruptor de la tienda. La cocina física no usa este tablero. */
  readonly available = computed(() => {
    const restaurant = this.settings.settings()?.restaurant;
    return restaurant?.kds_voice_enabled === true && restaurant.kitchen_mode !== 'physical';
  });
  readonly enabled = computed(() => this.available() && this.preferences.enabled());

  private readonly _notice = signal<KdsVoiceNotice | null>(null);
  readonly notice = this._notice.asReadonly();
  private readonly _testing = signal(false);
  readonly testing = this._testing.asReadonly();

  /** El tablero se abrió. Lo que traiga su primera foto nueva no se anuncia. */
  enter(snapshotVersion: number): void {
    this.versionAtEntry = snapshotVersion;
    this.tracker.reset();
    this._notice.set(null);
    if (this.enabled()) void this.ensureSound();
  }

  /** El tablero se cerró: se calla y olvida los audios (llevan nombres). */
  leave(): void {
    this.silence();
    this.tracker.reset();
    this.phrases.clear();
  }

  /** Encender o apagar la voz de esta pantalla. Llamar desde el toque del botón. */
  setEnabled(enabled: boolean): void {
    this.preferences.setEnabled(enabled);
    this._notice.set(null);
    if (enabled) void this.ensureSound();
    else this.silence();
  }

  observe(view: KdsVoiceView): void {
    if (view.stationId !== this.stationId || !view.available) {
      this.stationId = view.stationId;
      this.tracker.reset();
      this.dropQueue();
      this.player.stop();
    }
    if (!view.available || view.stationId == null || view.snapshotVersion <= this.versionAtEntry) {
      return;
    }
    // Con la voz apagada se sigue el estado igual: al encenderla no hay atrasos.
    const events = this.tracker.sync(view.tickets, view.businessDate, view.now);
    if (events.length && this.enabled()) this.announce(events);
  }

  /** «Probar voz». Llamar desde el toque del botón. */
  async test(): Promise<void> {
    if (this._testing()) return;
    this._testing.set(true);
    this._notice.set(null);
    try {
      if (await this.ensureSound()) await this.say(TEST_PHRASE);
    } finally {
      this._testing.set(false);
    }
  }

  private announce(events: KdsVoiceEvent[]): void {
    for (const event of events) {
      if (event.kind === 'expired') {
        if (this.preferences.announces('expired')) {
          this.queue.push({ kind: 'expired', ticketId: null, phrase: expiredPhrase(event.count) });
        }
        continue;
      }
      const { kind, ticket } = event;
      if (kind !== 'delayed') this.forgetOlder(ticket);
      if (this.preferences.announces(kind)) {
        this.queue.push({ kind, ticketId: ticket.id, phrase: ticketPhrase(kind, ticket) });
      }
    }
    void this.speakQueue();
  }

  /**
   * El ticket cambió antes de su turno: solo vale el último estado. El
   * «Demorado» en espera sigue siendo cierto mientras no salga de preparación.
   */
  private forgetOlder(ticket: KitchenTicket): void {
    const isOld = (item: Announcement) =>
      item.ticketId === ticket.id && !(item.kind === 'delayed' && isCooking(ticket.status));
    this.queue = this.queue.filter((item) => !isOld(item));
    if (this.current && isOld(this.current)) this.current = null;
  }

  private async speakQueue(): Promise<void> {
    if (this.speaking) return;
    this.speaking = true;
    try {
      while (this.queue.length) {
        if (!(await this.ensureSound())) {
          this.queue = [];
          break;
        }
        const item = this.takeNext();
        if (!item) break;
        this.current = item;
        await this.say(item.phrase, () => this.current === item);
      }
    } finally {
      this.current = null;
      this.speaking = false;
    }
  }

  /** Nuevos y demorados primero; el resto en orden de llegada. */
  private takeNext(): Announcement | undefined {
    const urgent = this.queue.findIndex((i) => i.kind === 'new' || i.kind === 'delayed');
    return this.queue.splice(Math.max(urgent, 0), 1)[0];
  }

  /** Nunca lanza. `isCurrent` descarta la frase que envejeció mientras llegaba. */
  private async say(phrase: string, isCurrent: () => boolean = () => true): Promise<void> {
    try {
      const audio = this.phrases.get(phrase) ?? (await this.request(phrase));
      if (!isCurrent()) return;
      this._notice.set(null);
      // Los sonidos de notificación callan solo mientras la voz suena: si la
      // frase tarda o falla, la pantalla conserva su campana.
      this.sounds.holdForVoice(true);
      try {
        await this.player.play(audio, this.preferences.volume());
      } finally {
        this.sounds.holdForVoice(false);
      }
    } catch (error) {
      const body = error instanceof HttpErrorResponse ? error.error : null;
      const code: string = body?.error_code ?? '';
      if (STOP_CODES.has(code)) this.queue = [];
      this._notice.set({
        kind: 'problem',
        message: ERROR_MESSAGES[STOP_CODES.has(code) ? code : 'KDS_VOICE_UNAVAILABLE'],
      });
    }
  }

  private async request(phrase: string): Promise<ArrayBuffer> {
    const response = await firstValueFrom(
      this.http
        .post<{ data: { audioBase64: string } }>(`${environment.apiUrl}/store/kds/voice`, {
          text: phrase,
        })
        .pipe(timeout(REQUEST_TIMEOUT_MS)),
    );
    const bytes = Uint8Array.from(atob(response.data.audioBase64), (c) => c.charCodeAt(0));
    if (this.phrases.size >= MAX_CACHED_PHRASES) {
      this.phrases.delete(this.phrases.keys().next().value as string);
    }
    this.phrases.set(phrase, bytes.buffer);
    return bytes.buffer;
  }

  /** Comprueba el sonido y, si está bloqueado, avisa y espera el próximo toque. */
  private async ensureSound(): Promise<boolean> {
    if (!this.player.isSupported()) {
      this._notice.set(UNSUPPORTED_NOTICE);
      return false;
    }
    const ready = await this.player.unlock();
    if (ready) {
      if (this._notice()?.kind === 'blocked') this._notice.set(null);
      this.stopWaitingForTouch?.();
      return true;
    }
    this._notice.set(BLOCKED_NOTICE);
    this.waitForTouch();
    return false;
  }

  private waitForTouch(): void {
    if (this.stopWaitingForTouch) return;
    const onTouch = () => void this.ensureSound();
    document.addEventListener('click', onTouch, true);
    this.stopWaitingForTouch = () => {
      document.removeEventListener('click', onTouch, true);
      this.stopWaitingForTouch = null;
    };
  }

  private dropQueue(): void {
    this.queue = [];
    this.current = null;
  }

  private silence(): void {
    this.dropQueue();
    this.player.stop();
    this.sounds.holdForVoice(false);
    this.stopWaitingForTouch?.();
  }
}
