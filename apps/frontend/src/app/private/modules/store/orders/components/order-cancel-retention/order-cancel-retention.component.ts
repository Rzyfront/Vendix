import { Component, computed, effect, inject, input, output, signal } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { catchError, of, switchMap, tap } from 'rxjs';

import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { TextareaComponent } from '../../../../../../shared/components/textarea/textarea.component';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import {
  CancellationPreview,
  CancellationRefundDestination,
} from '../../interfaces/order.interface';
import { StoreOrdersService } from '../../services/store-orders.service';

/** Estado que el modal de cancelar lee para armar el body y habilitar «Cancelar Orden». */
export interface CancelRetentionState {
  /** `true` cuando la vista previa aplica y el bloque se muestra. */
  applies: boolean;
  retention_amount: number | null;
  retention_reason: string | null;
  /** Solo viaja cuando la persona con permiso cambió el destino de la política. */
  refund_destination?: CancellationRefundDestination | null;
  /** `false` bloquea la confirmación (cargando, monto fuera de rango o motivo faltante). */
  valid: boolean;
}

/**
 * QUI-1015 — Bloque «Pagado / Se retiene / Se devuelve / Saldo a favor» del
 * modal de cancelar. Mientras carga la vista previa bloquea la confirmación;
 * si falla o no aplica, no pinta nada y el modal se comporta como siempre.
 */
@Component({
  selector: 'app-order-cancel-retention',
  standalone: true,
  imports: [FormsModule, InputComponent, TextareaComponent, CurrencyPipe],
  template: `
    @if (loading()) {
      <p class="text-xs text-text-secondary" data-testid="order-cancel-retention-loading">
        Calculando el anticipo del pedido…
      </p>
    } @else if (applying(); as p) {
      <div
        class="border border-border rounded-xl p-3 space-y-3"
        data-testid="order-cancel-retention"
      >
        <p class="text-sm font-bold text-text-primary">Anticipo del pedido programado</p>

        @if (p.retain_within_hours && !p.within_window) {
          <p class="text-xs text-text-secondary" data-testid="order-cancel-retention-window">
            Se cancela con más de {{ p.retain_within_hours }} horas de anticipación: la política
            no retiene nada.
          </p>
        }

        <dl class="space-y-1.5 text-sm">
          <div class="flex items-center justify-between">
            <dt class="text-text-secondary">Pagado</dt>
            <dd class="font-semibold text-text-primary">{{ p.paid_amount | currency }}</dd>
          </div>
          <div class="flex items-center justify-between gap-3">
            <dt class="text-text-secondary">Se retiene (Gastos de reserva)</dt>
            @if (p.can_override) {
              <dd class="w-40">
                <app-input
                  [currency]="true"
                  size="sm"
                  [ngModel]="retained()"
                  (ngModelChange)="onRetainedChange($event)"
                />
              </dd>
            } @else {
              <dd class="font-semibold text-text-primary">{{ retained() | currency }}</dd>
            }
          </div>
          @if (storeCredit() > 0) {
            <div class="flex items-center justify-between" data-testid="order-cancel-retention-credit">
              <dt class="text-text-secondary">Queda como saldo a favor</dt>
              <dd class="font-semibold text-text-primary">{{ storeCredit() | currency }}</dd>
            </div>
          }
          <div class="flex items-center justify-between border-t border-border pt-1.5">
            <dt class="text-text-secondary">Se devuelve</dt>
            <dd class="font-semibold text-text-primary">{{ refund() | currency }}</dd>
          </div>
        </dl>

        @if (p.can_override && p.store_credit_available) {
          <label class="flex items-center gap-2 text-sm text-text-primary">
            <input
              type="checkbox"
              data-testid="order-cancel-retention-destination"
              [ngModel]="destination() === 'store_credit'"
              (ngModelChange)="onDestinationChange($event)"
            />
            Dejar lo no retenido como saldo a favor del cliente
          </label>
        }

        @if (!p.can_override) {
          <p class="text-xs text-text-secondary">
            Solo un usuario con permiso puede cambiar lo retenido
          </p>
        }

        @if (amountError(); as err) {
          <p class="text-xs text-danger" role="alert">{{ err }}</p>
        }

        @if (p.can_override && adjusted()) {
          <app-textarea
            label="Motivo del ajuste"
            [required]="true"
            [rows]="2"
            [ngModel]="reason()"
            (ngModelChange)="reason.set($event ?? '')"
          />
        }
      </div>
    }
  `,
})
export class OrderCancelRetentionComponent {
  private readonly ordersService = inject(StoreOrdersService);

