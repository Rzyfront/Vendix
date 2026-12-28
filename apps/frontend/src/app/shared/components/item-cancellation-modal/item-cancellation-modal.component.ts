import { Component, computed, effect, input, model, output, signal } from '@angular/core';

import { ModalComponent } from '../modal/modal.component';
import { ButtonComponent } from '../button/button.component';
import { ReasonChipsComponent } from '../reason-chips/reason-chips.component';
import {
  applyReason,
  CANCEL_REASON_PRESETS,
  OTHER_REASON_HINT,
  reasonNeedsDetail,
} from '../../constants/cancel-reasons.constant';
import { QuantityControlComponent } from '../quantity-control/quantity-control.component';
import { CurrencyPipe } from '../../pipes/currency/currency.pipe';
import type {
  ItemCancellationDestination,
  ItemCancellationPreview,
} from './item-cancellation-totals';

export interface ItemCancellationSubmit {
  reason: string;
  destination: ItemCancellationDestination;
  /**
   * QUI-1333 — unidades a cancelar (1…`maxQuantity`; = todas sin selector).
   * El modal siempre la emite; opcional para quien arma el submit a mano.
   */
  quantity?: number;
}

/**
 * D.4 (CP-pos-order-flows-remediation) — modal compartido "Destino del plato".
 *
 * Un solo modal para los dos carriles: detalle de orden (cancel + reversa de
 * entrega) y sesión de mesa (cancelación de la cuenta). El wrapper es dueño
 * del form (motivo + destino, `app-modal` solo cromo/visibilidad); el padre
 * ejecuta la mutación al recibir `(confirmed)` y reporta el error de red vía
 * `serverError` sin cerrar el modal.
 *
 * Accesibilidad heredada de `app-modal` (`dialog`): foco inicial al primer
 * control, trampa de foco, Escape (solo topmost), restauración del foco al
 * disparador y `z-[9999]` sobre el shell.
 */
@Component({
  selector: 'app-item-cancellation-modal',
  standalone: true,
  imports: [ModalComponent, ButtonComponent, CurrencyPipe, ReasonChipsComponent, QuantityControlComponent],
  templateUrl: './item-cancellation-modal.component.html',
})
export class ItemCancellationModalComponent {
  /** Canal único de visibilidad (NO declarar `isOpenChange` a mano). */
  readonly isOpen = model<boolean>(false);

  readonly itemName = input('');
  /**
   * false = plato sin disparo a cocina: se ocultan los radios de destino
   * (no hay insumos consumidos que desechar o reutilizar).
   */
  readonly showDestination = input(true);
  /** Pending fired tickets restore their reserved/consumed inputs automatically. */
  readonly autoRestorePending = input(false);
  readonly canReuse = input(false);
  readonly inFlight = input(false);
  readonly serverError = input<string | null>(null);
  readonly currentTotal = input(0);
  /**
   * null = carril sin datos por línea (mesa: el GET no trae
   * `order_item_taxes` ni `tip_*`, así que el espejo D.4 no puede correr
   * exacto): se muestra la nota de total actual en vez del preview.
   */
  readonly preview = input<ItemCancellationPreview | null>(null);

  /** QUI-1440 — ya se entregó: la pregunta es qué pasó con el producto, sea plato o no. */
  readonly delivered = input(false);
  /** Falta una decisión del contenido proyectado (`cancellationExtra`). */
  readonly confirmBlocked = input(false);
  readonly confirmLabel = input('Confirmar cancelación');

  /** Título del modal (los productos que no son platos usan su propio texto). */
  readonly title = input('Destino del plato');
  /**
   * QUI-1333 — unidades de la línea que se pueden elegir. 1 = sin selector
   * (flujo de siempre); más de 1 = selector de 1 a este valor con «Cancelar
   * todas», como el selector de cantidad del reembolso.
   */
  readonly maxQuantity = input(1);
  /**
   * QUI-1333 r3 — aviso de por qué no se pueden elegir unidades (promoción,
   * cupón o descuento). Con aviso, la ventana solo cancela la línea entera.
   */
  readonly partialBlockedNotice = input<string | null>(null);
  /** Unidades elegidas; el padre la lee para su preview de totales. */
  readonly quantity = model(1);
  readonly showQuantity = computed(() => this.maxQuantity() > 1);
  readonly cancelsAll = computed(() => this.quantity() >= this.maxQuantity());

  readonly confirmed = output<ItemCancellationSubmit>();

  readonly reason = signal('');
  readonly destination = signal<ItemCancellationDestination>('reuse');
  private readonly localError = signal<string | null>(null);
  readonly error = computed(() => this.localError() ?? this.serverError());

  constructor() {
    // Reset del form en cada apertura (el wrapper persiste entre usos).
    // `allowSignalWrites`: el reset NO es reactivo en loop (guardia wasOpen),
    // solo publica el estado inicial del form al abrir — precedente:
    // subscription-detail-modal, services-settings-form.
    let wasOpen = false;
    effect(
      () => {
        const open = this.isOpen();
        if (open && !wasOpen) {
          // QUI-1333 — arranca en 1 unidad: cancelar todas es una decisión
          // explícita («Cancelar todas»).
          this.quantity.set(1);
          this.reason.set('');
          this.destination.set(this.canReuse() ? 'reuse' : 'waste');
          this.localError.set(null);
        }
        wasOpen = open;
      },
      { allowSignalWrites: true },
    );
  }

  /** Espejo del handler que usaba order-details: en vuelo se ignora el cierre. */
  onInnerOpenChange(open: boolean): void {
    if (!open && !this.inFlight()) this.isOpen.set(false);
  }

  /** QUI-1333 — selector de cantidad: siempre entre 1 y `maxQuantity`. */
  setQuantity(value: number): void {
    const max = Math.max(1, this.maxQuantity());
    const n = Math.floor(Number(value));
    this.quantity.set(Number.isFinite(n) ? Math.min(max, Math.max(1, n)) : 1);
  }

  cancelAllUnits(): void {
    if (this.inFlight()) return;
    this.quantity.set(Math.max(1, this.maxQuantity()));
  }

  close(): void {
    if (this.inFlight()) return;
    this.isOpen.set(false);
  }

  pickReason(reason: string): void {
    this.reason.set(applyReason(this.reason(), reason, CANCEL_REASON_PRESETS));
    this.localError.set(null);
  }

  onConfirm(): void {
    if (this.inFlight() || this.confirmBlocked()) return;
    const reason = this.reason().trim();
    if (reason.length < 3 || reason.length > 500) {
      this.localError.set('El motivo debe tener entre 3 y 500 caracteres.');
      return;
    }
    if (reasonNeedsDetail(reason)) {
      this.localError.set(`${OTHER_REASON_HINT}.`);
      return;
    }
    this.localError.set(null);
    const max = Math.max(1, this.maxQuantity());
    const quantity = this.showQuantity()
      ? Math.min(max, Math.max(1, Math.floor(this.quantity())))
      : max;
    this.confirmed.emit({ reason, destination: this.destination(), quantity });
  }
}
