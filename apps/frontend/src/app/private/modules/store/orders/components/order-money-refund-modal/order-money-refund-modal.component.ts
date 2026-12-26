import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { Observable } from 'rxjs';
import { ModalComponent } from '../../../../../../shared/components';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { ReasonChipsComponent } from '../../../../../../shared/components/reason-chips/reason-chips.component';
import { TextareaComponent } from '../../../../../../shared/components/textarea/textarea.component';
import {
  applyReason,
  OTHER_REASON_HINT,
  reasonNeedsDetail,
} from '../../../../../../shared/constants/cancel-reasons.constant';
import {
  CurrencyFormatService,
  CurrencyPipe,
} from '../../../../../../shared/pipes/currency';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { StoreOrdersService } from '../../services/store-orders.service';
import { MoneyRefundFieldsComponent } from './money-refund-fields.component';
import { MoneyRefundForm } from './money-refund-form';

export const MONEY_REFUND_REASON_PRESETS: readonly string[] = [
  'Demora',
  'Producto en mal estado',
  'Se cobró de más',
  'Cobro doble',
  'Atención al cliente',
  'Otro',
];

/** Devolución anterior que dejó deuda y se quiere dejar como descuento. */
export interface MoneyRefundDebt {
  refund_id: number;
  amount: number;
}

/**
 * Cómo quedó. `pending`: la pasarela todavía no confirma. `left_owed`: el descuento ya
 * no cabía y el cliente lo sigue debiendo. `accounting_review`: quedó como descuento,
 * pero contabilidad debe registrarlo a mano. `wallet_failed`: el saldo no entró a la
 * billetera. `cash_pending`: la salida todavía no está en la caja.
 */
export type MoneyRefundOutcome =
  | 'done'
  | 'pending'
  | 'discounted'
  | 'left_owed'
  | 'accounting_review'
  | 'wallet_failed'
  | 'cash_pending';

/**
 * QUI-1397 — devolver dinero sin que vuelva el producto. La persona elige si el
 * cliente lo sigue debiendo o si queda como descuento: nada viene marcado. Con `debt`
 * solo se deja como descuento una devolución ya hecha; no sale dinero otra vez.
 */
