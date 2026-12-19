import { Injectable, effect, inject, signal, untracked } from '@angular/core';
import { AuthFacade } from '../store/auth/auth.facade';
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
 * QUI-1298 — preferencia de voz de lectura para Vex, Vexi en el panel y todo
 * módulo futuro del panel que hable.
 *
 * Se guarda por usuario y por equipo en `localStorage`, porque las voces
 * instaladas cambian según el dispositivo. Por defecto usa **Voz Vendix**.
 * No aplica a Vexi de la tienda en línea ni al dictado (STT).
 */
@Injectable({ providedIn: 'root' })
export class PanelVoicePreferencesService {
  static readonly STORAGE_PREFIX = 'vendix:panel-voice/v1';

  private readonly authFacade = inject(AuthFacade, { optional: true });

  private readonly _mode = signal<VoiceReadoutMode>('vendix');
  private readonly _voiceURI = signal<string | null>(null);
  private readonly _rate = signal<number>(DEFAULT_DEVICE_VOICE_RATE);
  private readonly _volume = signal<number>(DEFAULT_VOICE_VOLUME);
  private readonly _activeSource = signal<ActiveVoiceSource>('vendix');
  private readonly _fallbackNotice = signal<string | null>(null);

  readonly mode = this._mode.asReadonly();
  readonly voiceURI = this._voiceURI.asReadonly();
  readonly rate = this._rate.asReadonly();
  /** 0-100. */
  readonly volume = this._volume.asReadonly();
  /** Voz que sonó o está sonando actualmente (útil en modo automático). */
  readonly activeSource = this._activeSource.asReadonly();
  /** Motivo del último cambio automático de voz, si ocurrió. */
  readonly fallbackNotice = this._fallbackNotice.asReadonly();

  private currentUserKey: string | null = null;

  constructor() {
    this.loadForUser(this.resolveUserKey());
    if (this.authFacade?.user) {
      effect(() => {
        const user = this.authFacade?.user?.();
        const key = this.storageKeyFor(user?.id ?? null);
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
      mode: this._mode(),
      voiceURI: this._voiceURI(),
      rate: this._rate(),
      volume: this._volume(),
    };
  }

  setMode(mode: VoiceReadoutMode): void {
    this._mode.set(mode);
    this._activeSource.set(mode === 'device' ? 'device' : 'vendix');
    this._fallbackNotice.set(null);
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

  /**
   * Registra que en modo automático se pasó a la voz de este equipo.
   * Devuelve `false` si ese mismo aviso ya se dio desde el último cambio de
   * voz: quien lo llama no lo repite en cada turno.
   */
  markFallbackToDevice(notice: string): boolean {
    const isNew = this._activeSource() !== 'device' || this._fallbackNotice() !== notice;
    this._activeSource.set('device');
    this._fallbackNotice.set(notice);
    return isNew;
  }

  /** Restablece la fuente activa según el modo elegido. */
  resetActiveSource(): void {
    this._activeSource.set(this._mode() === 'device' ? 'device' : 'vendix');
    this._fallbackNotice.set(null);
  }

  private resolveUserKey(): string {
    const userId = this.authFacade?.user?.()?.id ?? null;
    return this.storageKeyFor(userId);
  }

  private storageKeyFor(userId: string | number | null): string {
    const clean =
      userId !== null && userId !== undefined && String(userId).trim() !== ''
        ? `u:${String(userId).trim()}`
        : 'anon';
    return `${PanelVoicePreferencesService.STORAGE_PREFIX}:${clean}`;
  }

  private loadForUser(key: string): void {
    this.currentUserKey = key;
    this._mode.set('vendix');
    this._voiceURI.set(null);
    this._rate.set(DEFAULT_DEVICE_VOICE_RATE);
    this._volume.set(DEFAULT_VOICE_VOLUME);
    this._activeSource.set('vendix');
    this._fallbackNotice.set(null);

    try {
      const raw = localStorage.getItem(key);
      if (!raw) return;
      const saved = JSON.parse(raw) as Partial<Record<keyof VoiceReadoutPrefs, unknown>>;
      if (isVoiceReadoutMode(saved.mode)) {
        this._mode.set(saved.mode);
        this._activeSource.set(saved.mode === 'device' ? 'device' : 'vendix');
      }
      if (typeof saved.voiceURI === 'string' && saved.voiceURI.trim()) {
        this._voiceURI.set(saved.voiceURI.trim());
      }
      if (typeof saved.rate === 'number') {
        this._rate.set(clampVoiceRate(saved.rate));
      }
      if (typeof saved.volume === 'number') {
        this._volume.set(clampVoiceVolume(saved.volume));
      }
    } catch {
      // Storage bloqueado o JSON corrupto: quedan los valores por defecto.
    }
  }

  private persist(): void {
    const key = this.currentUserKey ?? this.resolveUserKey();
    try {
      localStorage.setItem(key, JSON.stringify(this.snapshot()));
    } catch {
      // Storage lleno o bloqueado: la preferencia sigue vigente en esta sesión.
    }
  }
}
