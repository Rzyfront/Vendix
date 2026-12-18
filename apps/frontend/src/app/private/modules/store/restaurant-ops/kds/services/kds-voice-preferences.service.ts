import { Injectable, signal } from '@angular/core';
import { KDS_VOICE_KINDS, type KdsVoiceKind } from '../utils/kds-voice-phrases.util';

/** Lo que marca quien está frente a la pantalla viene apagado. */
const DEFAULT_KINDS: readonly KdsVoiceKind[] = ['new', 'ready', 'cancelled', 'delayed', 'expired'];
const DEFAULT_VOLUME = 80;

/**
 * QUI-1272 — preferencias de voz de ESTA pantalla: encendida, qué se anuncia y
 * volumen. Viven en `localStorage`, como `KdsDisplayService`. El interruptor de
 * la tienda (`restaurant.kds_voice_enabled`) es aparte y lo valida el servidor.
 */
@Injectable({ providedIn: 'root' })
export class KdsVoicePreferencesService {
  static readonly STORAGE_KEY = 'vendix:kds-voice/v1';

  private readonly _enabled = signal(false);
  private readonly _kinds = signal<ReadonlySet<KdsVoiceKind>>(new Set(DEFAULT_KINDS));
  private readonly _volume = signal(DEFAULT_VOLUME);

  readonly enabled = this._enabled.asReadonly();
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

  toggleKind(kind: KdsVoiceKind): void {
    const next = new Set(this._kinds());
    if (!next.delete(kind)) next.add(kind);
    this._kinds.set(next);
    this.persist();
  }

  setVolume(volume: number): void {
    if (!Number.isFinite(volume)) return;
    this._volume.set(Math.max(0, Math.min(100, Math.round(volume))));
    this.persist();
  }

  private restore(): void {
    try {
      const raw = localStorage.getItem(KdsVoicePreferencesService.STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as { enabled?: unknown; kinds?: unknown; volume?: unknown };
      this._enabled.set(saved.enabled === true);
      const kinds = saved.kinds;
      if (Array.isArray(kinds)) {
        this._kinds.set(new Set(KDS_VOICE_KINDS.filter((kind) => kinds.includes(kind))));
      }
      if (typeof saved.volume === 'number' && saved.volume >= 0 && saved.volume <= 100) {
        this._volume.set(saved.volume);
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
          kinds: [...this._kinds()],
          volume: this._volume(),
        }),
      );
    } catch {
      // Storage lleno o bloqueado: la preferencia vale hasta cerrar la pantalla.
    }
  }
}
