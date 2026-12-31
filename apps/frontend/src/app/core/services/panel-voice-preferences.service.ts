import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { AuthFacade } from '../store/auth/auth.facade';
import { StoreVoiceModeService } from './store-voice-mode.service';
import { isVoiceSensitivity, type VoiceSensitivity } from './voice-activity-detector';
import {
  DEFAULT_DEVICE_VOICE_RATE,
  DEFAULT_VOICE_VOLUME,
  clampVoiceRate,
  clampVoiceVolume,
  isVoiceReadoutMode,
  type ActiveVoiceSource,
  type VoiceReadoutMode,
  type VoiceReadoutPrefs,
} from './voice-readout.types';

/**
 * Desde este día la voz empieza en la del dispositivo (QUI-1466). Quien creó su
 * usuario después nunca oyó la de Vendix sin activarla: no hay cambio que avisar.
 * Hora de Colombia. Al unir, poner el día real de la publicación.
 */
const DEVICE_VOICE_SINCE = Date.parse('2026-12-30T00:00:00-05:00');

type SavedPrefs = Partial<Record<keyof VoiceReadoutPrefs | 'moved' | 'cues' | 'sensitivity', unknown>>;

/**
 * QUI-1298 / QUI-1466 — preferencia de voz de lectura para Vex, Vexi en el
 * panel y todo módulo futuro del panel que hable.
 *
 * Se guarda por usuario y por equipo en `localStorage`, porque las voces
 * instaladas cambian según el dispositivo. Mientras este equipo no elija la
 * suya usa la de la tienda, que empieza en **Voz del dispositivo**.
 * No aplica a Vexi de la tienda en línea ni al dictado (STT).
 *
 * La versión 1 empezaba en Voz de Vendix y guardaba el modo aunque solo se
 * moviera el volumen. Por eso «device» y «auto» sí fueron elegidos y se
 * conservan; «vendix» pudo ser heredado: pasa a la del dispositivo y se avisa
 * una vez (`moved`), con la opción de volver.
 */
@Injectable({ providedIn: 'root' })
export class PanelVoicePreferencesService {
  static readonly STORAGE_PREFIX = 'vendix:panel-voice/v2';
  static readonly LEGACY_STORAGE_PREFIX = 'vendix:panel-voice/v1';

  private readonly authFacade = inject(AuthFacade, { optional: true });
  readonly storeMode = inject(StoreVoiceModeService).mode;

  /** `null` = la de la tienda. */
  private readonly _ownMode = signal<VoiceReadoutMode | null>(null);
  private readonly _voiceURI = signal<string | null>(null);
  private readonly _rate = signal<number>(DEFAULT_DEVICE_VOICE_RATE);
  private readonly _volume = signal<number>(DEFAULT_VOICE_VOLUME);
  private readonly _cues = signal(true);
  private readonly _sensitivity = signal<VoiceSensitivity>('normal');
  private readonly _fallbackNotice = signal<string | null>(null);
  private readonly _moved = signal(false);

  readonly mode = computed<VoiceReadoutMode>(() => this._ownMode() ?? this.storeMode());
  /** Este equipo no eligió voz: usa la de la tienda. */
  readonly inherited = computed(() => this._ownMode() === null);
  readonly voiceURI = this._voiceURI.asReadonly();
  readonly rate = this._rate.asReadonly();
  /** 0-100. */
  readonly volume = this._volume.asReadonly();
  /** Sonido y vibración al empezar y al terminar de hablarle a Vex (QUI-1539). */
  readonly cues = this._cues.asReadonly();
  /** Qué tan fuerte hay que hablar en el modo en vivo de Vex (QUI-1540). */
  readonly sensitivity = this._sensitivity.asReadonly();
  /** Voz que sonó o está sonando actualmente (útil en modo automático). */
  readonly activeSource = computed<ActiveVoiceSource>(() =>
    this.mode() === 'device' || this._fallbackNotice() !== null ? 'device' : 'vendix',
  );
  /** Motivo del último cambio automático de voz, si ocurrió. */
  readonly fallbackNotice = this._fallbackNotice.asReadonly();
  /** Falta avisar que la voz pasó a ser la del dispositivo. */
  readonly moved = computed(() => this._moved() && this.mode() === 'device');

  private currentUserKey: string | null = null;

  constructor() {
    this.loadForUser(this.resolveUserKey());
    if (this.authFacade?.user) {
      effect(() => {
        const user = this.authFacade?.user?.();
        const key = this.userKeyFor(user?.id ?? null);
        untracked(() => {
          if (key !== this.currentUserKey) {
            this.loadForUser(key);
          }
        });
      });
    }
  }

  snapshot(): VoiceReadoutPrefs {
    return {
      mode: this.mode(),
      voiceURI: this._voiceURI(),
      rate: this._rate(),
      volume: this._volume(),
    };
  }

