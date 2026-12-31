import { Injectable, inject } from '@angular/core';
import { PanelVoicePreferencesService } from './panel-voice-preferences.service';

/** `start`: ya se puede hablar. `end`: se terminó de grabar. */
export type VoiceCue = 'start' | 'end';

const NOTE_SECONDS = 0.09;
/** Sube al empezar, baja al terminar: se distinguen sin mirar la pantalla. */
const NOTES: Record<VoiceCue, readonly [number, number]> = {
  start: [660, 990],
  end: [740, 494],
};
const VIBRATION: Record<VoiceCue, number | number[]> = {
  start: 40,
  end: [30, 60, 30],
};

/**
 * QUI-1539 · Aviso corto (sonido y vibración) al hablarle a Vex. Lo genera el
 * navegador: no descarga nada. Se apaga en la ventana de voz de Vex.
 */
@Injectable({ providedIn: 'root' })
export class VoiceCueService {
  private readonly prefs = inject(PanelVoicePreferencesService);
  private context: AudioContext | null = null;

  /** Llamar dentro del toque: el iPhone solo permite el sonido desde ahí. */
  unlock(): void {
    if (!this.prefs.cues() || typeof AudioContext === 'undefined') return;
    try {
      this.context ??= new AudioContext();
      void this.context.resume().catch(() => undefined);
    } catch {
      // Sin audio en este equipo: queda el indicador en pantalla.
    }
  }

  play(cue: VoiceCue): void {
    if (!this.prefs.cues()) return;
    this.vibrate(VIBRATION[cue]);
    const context = this.context;
    const loud = (this.prefs.volume() / 100) * 0.25;
    if (!context || context.state !== 'running' || loud <= 0) return;
    NOTES[cue].forEach((frequency, index) => {
      const start = context.currentTime + index * NOTE_SECONDS;
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(loud, start);
      gain.gain.exponentialRampToValueAtTime(0.001, start + NOTE_SECONDS);
      oscillator.connect(gain).connect(context.destination);
      oscillator.start(start);
      oscillator.stop(start + NOTE_SECONDS);
    });
  }

  private vibrate(pattern: number | number[]): void {
    try {
      navigator.vibrate?.(pattern);
    } catch {
      // El iPhone y varios computadores no vibran.
    }
  }
}
