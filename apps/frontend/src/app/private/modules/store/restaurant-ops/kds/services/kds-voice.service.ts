import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, computed, inject, linkedSignal, signal } from '@angular/core';
import { firstValueFrom, timeout, type Subscription } from 'rxjs';
import { environment } from '../../../../../../../environments/environment';
import { BrowserSpeechService } from '../../../../../../core/services/browser-speech.service';
import { NotificationSoundPlayerService } from '../../../../../../core/services/notification-sound-player.service';
import { SpokenQueueService } from '../../../../../../core/services/spoken-queue.service';
import {
  NO_SPANISH_VOICE_MESSAGE,
  UNSUPPORTED_BROWSER_SPEECH_MESSAGE,
  type ActiveVoiceSource,
  type VoiceReadoutMode,
} from '../../../../../../core/services/voice-readout.types';
import { StoreVoiceModeService } from '../../../../../../core/services/store-voice-mode.service';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { ERROR_MESSAGES } from '../../../../../../core/utils/error-messages';
import type { KdsClosedTicketRef, KitchenTicket } from '../interfaces';
import {
  expiredPhrase,
  ticketPhrase,
  type KdsVoiceKind,
} from '../utils/kds-voice-phrases.util';
import type { KdsDeliverableTypes } from '../utils/kds-deliverable-types';
import { isCooking, KdsVoiceTracker, type KdsVoiceEvent } from '../utils/kds-voice-tracker.util';
import { KdsVoicePlayerService } from './kds-voice-player.service';
import { KdsVoicePreferencesService } from './kds-voice-preferences.service';

/** Lo que el tablero está mostrando en este instante. */
export interface KdsVoiceView {
  stationId: number | null;
  snapshotVersion: number;
  tickets: KitchenTicket[];
  /** Cerrados del día que ya no están en memoria: se conocen, pero no se anuncian. */
  closed?: ReadonlyMap<number, KdsClosedTicketRef>;
  businessDate: string;
  now: number;
  available: boolean;
  /** QUI-1458 — «Entregas automáticas» encendida en la tienda. */
  autoDelivery?: boolean;
  /** QUI-1505 — qué pedidos entrega la cocina: si no es ella, la voz dice quién. */
  deliverableTypes?: KdsDeliverableTypes;
}

export interface KdsVoiceNotice {
  /** `blocked`: se arregla con un toque en esta pantalla. `info`: aviso de cambio automático de voz. */
  kind: 'blocked' | 'problem' | 'info';
  message: string;
}

interface Announcement {
  kind: KdsVoiceKind;
  ticketId: number | null;
  phrase: string;
  /** En `auto`, un aviso que ya falló en Vendix y quedó retenido sale por equipo al retomar. */
  forceDevice?: boolean;
  /** Reintentos hechos tras un `cancelled` disparado por otro consumidor del navegador. */
  cancelRetries?: number;
}

/** Cómo terminó una lectura con la voz del equipo. */
type DeviceOutcome = 'spoken' | 'blocked' | 'cancelled' | 'failed';
type SayOutcome = 'done' | 'blocked' | 'blocked_device' | 'cancelled';

/** Máximo de reintentos si otro módulo detiene `BrowserSpeechService` a mitad de una frase. */
const MAX_CANCEL_RETRIES = 2;
const CANCEL_RETRY_DELAY_MS = 300;

/** Una frase que no llegó en este tiempo se salta; las demás siguen. */
const REQUEST_TIMEOUT_MS = 15_000;
/** Frases guardadas en esta pantalla, para no volver a pedirlas. */
const MAX_CACHED_PHRASES = 100;
/** Avisos que se guardan con el sonido bloqueado: los últimos, no todo lo perdido. */
const MAX_HELD = 3;
const TEST_PHRASE = 'Nuevo pedido para Andrea: una hamburguesa BBQ';

