import { Injectable, signal } from '@angular/core';

/** Diferencias menores son demora de red, no un reloj mal puesto. */
const MIN_OFFSET_MS = 5_000;

/**
 * El único reloj del tablero: un temporizador para toda la pantalla. Lo leen
 * solo las tarjetas que cuentan (`KdsElapsedComponent`), así un segundo que
 * pasa no vuelve a dibujar el tablero.
 *
 * Marca la hora del SERVIDOR: con la tablet adelantada o atrasada, el conteo
 * no salta cuando el ticket queda listo y se muestra el tiempo guardado.
 */
@Injectable({ providedIn: 'root' })
export class KdsClockService {
  private readonly _now = signal(Date.now());
  readonly now = this._now.asReadonly();

  private offsetMs = 0;
  private handle: ReturnType<typeof setInterval> | null = null;

  start(): void {
    if (this.handle) return;
    this.tick();
    this.handle = setInterval(() => this.tick(), 1000);
  }

  stop(): void {
    if (!this.handle) return;
    clearInterval(this.handle);
    this.handle = null;
  }

  syncWithServer(serverTs: number | null | undefined): void {
    if (typeof serverTs !== 'number' || !Number.isFinite(serverTs)) return;
    const offset = serverTs - Date.now();
    this.offsetMs = Math.abs(offset) < MIN_OFFSET_MS ? 0 : offset;
    this.tick();
  }

  private tick(): void {
    this._now.set(Date.now() + this.offsetMs);
  }
}
