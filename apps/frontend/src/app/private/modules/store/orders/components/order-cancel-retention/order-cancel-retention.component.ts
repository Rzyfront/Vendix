import { Component, computed, effect, inject, input, output, signal } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { catchError, of, switchMap } from 'rxjs';

import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { TextareaComponent } from '../../../../../../shared/components/textarea/textarea.component';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import { CancellationPreview } from '../../interfaces/order.interface';
import { StoreOrdersService } from '../../services/store-orders.service';

/** Estado que el modal de cancelar lee para armar el body y habilitar «Cancelar Orden». */
export interface CancelRetentionState {
  /** `true` cuando la vista previa aplica y el bloque se muestra. */
  applies: boolean;
  retention_amount: number | null;
  retention_reason: string | null;
  /** `false` bloquea la confirmación (monto fuera de rango o motivo faltante). */
  valid: boolean;
}

/**
 * QUI-1015 — Bloque «Pagado / Se retiene / Se devuelve» del modal de cancelar.
 * Si la vista previa no aplica o falla, no pinta nada y el modal se comporta
 * como siempre (el servidor aplica la política).
 */
@Component({
  selector: 'app-order-cancel-retention',
  standalone: true,
  imports: [FormsModule, InputComponent, TextareaComponent, CurrencyPipe],
  template: `
    @if (applying(); as p) {
      <div
        class="border border-border rounded-xl p-3 space-y-3"
        data-testid="order-cancel-retention"
      >
        <p class="text-sm font-bold text-text-primary">Anticipo del pedido programado</p>

        <dl class="space-y-1.5 text-sm">
          <div class="flex items-center justify-between">
            <dt class="text-text-secondary">Pagado</dt>
            <dd class="font-semibold text-text-primary">{{ p.paid_amount | currency }}</dd>
          </div>
          <div class="flex items-center justify-between gap-3">
            <dt class="text-text-secondary">Se retiene (Gastos de reserva)</dt>
            @if (!p.can_override) {
              <dd class="font-semibold text-text-primary">{{ retained() | currency }}</dd>
            }
            @if (p.can_override) {
              <dd class="w-40">
                <app-input
                  [currency]="true"
                  size="sm"
                  [ngModel]="retained()"
                  (ngModelChange)="onRetainedChange($event)"
                />
              </dd>
            }
          </div>
          <div class="flex items-center justify-between border-t border-border pt-1.5">
            <dt class="text-text-secondary">Se devuelve</dt>
            <dd class="font-semibold text-text-primary">{{ refund() | currency }}</dd>
          </div>
        </dl>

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

  /** `null` mientras carga, si falla o si no aplica: no se pinta nada. */
  readonly preview = toSignal(
    toObservable(this.orderId).pipe(
      switchMap((id) =>
        this.ordersService.getCancellationPreview(id).pipe(
          catchError(() => of(null)),
        ),
      ),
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
  readonly reason = signal('');

  readonly retained = computed(() => {
    const p = this.applying();
    if (!p) return 0;
    return this.override() ?? p.suggested_retention;
  });

  readonly refund = computed(() => {
    const p = this.applying();
    if (!p) return 0;
    return Math.max(0, Math.round((p.paid_amount - this.retained()) * 100) / 100);
  });

  readonly adjusted = computed(() => {
    const p = this.applying();
    return !!p && Math.abs(this.retained() - p.suggested_retention) >= 0.005;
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
    const p = this.applying();
    if (!p) {
      return { applies: false, retention_amount: null, retention_reason: null, valid: true };
    }
    const reason = this.reason().trim();
    const needsReason = p.can_override && this.adjusted();
    return {
      applies: true,
      retention_amount: this.retained(),
      retention_reason: needsReason ? reason : null,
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
}