@Component({
  selector: 'app-order-money-refund-modal',
  standalone: true,
  imports: [
    FormsModule,
    ModalComponent,
    ButtonComponent,
    IconComponent,
    ReasonChipsComponent,
    MoneyRefundFieldsComponent,
    TextareaComponent,
    CurrencyPipe,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="onOpenChange($event)"
      [canClose]="canClose"
      [title]="debt() ? 'Dejar como descuento' : 'Devolver solo dinero'"
      size="md"
      [fullScreenOnMobile]="true"
    >
      <div class="space-y-4 min-w-0">
        @if (debt(); as refund) {
          <p class="text-sm text-text-primary">
            El cliente deja de deber
            <strong class="tabular-nums">{{ refund.amount | currency }}</strong> y el pedido baja
            ese valor. No sale dinero otra vez.
          </p>
        } @else if (loadError()) {
          <div
            class="p-3 rounded-xl bg-error/10 border border-error/25 text-sm text-error flex flex-wrap items-center justify-between gap-2"
            role="alert"
          >
            <span class="min-w-0 break-words">{{ loadError() }}</span>
            <app-button variant="outline" size="sm" (clicked)="loadOptions()">Reintentar</app-button>
          </div>
        } @else if (!options()) {
          <div class="flex items-center justify-center gap-2 py-8 text-sm text-text-secondary" role="status">
            <app-icon name="loader-2" [size]="16" [spin]="true" class="text-primary flex-shrink-0" />
            <span>Cargando…</span>
          </div>
        } @else if (options()!.blocked_reason) {
          <div class="p-4 rounded-xl border border-border bg-surface flex items-start gap-3" role="status">
            <app-icon name="info" [size]="18" class="text-text-secondary mt-0.5 flex-shrink-0" />
            <p class="text-sm text-text-primary min-w-0">{{ options()!.blocked_reason }}</p>
          </div>
        } @else {
          <app-money-refund-fields [form]="form" [disabled]="isProcessing()" />
        }

        @if (debt() || (options() && !options()!.blocked_reason)) {
          <div class="space-y-2 min-w-0">
            <app-reason-chips
              [reasons]="reasonPresets"
              [selected]="reason()"
              [disabled]="isProcessing()"
              (picked)="pickReason($event)"
            />
            <app-textarea
              label="Motivo"
              [required]="true"
              [ngModel]="reason()"
              (ngModelChange)="reason.set($event)"
              [rows]="2"
            ></app-textarea>
            @if (reasonIncomplete()) {
              <p role="alert" class="text-xs text-error">{{ otherReasonHint }}</p>
            }
          </div>
        }

        @if (submitError()) {
          <div
            class="flex items-start gap-2 p-2.5 rounded-xl bg-error/10 border border-error/25 text-xs text-error font-medium"
            role="alert"
          >
            <app-icon name="alert-circle" [size]="14" class="mt-0.5 flex-shrink-0" />
            <span class="min-w-0 break-words">{{ submitError() }}</span>
          </div>
        }
      </div>

      <div slot="footer" class="flex flex-wrap items-center justify-end gap-2">
        <app-button variant="ghost" [disabled]="isProcessing()" (clicked)="close()">Cancelar</app-button>
        <app-button
          variant="primary"
          data-testid="money-refund-submit"
          [disabled]="!canSubmit()"
          (clicked)="submit()"
        >
          {{ submitLabel() }}
        </app-button>
      </div>
    </app-modal>
  `,
})
export class OrderMoneyRefundModalComponent {
  readonly isOpen = model<boolean>(false);
  readonly orderId = input<string | number | null>(null);
  readonly debt = input<MoneyRefundDebt | null>(null);

  readonly finished = output<MoneyRefundOutcome>();
  /** Se cerró tras un error: el pedido o su historial pudieron cambiar. */
  readonly orderStale = output<void>();

  private readonly orders = inject(StoreOrdersService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);

  readonly reasonPresets = MONEY_REFUND_REASON_PRESETS;
  readonly otherReasonHint = OTHER_REASON_HINT;

  readonly form = new MoneyRefundForm({
    orderId: this.orderId,
    format: (value) => this.currency.format(value),
    getMoneyRefundOptions: (id) => this.orders.getMoneyRefundOptions(id),
    previewMoneyRefund: (id, dto) => this.orders.previewMoneyRefund(id, dto),
    onPaidRead: (paid) => this.warnIfMaybeDone(paid),
  });
  readonly options = this.form.options;
  readonly loadError = this.form.loadError;
  readonly preview = this.form.preview;
  readonly amountError = this.form.amountError;
  readonly wholeOnlyWarning = this.form.wholeOnlyWarning;
  readonly method = this.form.method;
  readonly orderEffect = this.form.orderEffect;
  readonly reason = signal('');
  readonly isProcessing = signal(false);
  readonly submitError = signal<string | null>(null);

  readonly reasonIncomplete = computed(() => reasonNeedsDetail(this.reason()));
  private readonly hasReason = computed(
    () => this.reason().trim().length >= 3 && !this.reasonIncomplete(),
  );
  readonly canSubmit = computed(() => {
    if (this.isProcessing() || !this.hasReason()) return false;
    if (this.debt()) return true;
    return this.form.isReady();
  });
  readonly submitLabel = computed(() => {
    if (this.isProcessing()) return 'Procesando…';
    if (this.debt()) return 'Dejar como descuento';
    const preview = this.preview();
    return preview ? `Devolver ${this.format(preview.cash)}` : 'Devolver dinero';
  });

  /** Con la devolución en curso no se cierra: no se sabría si salió el dinero. */
  readonly canClose = (): boolean => !this.isProcessing();

  private failed = false;
  /** Lo pagado que se envió en un intento del que no se supo el resultado. */
  private unconfirmedPaid: number | null = null;

  constructor() {
    // Solo al abrir: releer la orden en vivo no borra lo escrito.
    effect(() => {
      if (!this.isOpen()) return;
      untracked(() => this.start());
    });
    this.destroyRef.onDestroy(() => this.form.cancel());
  }

  format(value: number): string {
    return this.currency.format(value);
  }

  loadOptions(): void {
    this.form.loadOptions();
  }

  onAmountChange(raw: string): void {
    this.submitError.set(null);
    this.form.onAmountChange(raw);
  }

  pickReason(reason: string): void {
    this.reason.set(applyReason(this.reason(), reason, MONEY_REFUND_REASON_PRESETS));
  }

  submit(): void {
    const orderId = this.orderId();
    if (!this.canSubmit() || orderId === null) return;
    const debt = this.debt();
    if (debt) {
      this.run(
        this.orders.markRefundAsDiscount(String(orderId), debt.refund_id, this.reason().trim()),
        (result) => (result?.accounting_review ? 'accounting_review' : 'discounted'),
      );
      return;
    }
    this.run(
      this.orders.refundMoney(String(orderId), {
        ...this.form.value(),
        reason: this.reason().trim(),
      }),
      (result) => {
        if (result?.pending) return 'pending';
        // Primero lo que obliga a revisar dónde quedó el dinero.
        if (result?.wallet_credited === false) return 'wallet_failed';
        if (result?.cash_movement?.status === 'pending') return 'cash_pending';
        return result?.left_owed ? 'left_owed' : 'done';
      },
      this.preview()!.now.paid,
    );
  }

  close(): void {
    this.onOpenChange(false);
  }

  onOpenChange(open: boolean): void {
    if (open || !this.isOpen()) return;
    this.form.cancel();
    this.isOpen.set(false);
    if (this.failed) this.orderStale.emit();
    this.failed = false;
  }

  private run<T>(
    request: Observable<T>,
    outcome: (result: T) => MoneyRefundOutcome,
    sentPaid: number | null = null,
  ): void {
    this.isProcessing.set(true);
    this.submitError.set(null);
    // Sin `takeUntilDestroyed`: el dinero ya va en camino y no se cancela.
    request.subscribe({
      next: (result) => {
        this.isProcessing.set(false);
        this.failed = false;
        this.close();
        this.finished.emit(outcome(result));
      },
      error: (error) => {
        this.isProcessing.set(false);
        this.failed = true;
        const status = error?.cause?.status ?? error?.status;
        const rejected = status >= 400 && status < 500 && status !== 408;
        // Sin una respuesta clara, el dinero pudo haber salido.
        if (!rejected) this.unconfirmedPaid = sentPaid;
        this.submitError.set(extractApiErrorMessage(error));
        // El saldo pudo cambiar: se muestran los valores de ahora.
        if (!this.debt()) this.loadOptions();
      },
    });
  }

  /** El intento sin respuesta sí se hizo: avisa y obliga a elegir otra vez. */
  private warnIfMaybeDone(paid: number): void {
    const before = this.unconfirmedPaid;
    if (before === null || paid === before) return;
    this.unconfirmedPaid = null;
    this.orderEffect.set(null);
    this.submitError.set(
      `Esta devolución pudo haberse hecho: lo pagado cambió de ${this.format(before)} a ${this.format(paid)}. Revisa el historial de reembolsos antes de devolver otra vez.`,
    );
  }

  private start(): void {
    this.form.reset();
    this.failed = false;
    this.unconfirmedPaid = null;
    this.reason.set('');
    this.submitError.set(null);
    if (!this.debt()) this.loadOptions();
  }
}
