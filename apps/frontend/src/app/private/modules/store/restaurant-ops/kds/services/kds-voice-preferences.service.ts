import { Injectable, computed, inject, signal } from '@angular/core';
import { StoreVoiceModeService } from '../../../../../../core/services/store-voice-mode.service';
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

/**
 * QUI-1272 / QUI-1298 — preferencias de voz de ESTA pantalla: encendida, modo
 * (`vendix` | `device` | `auto`), voz del equipo, velocidad, qué se anuncia y
 * volumen. Viven en `localStorage`, como `KdsDisplayService`. El interruptor de
 * la tienda (`restaurant.kds_voice_enabled`) es aparte.
 *
 * Sin elegir, la pantalla usa la voz de la tienda, que empieza en la del
 * dispositivo. Al pasar de la versión 1 (QUI-1466), «auto» se conserva porque
 * alguien la eligió. «device» pudo ser elegida o la de fábrica: se conserva
 * también, para que ninguna pantalla empiece a gastar sola; volver a la de la
 * tienda es un toque. La de Vendix pudo ser heredada: pasa a la del dispositivo
 * y se avisa una vez (`moved`), con la opción de volver.
 */
@Injectable({ providedIn: 'root' })
export class KdsVoicePreferencesService {
  static readonly STORAGE_KEY = 'vendix:kds-voice/v2';
  static readonly LEGACY_STORAGE_KEY = 'vendix:kds-voice/v1';

  readonly storeMode = inject(StoreVoiceModeService).mode;

  private readonly _enabled = signal(false);
  private readonly _kinds = signal<ReadonlySet<KdsVoiceKind>>(new Set(DEFAULT_KINDS));
  /** `null` = la de la tienda. */
  private readonly _ownMode = signal<VoiceReadoutMode | null>(null);
  private readonly _moved = signal(false);
  private readonly _voiceURI = signal<string | null>(null);
  private readonly _rate = signal<number>(DEFAULT_DEVICE_VOICE_RATE);
  private readonly _volume = signal<number>(DEFAULT_VOICE_VOLUME);

  readonly enabled = this._enabled.asReadonly();
  readonly mode = computed<VoiceReadoutMode>(() => this._ownMode() ?? this.storeMode());
  /** Esta pantalla no eligió voz: usa la de la tienda. */
  readonly inherited = computed(() => this._ownMode() === null);
  /** Falta avisar que la voz pasó a ser la del dispositivo. */
  readonly moved = computed(() => this._moved() && this.mode() === 'device');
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
    this._ownMode.set(mode);
    this._moved.set(false);
    this.persist();
  }

  /** Vuelve a la voz de la tienda. */
  useStoreMode(): void {
    this._ownMode.set(null);
    this.persist();
  }

  /** «Entendido»: el aviso del cambio de voz no se repite. */
  acknowledgeMove(): void {
    this._moved.set(false);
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
      const current = localStorage.getItem(KdsVoicePreferencesService.STORAGE_KEY);
      const raw = current ?? localStorage.getItem(KdsVoicePreferencesService.LEGACY_STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as {
        enabled?: unknown;
        kinds?: unknown;
        mode?: unknown;
        moved?: unknown;
        voiceURI?: unknown;
        rate?: unknown;
        volume?: unknown;
      };
      const wasEnabled = saved.enabled === true;
      this._enabled.set(wasEnabled);

      if (isVoiceReadoutMode(saved.mode) && (current || saved.mode !== 'vendix')) {
        this._ownMode.set(saved.mode);
      }
      // En la versión 1, encendida y sin modo guardado, también sonaba Vendix.
      const spokeVendix = saved.mode === 'vendix' || (wasEnabled && !isVoiceReadoutMode(saved.mode));
      this._moved.set(current ? saved.moved === true : spokeVendix);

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
          mode: this._ownMode(),
          moved: this._moved(),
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