  /** La persona eligió la voz de este equipo. */
  setMode(mode: VoiceReadoutMode): void {
    this._ownMode.set(mode);
    this._fallbackNotice.set(null);
    this._moved.set(false);
    this.persist();
  }

  /** Vuelve a la voz de la tienda. */
  useStoreMode(): void {
    this._ownMode.set(null);
    this._fallbackNotice.set(null);
    this.persist();
  }

  /** El aviso del cambio de voz ya se dio: no se repite. */
  acknowledgeMove(): void {
    if (!this._moved()) return;
    this._moved.set(false);
    this.persist();
  }

  setVoiceURI(voiceURI: string | null): void {
    const normalized = typeof voiceURI === 'string' && voiceURI.trim() ? voiceURI.trim() : null;
    this._voiceURI.set(normalized);
    this.persist();
  }

  setRate(rate: number): void {
    this._rate.set(clampVoiceRate(rate));
    this.persist();
  }

  setVolume(volume: number): void {
    this._volume.set(clampVoiceVolume(volume));
    this.persist();
  }

  setCues(enabled: boolean): void {
    this._cues.set(enabled);
    this.persist();
  }

  setSensitivity(sensitivity: VoiceSensitivity): void {
    this._sensitivity.set(sensitivity);
    this.persist();
  }

  /**
   * Registra que en modo automático se pasó a la voz del dispositivo.
   * Devuelve `false` si ese mismo aviso ya se dio desde el último cambio de
   * voz: quien lo llama no lo repite en cada turno.
   */
  markFallbackToDevice(notice: string): boolean {
    const isNew = this._fallbackNotice() !== notice;
    this._fallbackNotice.set(notice);
    return isNew;
  }

  /** Restablece la fuente activa según el modo elegido. */
  resetActiveSource(): void {
    this._fallbackNotice.set(null);
  }

  private resolveUserKey(): string {
    return this.userKeyFor(this.authFacade?.user?.()?.id ?? null);
  }

  private userKeyFor(userId: string | number | null): string {
    const clean = String(userId ?? '').trim();
    return clean ? `u:${clean}` : 'anon';
  }

  private loadForUser(key: string): void {
    this.currentUserKey = key;
    this._ownMode.set(null);
    this._voiceURI.set(null);
    this._rate.set(DEFAULT_DEVICE_VOICE_RATE);
    this._volume.set(DEFAULT_VOICE_VOLUME);
    this._cues.set(true);
    this._sensitivity.set('normal');
    this._fallbackNotice.set(null);
    this._moved.set(false);

    const saved = this.read(PanelVoicePreferencesService.STORAGE_PREFIX, key);
    const legacy = saved ? null : this.read(PanelVoicePreferencesService.LEGACY_STORAGE_PREFIX, key);
    const prefs = saved ?? legacy;
    if (isVoiceReadoutMode(prefs?.mode) && (saved || prefs.mode !== 'vendix')) {
      this._ownMode.set(prefs.mode);
    }
    // Sin nada guardado también sonaba la de Vendix: se avisa igual, una vez, a
    // quien ya usaba Vendix antes del cambio.
    this._moved.set(
      saved ? saved.moved === true : this._ownMode() === null && (legacy !== null || this.isEarlierUser()),
    );
    if (!prefs) return;
    this._cues.set(prefs.cues !== false);
    if (isVoiceSensitivity(prefs.sensitivity)) this._sensitivity.set(prefs.sensitivity);
    if (typeof prefs.voiceURI === 'string' && prefs.voiceURI.trim()) {
      this._voiceURI.set(prefs.voiceURI.trim());
    }
    if (typeof prefs.rate === 'number') {
      this._rate.set(clampVoiceRate(prefs.rate));
    }
    if (typeof prefs.volume === 'number') {
      this._volume.set(clampVoiceVolume(prefs.volume));
    }
  }

  private isEarlierUser(): boolean {
    const user = this.authFacade?.user?.() as { created_at?: string | null } | null | undefined;
    return Date.parse(user?.created_at ?? '') < DEVICE_VOICE_SINCE;
  }

  private read(prefix: string, key: string): SavedPrefs | null {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(`${prefix}:${key}`) ?? 'null');
      return saved && typeof saved === 'object' ? (saved as SavedPrefs) : null;
    } catch {
      // Storage bloqueado o JSON corrupto: quedan los valores por defecto.
      return null;
    }
  }

  private persist(): void {
    const key = this.currentUserKey ?? this.resolveUserKey();
    try {
      localStorage.setItem(
        `${PanelVoicePreferencesService.STORAGE_PREFIX}:${key}`,
        JSON.stringify({
          ...this.snapshot(),
          mode: this._ownMode(),
          moved: this._moved(),
          cues: this._cues(),
          sensitivity: this._sensitivity(),
        }),
      );
    } catch {
      // Storage lleno o bloqueado: la preferencia sigue vigente en esta sesión.
    }
  }
}