  readonly orderId = input.required<string | number>();
  readonly stateChange = output<CancelRetentionState>();

  /** `true` hasta que la vista previa responde (o falla): bloquea confirmar. */
  private readonly loadingState = signal(true);
  readonly loading = this.loadingState.asReadonly();

  /** `null` si falla o mientras carga. */
  readonly preview = toSignal(
    toObservable(this.orderId).pipe(
      tap(() => this.loadingState.set(true)),
      switchMap((id) =>
        this.ordersService.getCancellationPreview(id).pipe(
          catchError(() => of(null)),
        ),
      ),
      tap(() => this.loadingState.set(false)),
    ),
    { initialValue: null as CancellationPreview | null },
  );

  /** The preview only when it applies: the block renders nothing otherwise. */
  readonly applying = computed<CancellationPreview | null>(() => {
    const p = this.preview();
    return p && p.applies ? p : null;
  });

  /** Lo que el usuario escribió; `null` = sin tocar (rige lo sugerido). */
  private readonly override = signal<number | null>(null);
  /** Destino elegido; `null` = el de la política. */
  private readonly destinationOverride = signal<CancellationRefundDestination | null>(null);
  readonly reason = signal('');

  readonly retained = computed(() => {
    const p = this.applying();
    if (!p) return 0;
    return this.override() ?? p.suggested_retention;
  });

  readonly destination = computed<CancellationRefundDestination>(() => {
    const p = this.applying();
    return this.destinationOverride() ?? p?.refund_destination ?? 'original_payment';
  });

  /** Lo retenible que no se retiene queda en el monedero del cliente. */
  readonly storeCredit = computed(() => {
    const p = this.applying();
    if (!p || this.destination() !== 'store_credit') return 0;
    return Math.max(0, Math.round((p.retainable_amount - this.retained()) * 100) / 100);
  });

  readonly refund = computed(() => {
    const p = this.applying();
    if (!p) return 0;
    return Math.max(0, Math.round((p.paid_amount - this.retained() - this.storeCredit()) * 100) / 100);
  });

  readonly adjusted = computed(() => {
    const p = this.applying();
    return (
      !!p &&
      (Math.abs(this.retained() - p.suggested_retention) >= 0.005 ||
        this.destination() !== p.refund_destination)
    );
  });

  readonly amountError = computed<string | null>(() => {
    const p = this.applying();
    if (!p) return null;
    const v = this.retained();
    if (v < 0) return 'El valor no puede ser negativo.';
    if (v > p.retainable_amount) return 'No puede superar el anticipo retenible.';
    return null;
  });

  private readonly state = computed<CancelRetentionState>(() => {
    if (this.loading()) {
      return { applies: false, retention_amount: null, retention_reason: null, valid: false };
    }
    const p = this.applying();
    if (!p) {
      return { applies: false, retention_amount: null, retention_reason: null, valid: true };
    }
    const reason = this.reason().trim();
    const needsReason = p.can_override && this.adjusted();
    const destinationChanged = this.destination() !== p.refund_destination;
    return {
      applies: true,
      retention_amount: this.retained(),
      retention_reason: needsReason ? reason : null,
      refund_destination: destinationChanged ? this.destination() : null,
      valid: this.amountError() === null && (!needsReason || reason.length > 0),
    };
  });

  constructor() {
    effect(() => this.stateChange.emit(this.state()));
  }

  onRetainedChange(raw: unknown): void {
    const n = raw === null || raw === '' || raw === undefined ? 0 : Number(raw);
    this.override.set(Number.isFinite(n) ? n : 0);
  }

  onDestinationChange(storeCredit: boolean): void {
    this.destinationOverride.set(storeCredit ? 'store_credit' : 'original_payment');
  }
}
