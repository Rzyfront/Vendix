import { Injectable, signal } from '@angular/core';
import {
  DEFAULT_DEVICE_VOICE_RATE,
  DEFAULT_VOICE_VOLUME,
  clampVoiceRate,
  clampVoiceVolume,
  isVoiceReadoutMode,
  type VoiceReadoutMode,
} from '../../../../../../core/services/voice-readout.types';
import { KDS_VOICE_KINDS, type KdsVoiceKind } from '../utils/kds-voice-phrases.util';

/** Lo que marca quien está frente a la pantalla viene apagado. */
const DEFAULT_KINDS: readonly KdsVoiceKind[] = ['new', 'ready', 'cancelled', 'delayed', 'expired'];
/** QUI-1298 — pantalla nueva de cocina arranca en «Voz de este equipo». */
const DEFAULT_KDS_MODE: VoiceReadoutMode = 'device';

/**
 * QUI-1272 / QUI-1298 — preferencias de voz de ESTA pantalla: encendida, modo
 * (`vendix` | `device` | `auto`), voz del equipo, velocidad, qué se anuncia y
 * volumen. Viven en `localStorage`, como `KdsDisplayService`. El interruptor de
 * la tienda (`restaurant.kds_voice_enabled`) es aparte.
 *
 * Regla de compatibilidad (QUI-1298):
 * - Pantalla nueva: modo `'device'` (voz de este equipo).
 * - Pantalla con preferencia previa guardada SIN `mode` y `enabled: true`:
 *   conserva `'vendix'` hasta que la persona lo cambie.
 */
@Injectable({ providedIn: 'root' })
export class KdsVoicePreferencesService {
  static readonly STORAGE_KEY = 'vendix:kds-voice/v1';

  private readonly _enabled = signal(false);
  private readonly _kinds = signal<ReadonlySet<KdsVoiceKind>>(new Set(DEFAULT_KINDS));
  private readonly _mode = signal<VoiceReadoutMode>(DEFAULT_KDS_MODE);
  private readonly _voiceURI = signal<string | null>(null);
  private readonly _rate = signal<number>(DEFAULT_DEVICE_VOICE_RATE);
  private readonly _volume = signal<number>(DEFAULT_VOICE_VOLUME);

  readonly enabled = this._enabled.asReadonly();
  readonly mode = this._mode.asReadonly();
  readonly voiceURI = this._voiceURI.asReadonly();
  readonly rate = this._rate.asReadonly();
  /** 0-100. */
  readonly volume = this._volume.asReadonly();

  constructor() {
    this.restore();
  }

  announces(kind: KdsVoiceKind): boolean {
    return this._kinds().has(kind);
  }

  setEnabled(enabled: boolean): void {
    this._enabled.set(enabled);
    this.persist();
  }

  setMode(mode: VoiceReadoutMode): void {
    this._mode.set(mode);
    this.persist();
  }

  setVoiceURI(voiceURI: string | null): void {
    const clean = typeof voiceURI === 'string' && voiceURI.trim() ? voiceURI.trim() : null;
    this._voiceURI.set(clean);
    this.persist();
  }

  setRate(rate: number): void {
    this._rate.set(clampVoiceRate(rate));
    this.persist();
  }

  toggleKind(kind: KdsVoiceKind): void {
    const next = new Set(this._kinds());
    if (!next.delete(kind)) next.add(kind);
    this._kinds.set(next);
    this.persist();
  }

  setVolume(volume: number): void {
    if (!Number.isFinite(volume)) return;
    this._volume.set(clampVoiceVolume(volume));
    this.persist();
  }

  private restore(): void {
    try {
      const raw = localStorage.getItem(KdsVoicePreferencesService.STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as {
        enabled?: unknown;
        kinds?: unknown;
        mode?: unknown;
        voiceURI?: unknown;
        rate?: unknown;
        volume?: unknown;
      };
      const wasEnabled = saved.enabled === true;
      this._enabled.set(wasEnabled);

      if (isVoiceReadoutMode(saved.mode)) {
        this._mode.set(saved.mode);
      } else {
        // Preferencia guardada antes de QUI-1298: quien ya tenía voz encendida
        // conserva Voz Vendix; quien no, usa voz de este equipo.
        this._mode.set(wasEnabled ? 'vendix' : DEFAULT_KDS_MODE);
      }

      if (typeof saved.voiceURI === 'string' && saved.voiceURI.trim()) {
        this._voiceURI.set(saved.voiceURI.trim());
      }
      if (typeof saved.rate === 'number') {
        this._rate.set(clampVoiceRate(saved.rate));
      }

      const kinds = saved.kinds;
      if (Array.isArray(kinds)) {
        this._kinds.set(new Set(KDS_VOICE_KINDS.filter((kind) => kinds.includes(kind))));
      }
      if (typeof saved.volume === 'number' && saved.volume >= 0 && saved.volume <= 100) {
        this._volume.set(clampVoiceVolume(saved.volume));
      }
    } catch {
      // Preferencias corruptas o storage bloqueado: quedan los valores por defecto.
    }
  }

  private persist(): void {
    try {
      localStorage.setItem(
        KdsVoicePreferencesService.STORAGE_KEY,
        JSON.stringify({
          enabled: this._enabled(),
          mode: this._mode(),
          voiceURI: this._voiceURI(),
          rate: this._rate(),
          kinds: [...this._kinds()],
          volume: this._volume(),
        }),
      );
    } catch {
      // Storage lleno o bloqueado: la preferencia vale hasta cerrar la pantalla.
    }
  }
}
