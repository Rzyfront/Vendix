import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, output, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { environment } from '../../../../../../../environments/environment';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import {
  ItemCancellationModalComponent,
  ToastService,
  type ItemCancellationPreview,
  type ItemCancellationSubmit,
} from '../../../../../../shared/components/index';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import {
  cancelDeliveredBody,
  readCancelSurplus,
  type CancelSurplus,
  type CancelSurplusMethod,
} from './delivered-cancel.util';

export interface DeliveredCancellationTarget {
  orderId: number;
  itemId: number;
  itemName: string;
  quantity: number;
  /** De `partialCancelMaxUnits`: 1 = solo la línea entera. */
  maxUnits: number;
  partialNotice: string | null;
  currentTotal: number;
  /** Totales previstos para esas unidades; ausente si la pantalla no tiene los datos. */
  preview?: (units: number) => ItemCancellationPreview | null;
}

interface CancelDeliveredResponse {
  data?: {
    item_cancel_stale?: boolean;
    returned_surplus?: { amount: number; method: CancelSurplusMethod };
    /** No se pudo ajustar el impuesto que los pagos anteriores ya asentaron. */
    tax_review_needed?: boolean;
  } | null;
}

/**
 * QUI-1440 — cancelar un producto ya entregado: la misma ventana y las mismas
 * reglas desde el detalle de la orden, la mesa y la estación. Pide motivo, qué
 * pasó con el producto y cuántas unidades; si lo pagado queda por encima del nuevo
 * total, muestra el sobrante y pregunta qué hacer con él antes de cancelar.
 *
 * Móntalo solo mientras haya un producto elegido (`@if (target(); as t)`).
 */
@Component({
  selector: 'app-delivered-item-cancellation',
  standalone: true,
  imports: [ItemCancellationModalComponent, CurrencyPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './delivered-item-cancellation.component.html',
})
export class DeliveredItemCancellationComponent {
  private readonly http = inject(HttpClient);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly target = input.required<DeliveredCancellationTarget>();

  /** Se cerró la ventana (con o sin cancelación). */
  readonly closed = output<void>();
  /** La cuenta cambió: hay que volver a leerla. */
  readonly changed = output<void>();
  /** Ya está pagado: corresponde Reembolsar. Trae el mensaje del servidor. */
  readonly refundRequired = output<string>();
  readonly inFlightChange = output<boolean>();

  readonly inFlight = signal(false);
  readonly error = signal<string | null>(null);
  readonly quantity = signal(1);
  readonly surplus = signal<CancelSurplus | null>(null);
  readonly surplusMethod = signal<CancelSurplusMethod | null>(null);

  readonly preview = computed(() => {
    const target = this.target();
    return target.preview?.(target.maxUnits > 1 ? this.quantity() : target.quantity) ?? null;
  });

  constructor() {
    // El modal solo devuelve el foco al cerrarse; aquí se destruye con la ventana.
    const opener = typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null);
    this.destroyRef.onDestroy(() => {
      if (opener?.isConnected) opener.focus();
    });
  }

  /** Otras unidades = otro sobrante: se vuelve a preguntar. */
  setQuantity(units: number): void {
    if (units === this.quantity()) return;
    this.quantity.set(units);
    this.clearSurplus();
  }

  close(): void {
    if (!this.inFlight()) this.closed.emit();
  }

  submit(result: ItemCancellationSubmit): void {
    if (this.inFlight()) return;
    const target = this.target();
    const surplus = this.surplus();
    const method = this.surplusMethod();
    if (surplus && !method) return;
    const body = cancelDeliveredBody(
      result,
      target,
      surplus && method ? { method, amount: surplus.surplus } : null,
    );
    this.setInFlight(true);
    this.error.set(null);
    this.http
      .post<CancelDeliveredResponse>(
        `${environment.apiUrl}/store/orders/${target.orderId}/flow/items/${target.itemId}/cancel-delivered`,
        body,
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.setInFlight(false);
          const returned = response?.data?.returned_surplus;
          if (response?.data?.item_cancel_stale) {
            this.toast.warning(
              returned
                ? 'La línea cambió antes de cancelar: el producto no se canceló, pero el sobrante ya salió. Revisa la cuenta.'
                : 'La línea cambió antes de cancelar (otro equipo o doble clic): no se canceló nada. Revisa las cantidades.',
            );
          } else {
            const units = body.quantity ?? target.quantity;
            this.toast.success(
              units < target.quantity
                ? `${units} de ${target.quantity} canceladas; quedan ${target.quantity - units}`
                : 'Producto cancelado',
            );
          }
          if (returned) {
            this.toast.success(
              returned.method === 'store_credit'
                ? 'El sobrante quedó a favor del cliente'
                : 'El sobrante quedó registrado como devuelto al cliente',
            );
          }
          if (response?.data?.tax_review_needed) {
            this.toast.warning(
              'El impuesto de los pagos anteriores no se pudo ajustar solo. Pide a quien lleva la contabilidad que lo revise.',
            );
          }
          this.changed.emit();
          this.closed.emit();
        },
        error: (err: unknown) => this.onError(err),
      });
  }

  private onError(err: unknown): void {
    this.setInFlight(false);
    const parsed = parseApiError(err);
    if (parsed.errorCode === 'ORD_ITEM_CANCEL_PAID_001') {
      this.refundRequired.emit(parsed.userMessage);
      return;
    }
    if (parsed.errorCode === 'ORD_ITEM_CANCEL_SURPLUS_001') {
      const again = this.surplus() !== null;
      this.clearSurplus();
      this.surplus.set(readCancelSurplus(parsed.details));
      // La primera vez el bloque del sobrante ya lo explica.
      if (this.surplus() && !again) return;
      // La plata salió pero el producto sigue: la pantalla de atrás ya no es cierta.
      if ((parsed.details as { surplus_returned?: boolean } | null)?.surplus_returned) {
        this.changed.emit();
      }
    }
    this.error.set(parsed.userMessage || 'No se pudo cancelar el producto');
  }

  private clearSurplus(): void {
    this.surplus.set(null);
    this.surplusMethod.set(null);
  }

  private setInFlight(value: boolean): void {
    this.inFlight.set(value);
    this.inFlightChange.emit(value);
  }
}
