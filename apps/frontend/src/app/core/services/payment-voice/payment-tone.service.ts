import { Injectable } from '@angular/core';
import type { PaymentVoiceTone } from './payment-voice.types';

const NOTE_SECONDS = 0.16;
/** Dos notas: suben si el pago entró, bajan si hay que revisarlo. */
const NOTES: Record<PaymentVoiceTone, readonly [number, number]> = {
  confirmed: [880, 1318.5],
  review: [440, 330],
};

/** QUI-1465 — tono corto antes de la voz. Lo genera el navegador: no descarga nada. */
@Injectable({ providedIn: 'root' })
export class PaymentToneService {
  private context: AudioContext | null = null;

  /** Llamar dentro de un toque: el iPad solo permite el sonido desde ahí. */
  unlock(): void {
    if (typeof AudioContext === 'undefined') return;
    try {
      this.context ??= new AudioContext();
      void this.context.resume().catch(() => undefined);
    } catch {
      // Sin audio en este equipo: queda el texto en pantalla.
    }
  }

  /** Espera a que termine. Sin permiso de sonido, sigue de largo. */
  async play(tone: PaymentVoiceTone, volume: number): Promise<void> {
    if (!this.context) this.unlock();
    const context = this.context;
    if (!context) return;
    if (context.state !== 'running') {
      await Promise.race([context.resume().catch(() => undefined), pause(400)]);
      if ((context.state as string) !== 'running') return;
    }
    const loud = Math.max(0, Math.min(1, volume / 100)) * 0.5;
    if (!loud) return;
    NOTES[tone].forEach((frequency, index) => {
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
    await pause(NOTE_SECONDS * 2_000 + 60);
  }
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
