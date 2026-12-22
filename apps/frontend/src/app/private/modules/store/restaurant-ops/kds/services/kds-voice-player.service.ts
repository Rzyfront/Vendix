import { Injectable } from '@angular/core';

/** Espera por `resume()`: sin un toque previo, Chrome lo deja pendiente para siempre. */
const RESUME_WAIT_MS = 400;
/** Margen sobre la duración del audio antes de dar por terminada una frase. */
const END_MARGIN_MS = 1_500;

/**
 * Reproductor de la voz del KDS sobre Web Audio. No usa `<audio>` por dos
 * razones: en iPad su volumen es de solo lectura, y `AudioContext.state` dice si
 * el navegador tiene el sonido bloqueado ANTES de pedir (y pagar) una frase.
 */
@Injectable({ providedIn: 'root' })
export class KdsVoicePlayerService {
  private context: AudioContext | null = null;
  private source: AudioBufferSourceNode | null = null;
  /** Cambia con cada `play`/`stop`: lo que se estaba decodificando ya no suena. */
  private turn = 0;

  isSupported(): boolean {
    return typeof AudioContext !== 'undefined';
  }

  /**
   * ¿Puede sonar? Intenta reanudar; dentro de un toque del usuario esto es lo
   * que desbloquea el sonido, así que el contexto se crea antes de cualquier
   * espera.
   */
  async unlock(): Promise<boolean> {
    if (!this.isSupported()) return false;
    const context = (this.context ??= new AudioContext());
    if (context.state !== 'running') {
      await Promise.race([
        context.resume().catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, RESUME_WAIT_MS)),
      ]);
    }
    return (context.state as string) === 'running';
  }

  /** Reproduce hasta el final. `volume` en 0-100. */
  async play(audio: ArrayBuffer, volume: number): Promise<void> {
    const context = this.context;
    if (!context) return;
    this.stop();
    const turn = this.turn;
    // `decodeAudioData` se queda con el buffer que recibe: se le da una copia.
    const buffer = await context.decodeAudioData(audio.slice(0));
    if (turn !== this.turn) return;
    const gain = context.createGain();
    gain.gain.value = Math.max(0, Math.min(1, volume / 100));
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(gain).connect(context.destination);
    this.source = source;

    await new Promise<void>((resolve) => {
      // Si el sistema pausa el audio, `ended` no llega: la fila no debe trabarse
      // ni el resto de la frase sonar después, encima de otra.
      const watchdog = setTimeout(() => {
        source.disconnect();
        resolve();
      }, buffer.duration * 1000 + END_MARGIN_MS);
      source.onended = () => {
        clearTimeout(watchdog);
        resolve();
      };
      source.start();
    });
    if (this.source === source) this.source = null;
  }

  /**
   * Al salir del tablero deja de ocupar el audio del equipo. Se suspende en vez
   * de cerrarse: uno nuevo volvería a pedir un toque en iPad al regresar.
   */
  release(): void {
    this.stop();
    void this.context?.suspend().catch(() => undefined);
  }

  stop(): void {
    this.turn++;
    try {
      this.source?.stop();
    } catch {
      // Aún no había empezado.
    }
    this.source = null;
  }
}
