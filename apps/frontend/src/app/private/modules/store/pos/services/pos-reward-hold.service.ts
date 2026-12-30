import { Injectable, computed, signal } from '@angular/core';

/**
 * QUI-1492 — avisa al carrito que el premio de fidelidad todavía se está poniendo.
 * Aparte, porque la venta de fidelidad ya depende del carrito.
 */
@Injectable({ providedIn: 'root' })
export class PosRewardHoldService {
  private readonly source = signal<() => boolean>(() => false);
  /** `true`: el total de la pantalla aún no descuenta el premio; no se cobra. */
  readonly pending = computed(() => this.source()());

  watch(pending: () => boolean): void {
    this.source.set(pending);
  }
}