/** Sin remedio por ahora para voz Vendix: las frases en espera tampoco podrían generarse. */
const STOP_CODES = new Set([
  'KDS_VOICE_DISABLED',
  'KDS_VOICE_NOT_IN_PLAN',
  'KDS_VOICE_QUOTA_EXHAUSTED',
]);

/** En modo automático, estos códigos pasan a la voz del equipo para el resto de la sesión. */
const AUTO_PERSISTENT_FALLBACK_CODES = new Set([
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
 * QUI-1272 / QUI-1298 — voz del tablero de cocina: deduce los cambios, los
 * pone en fila y los dice de a uno.
 *
 * Tres modos por pantalla:
 * - `device` (por defecto en pantallas nuevas): voz gratuita del navegador/equipo;
 *   nunca llama a `POST /store/kds/voice` y funciona sin saldo de IA.
 * - `vendix`: voz con IA del servidor, con caché local por frase.
 * - `auto`: intenta voz Vendix y, si se acaba el saldo de IA o falla, anuncia ese
 *   mismo aviso una sola vez con la voz del equipo e indica cuál está sonando.
 *
 * Separación clave (QUI-1298): `available` solo refleja si la tienda quiere voz
 * en su KDS (`restaurant.kds_voice_enabled`), nunca si hay saldo de IA.
 */
@Injectable({ providedIn: 'root' })
export class KdsVoiceService {
  private readonly http = inject(HttpClient);
  private readonly player = inject(KdsVoicePlayerService);
  private readonly browserSpeech = inject(BrowserSpeechService);
  private readonly sounds = inject(NotificationSoundPlayerService);
  /** La fila compartida con los demás anuncios de esta pantalla (pagos). */
  private readonly spoken = inject(SpokenQueueService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly preferences = inject(KdsVoicePreferencesService);
  private readonly storeVoice = inject(StoreVoiceModeService);

  private readonly tracker = new KdsVoiceTracker();
  private deliverableTypes?: KdsDeliverableTypes;
  private readonly phrases = new Map<string, ArrayBuffer>();
  private queue: Announcement[] = [];
  private current: Announcement | null = null;
  private speaking = false;
  /** La fila quedó esperando un toque que desbloquee el sonido. */
  private held = false;
  /** En modo `auto`, la sesión ya cayó a la voz del equipo por saldo/plan. */
  private autoFallbackActive = false;
  /** Lo último que mostró el tablero: decide qué avisos retenidos siguen en pie. */
  private tickets: KitchenTicket[] = [];
  private switchRead: Subscription | null = null;
  private stationId: number | null = null;
  private versionAtEntry = 0;
  private stopWaitingForTouch: (() => void) | null = null;
  private retryCancelTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Interruptor de la tienda («la tienda quiere voz en su KDS»). Independiente
   * del plan y del saldo de IA. La cocina física no usa este tablero.
   */
  private readonly storeSwitch = linkedSignal(() => {
    const restaurant = this.settings.settings()?.restaurant;
    return restaurant?.kds_voice_enabled === true && restaurant.kitchen_mode !== 'physical';
  });
  readonly available = this.storeSwitch.asReadonly();
  readonly enabled = computed(() => this.available() && this.preferences.enabled());

  /** Sigue a la voz elegida, aunque la cambie la tienda; el respaldo automático la corrige. */
  private readonly _activeSource = linkedSignal<ActiveVoiceSource>(() =>
    this.preferences.mode() === 'device' ? 'device' : 'vendix',
  );
  readonly activeSource = this._activeSource.asReadonly();

  private readonly _notice = signal<KdsVoiceNotice | null>(null);
  readonly notice = this._notice.asReadonly();
  private readonly _testing = signal(false);
  readonly testing = this._testing.asReadonly();

  /** El tablero se abrió. Lo que traiga su primera foto nueva no se anuncia. */
  enter(snapshotVersion: number): void {
    this.versionAtEntry = snapshotVersion;
    this.tracker.reset();
    this.autoFallbackActive = false;
    this._activeSource.set(this.preferences.mode() === 'device' ? 'device' : 'vendix');
    this._notice.set(null);
    if (this.enabled()) void this.ensureSound();
    this.readSwitch();
  }

  /** El tablero se cerró: se calla y olvida los audios (llevan nombres). */
  leave(): void {
    this.switchRead?.unsubscribe();
    this.silence();
    this.player.release();
    this.tickets = [];
    this.tracker.reset();
    this.phrases.clear();
    this.autoFallbackActive = false;
  }

  /** Encender o apagar la voz de esta pantalla. Llamar desde el toque del botón. */
  setEnabled(enabled: boolean): void {
    this.preferences.setEnabled(enabled);
    this._notice.set(null);
    if (enabled) {
      this.browserSpeech.unlock();
      void this.ensureSound();
    } else {
      this.silence();
    }
  }

  /** Cambia el modo de voz de esta pantalla y reinicia avisos de respaldo. */
  setMode(mode: VoiceReadoutMode): void {
    this.browserSpeech.unlock();
    this.preferences.setMode(mode);
    this.restartSource();
  }

  /** Vuelve a la voz de la tienda, con los avisos de respaldo en limpio. */
  useStoreMode(): void {
    this.browserSpeech.unlock();
    this.preferences.useStoreMode();
    this.restartSource();
  }

  private restartSource(): void {
    this.autoFallbackActive = false;
    this._activeSource.set(this.preferences.mode() === 'device' ? 'device' : 'vendix');
    this._notice.set(null);
  }

  observe(view: KdsVoiceView): void {
    this.tickets = view.tickets;
    this.deliverableTypes = view.deliverableTypes;
    if (view.stationId !== this.stationId || !view.available) {
      this.stationId = view.stationId;
      this.tracker.reset();
      this.dropQueue();
      this.stopPlayback();
    }
    if (!view.available || view.stationId == null || view.snapshotVersion <= this.versionAtEntry) {
      return;
    }
    // Con la voz apagada se sigue el estado igual: al encenderla no hay atrasos.
    const events = this.tracker.sync(
      view.tickets,
      view.businessDate,
      view.now,
      view.closed,
      view.autoDelivery,
    );
    if (events.length && this.enabled()) this.announce(events);
  }

  /** «Probar voz» con el modo y la voz seleccionados ahora mismo. Llamar desde el toque del botón. */
  async test(): Promise<void> {
    if (this._testing()) return;
    this._testing.set(true);
    this._notice.set(null);
    this.browserSpeech.unlock();
    try {
      if (await this.ensureSound()) {
        await this.say({ kind: 'new', ticketId: null, phrase: TEST_PHRASE });
      }
    } finally {
      this._testing.set(false);
    }
  }

  /**
   * Lee el interruptor y la voz de la tienda al entrar al tablero.
   * Si el modo es «este equipo» no se toca ningún endpoint de síntesis; este
   * GET solo consulta los ajustes de la tienda (no depende del plan ni del cupo).
   */
  private readSwitch(): void {
    this.switchRead?.unsubscribe();
    this.switchRead = this.http
      .get<{ data: { enabled: boolean; mode?: VoiceReadoutMode } }>(`${environment.apiUrl}/store/kds/voice/status`)
      .subscribe({
        next: (response) => {
          this.storeVoice.sync(response?.data?.mode);
          const enabled = response?.data?.enabled;
          if (typeof enabled !== 'boolean' || enabled === this.available()) return;
          this.storeSwitch.set(enabled);
          if (!enabled) this.silence();
          else if (this.enabled()) void this.ensureSound();
        },
        error: () => undefined,
      });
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
        this.queue.push({ kind, ticketId: ticket.id, phrase: ticketPhrase(kind, ticket, this.deliverableTypes) });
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
          this.held = true;
          this.queue = this.stillTrue().slice(-MAX_HELD);
          break;
        }
        if (this.held) {
          this.held = false;
          this.queue = this.stillTrue();
        }
        const item = this.takeNext();
        if (!item) break;
        this.current = item;
        const outcome = await this.say(item, () => this.current === item);
        // Sin un toque en la pantalla el aviso vuelve a la fila: la próxima
        // vuelta lo retiene con los demás hasta el toque.
        if (outcome === 'blocked' && this.current === item) {
          this.queue.unshift(item);
        } else if (outcome === 'blocked_device' && this.current === item) {
          // Modo `auto` tras fallo pasajero de Vendix y sonido bloqueado: se
          // retiene para salir por la voz del equipo en cuanto haya un toque,
          // sin volver a pedir Vendix en bucle.
          this.queue.unshift({ ...item, forceDevice: true });
          this.held = true;
          this.queue = this.stillTrue().slice(-MAX_HELD);
          break;
        } else if (
          outcome === 'cancelled' &&
          this.current === item &&
          (item.cancelRetries ?? 0) < MAX_CANCEL_RETRIES
        ) {
          // Otro consumidor (ej. Vexi) detuvo `BrowserSpeechService`: se
          // reencola este aviso para no perderlo.
          const retried: Announcement = {
            ...item,
            cancelRetries: (item.cancelRetries ?? 0) + 1,
          };
          this.queue.unshift(retried);
          if (this.browserSpeech.isSpeaking?.()) {
            this.scheduleCancelRetry();
            break;
          }
        }
      }
    } finally {
      this.current = null;
      this.speaking = false;
    }
  }

  /**
   * De los avisos retenidos, los que siguen siendo ciertos: el ticket sigue en el
   * tablero, vale uno solo por ticket (el último) y los platos son los de ahora.
   * Los que cambiaron de estado ya los quitó `forgetOlder`.
   */
  private stillTrue(): Announcement[] {
    const visible = new Map(this.tickets.map((ticket) => [ticket.id, ticket]));
    return this.queue.flatMap((item, index) => {
      if (item.ticketId == null) return [item];
      const ticket = visible.get(item.ticketId);
      const repeated = this.queue.some((i, at) => at > index && i.ticketId === item.ticketId);
      if (!ticket || repeated) return [];
      return [
        item.kind === 'expired'
          ? item
          : { ...item, phrase: ticketPhrase(item.kind, ticket, this.deliverableTypes) },
      ];
    });
  }

  /** Nuevos y demorados primero; el resto en orden de llegada. */
  private takeNext(): Announcement | undefined {
    const urgent = this.queue.findIndex((i) => i.kind === 'new' || i.kind === 'delayed');
    return this.queue.splice(Math.max(urgent, 0), 1)[0];
  }

  /**
   * Reproduce una frase según el modo configurado. Nunca lanza.
   * `isCurrent` descarta la frase que envejeció mientras llegaba.
   */
  private async say(
    item: Announcement,
    isCurrent: () => boolean = () => true,
  ): Promise<SayOutcome> {
    const phrase = item.phrase;
    const mode = this.preferences.mode();

    if (
      item.forceDevice ||
      mode === 'device' ||
      (mode === 'auto' && this.autoFallbackActive)
    ) {
      this._activeSource.set('device');
      const outcome = await this.sayWithDevice(
        phrase,
        isCurrent,
        mode === 'device',
      );
      if (outcome === 'blocked') return 'blocked';
      if (outcome === 'cancelled') return 'cancelled';
      return 'done';
    }

    try {
      const audio = this.phrases.get(phrase) ?? (await this.request(phrase));
      if (!isCurrent()) return 'done';
      this._activeSource.set('vendix');
      this._notice.set(null);
      // Los sonidos de notificación callan solo mientras la voz suena: si la
      // frase tarda o falla, la pantalla conserva su campana.
      await this.spoken.turn('kitchen', async () => {
        // Pudo envejecer mientras esperaba que otro anuncio terminara.
        if (!isCurrent()) return;
        this.sounds.holdForVoice(true);
        try {
          await this.player.play(audio, this.preferences.volume());
        } finally {
          this.sounds.holdForVoice(false);
        }
      });
      return 'done';
    } catch (error) {
      if (!isCurrent()) return 'done';
      const body = error instanceof HttpErrorResponse ? error.error : null;
      const code: string = body?.error_code ?? '';

      if (mode === 'auto' && code !== 'KDS_VOICE_DISABLED') {
        const outcome = await this.fallbackToDevice(phrase, code, isCurrent);
        if (outcome === 'blocked') {
          return this.autoFallbackActive ? 'blocked' : 'blocked_device';
        }
        if (outcome === 'cancelled') {
          item.forceDevice = true;
          return 'cancelled';
        }
        return 'done';
      }

      if (STOP_CODES.has(code)) this.queue = [];
      this._notice.set({
        kind: 'problem',
        message: ERROR_MESSAGES[STOP_CODES.has(code) ? code : 'KDS_VOICE_UNAVAILABLE'],
      });
      return 'done';
    }
  }

  /**
   * Modo automático (QUI-1298): la voz Vendix falló o se agotó. Pasa a la voz
   * del equipo, lee este mismo aviso una sola vez y deja visible cuál se usa.
   */
  private async fallbackToDevice(
    phrase: string,
    code: string,
    isCurrent: () => boolean,
  ): Promise<DeviceOutcome> {
    if (AUTO_PERSISTENT_FALLBACK_CODES.has(code)) {
      this.autoFallbackActive = true;
    }
    this._activeSource.set('device');

    const fallbackMessage =
      code === 'KDS_VOICE_QUOTA_EXHAUSTED'
        ? 'Tu tienda se quedó sin saldo de IA; anunciando con la voz del dispositivo.'
        : code === 'KDS_VOICE_NOT_IN_PLAN'
          ? 'Tu plan no incluye la Voz de Vendix; anunciando con la voz del dispositivo.'
          : 'No se pudo usar la Voz de Vendix; anunciando con la voz del dispositivo.';

    const outcome = await this.sayWithDevice(phrase, isCurrent, false);
    if (outcome === 'spoken' && isCurrent()) {
      this._notice.set({ kind: 'info', message: fallbackMessage });
    }
    return outcome;
  }

  /** Espera su turno en la fila compartida: nunca corta otro anuncio. */
  private sayWithDevice(
    phrase: string,
    isCurrent: () => boolean,
    clearNoticeOnSuccess: boolean,
  ): Promise<DeviceOutcome> {
    return this.spoken.turn('kitchen', () => this.speakOnDevice(phrase, isCurrent, clearNoticeOnSuccess));
  }

  private async speakOnDevice(
    phrase: string,
    isCurrent: () => boolean,
    clearNoticeOnSuccess: boolean,
  ): Promise<DeviceOutcome> {
    if (!isCurrent()) return 'failed';
    this.sounds.holdForVoice(true);
    try {
      const result = await this.browserSpeech.speak(phrase, {
        voiceURI: this.preferences.voiceURI(),
        rate: this.preferences.rate(),
        volume: this.preferences.volume() / 100,
      });
      if (!isCurrent()) return 'failed';
      if (result.ok) {
        if (clearNoticeOnSuccess) this._notice.set(null);
        return 'spoken';
      }
      if (result.reason === 'blocked') {
        // Sin un toque en la pantalla (Chrome `not-allowed`, iPad): igual que
        // la voz Vendix bloqueada.
        this._notice.set(BLOCKED_NOTICE);
        this.waitForTouch();
        return 'blocked';
      }
      if (result.reason === 'cancelled') {
        return 'cancelled';
      }
      if (result.reason === 'no_spanish_voice') {
        this.queue = [];
        this._notice.set({ kind: 'problem', message: NO_SPANISH_VOICE_MESSAGE });
      } else if (result.reason === 'unsupported') {
        this.queue = [];
        this._notice.set({ kind: 'problem', message: UNSUPPORTED_BROWSER_SPEECH_MESSAGE });
      } else if (result.reason !== 'empty') {
        this._notice.set({
          kind: 'problem',
          message: 'No se pudo reproducir la voz del dispositivo. El tablero sigue funcionando.',
        });
      }
      return 'failed';
    } finally {
      this.sounds.holdForVoice(false);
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

  /**
   * Comprueba que el canal de reproducción elegido pueda sonar.
   * En modo «este equipo» usa `BrowserSpeechService` y no exige Web Audio.
   */
  private async ensureSound(): Promise<boolean> {
    const mode = this.preferences.mode();
    if (this.usesDeviceRoute()) return this.ensureDeviceSound();

    if (!this.player.isSupported()) {
      if (mode === 'auto' && this.browserSpeech.supported()) {
        this.autoFallbackActive = true;
        this._activeSource.set('device');
        return this.ensureDeviceSound();
      }
      this._notice.set(UNSUPPORTED_NOTICE);
      return false;
    }
    const ready = await this.player.unlock();
    // El modo pudo pasar a la voz del equipo mientras se desbloqueaba el audio
    // de Vendix: manda la voz del equipo, no este resultado viejo.
    if (this.usesDeviceRoute()) return this.ensureDeviceSound();
    if (ready) {
      this.soundUnblocked();
      return true;
    }
    this._notice.set(BLOCKED_NOTICE);
    this.waitForTouch();
    return false;
  }

  /** Los avisos salen ahora por la voz del equipo (modo equipo o respaldo automático). */
  private usesDeviceRoute(): boolean {
    const mode = this.preferences.mode();
    return mode === 'device' || (mode === 'auto' && this.autoFallbackActive);
  }

  /**
   * Voz del equipo: además de soporte y voces en español, necesita que la
   * página haya recibido un toque (Chrome lo exige; iPad calla sin avisar).
   * Sin él, se trata como el sonido bloqueado de la voz Vendix.
   */
  private ensureDeviceSound(): boolean {
    if (!this.browserSpeech.supported()) {
      this._notice.set({ kind: 'problem', message: UNSUPPORTED_BROWSER_SPEECH_MESSAGE });
      return false;
    }
    if (this.browserSpeech.voicesLoaded() && !this.browserSpeech.hasSpanishVoices()) {
      this._notice.set({ kind: 'problem', message: NO_SPANISH_VOICE_MESSAGE });
      return false;
    }
    if (this.browserSpeech.needsUserGesture()) {
      this._notice.set(BLOCKED_NOTICE);
      this.waitForTouch();
      return false;
    }
    this.soundUnblocked();
    return true;
  }

  private soundUnblocked(): void {
    if (this._notice()?.kind === 'blocked') this._notice.set(null);
    this.stopWaitingForTouch?.();
  }

  private waitForTouch(): void {
    if (this.stopWaitingForTouch) return;
    const onTouch = async () => {
      this.browserSpeech.unlock();
      if (await this.ensureSound()) void this.speakQueue();
    };
    document.addEventListener('click', onTouch, true);
    this.stopWaitingForTouch = () => {
      document.removeEventListener('click', onTouch, true);
      this.stopWaitingForTouch = null;
    };
  }

  private scheduleCancelRetry(): void {
    this.clearCancelRetry();
    this.retryCancelTimer = setTimeout(() => {
      this.retryCancelTimer = null;
      void this.speakQueue();
    }, CANCEL_RETRY_DELAY_MS);
  }

  private clearCancelRetry(): void {
    if (this.retryCancelTimer !== null) {
      clearTimeout(this.retryCancelTimer);
      this.retryCancelTimer = null;
    }
  }

  private dropQueue(): void {
    this.clearCancelRetry();
    this.queue = [];
    this.current = null;
    this.held = false;
  }

  private stopPlayback(): void {
    this.player.stop();
    // El anuncio de un pago o lo que lee Vex no es de la cocina: termina de sonar.
    const speaker = this.spoken.owner();
    if (!speaker || speaker === 'kitchen') this.browserSpeech.stop();
  }

  private silence(): void {
    this.dropQueue();
    this.stopPlayback();
    this.sounds.holdForVoice(false);
    this.stopWaitingForTouch?.();
  }
}
