import { Injectable, signal } from '@angular/core';
import {
  DEFAULT_DEVICE_VOICE_RATE,
  DEFAULT_VOICE_VOLUME,
  clampVoiceRate,
  clampVoiceVolume,
} from '../voice-readout.types';

export interface PaymentVoicePreferences {
  enabled: boolean;
  /** Televisor o tableta de la barra: dice los pagos de toda la tienda. */
  announceAll: boolean;
  voiceURI: string | null;
  rate: number;
  /** 0-100. */
  volume: number;
}

const FACTORY: Readonly<PaymentVoicePreferences> = {
  enabled: true,
  announceAll: false,
  voiceURI: null,
  rate: DEFAULT_DEVICE_VOICE_RATE,
  volume: DEFAULT_VOICE_VOLUME,
};

const STORAGE_KEY = 'vendix:payment-voice/v1';

function restore(): PaymentVoicePreferences {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<PaymentVoicePreferences>;
    return {
      enabled: saved.enabled !== false,
      announceAll: saved.announceAll === true,
      voiceURI: typeof saved.voiceURI === 'string' && saved.voiceURI ? saved.voiceURI : null,
      rate: clampVoiceRate(saved.rate ?? FACTORY.rate),
      volume: clampVoiceVolume(saved.volume ?? FACTORY.volume),
    };
  } catch {
    return { ...FACTORY };
  }
}

/** QUI-1465 — cómo suenan los pagos en ESTE equipo. La tienda decide aparte si se anuncian. */
@Injectable({ providedIn: 'root' })
export class PaymentVoicePreferencesService {
  private readonly state = signal(restore());
  readonly current = this.state.asReadonly();

  constructor() {
    // Otra pestaña del mismo equipo cambió los ajustes.
    if (typeof window === 'undefined') return;
    window.addEventListener('storage', ({ key }) => {
      if (key === STORAGE_KEY || key === null) this.state.set(restore());
    });
  }

  update(change: Partial<PaymentVoicePreferences>): void {
    const next = { ...this.state(), ...change };
    next.rate = clampVoiceRate(next.rate);
    next.volume = clampVoiceVolume(next.volume);
    this.state.set(next);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Almacenamiento bloqueado: vale hasta cerrar la página.
    }
  }
}
