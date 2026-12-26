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
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NgClass } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Observable, Subscription } from 'rxjs';
import { ModalComponent } from '../../../../../../shared/components';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { ReasonChipsComponent } from '../../../../../../shared/components/reason-chips/reason-chips.component';
import {
  SelectorComponent,
  SelectorOption,
} from '../../../../../../shared/components/selector/selector.component';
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
import type {
  MoneyRefundOptions,
  MoneyRefundPreview,
  OrderMoney,
  RefundMethod,
  RefundOrderEffect,
} from '../../interfaces/order.interface';
import { StoreOrdersService } from '../../services/store-orders.service';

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
    NgClass,
    FormsModule,
    ModalComponent,
    ButtonComponent,
    IconComponent,
    InputComponent,
    ReasonChipsComponent,
    SelectorComponent,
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
          @if (paymentOptions().length > 1) {
            <app-selector
              label="Pago que devuelves"
              [options]="paymentOptions()"
              [disabled]="isProcessing()"
              [ngModel]="paymentId()"
              (ngModelChange)="selectPayment($event)"
            ></app-selector>
          }

          <app-input
            label="Valor a devolver"
            [currency]="true"
            [required]="true"
            [disabled]="isProcessing()"
            [prefixIcon]="true"
            [ngModel]="amount()"
            (inputChange)="onAmountChange($event)"
            [error]="amountError() ?? ''"
            [helperText]="'Máximo: ' + format(payment()?.available ?? 0)"
          >
            <span slot="prefix-icon" class="text-sm font-semibold text-text-secondary">$</span>
          </app-input>

          <div role="group" aria-labelledby="money-refund-method">
            <p id="money-refund-method" class="text-xs font-semibold text-text-secondary mb-2">
              ¿Cómo lo devuelves?
            </p>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              @for (row of payment()?.methods ?? []; track row.value) {
                <button
                  type="button"
                  [attr.aria-pressed]="method() === row.value"
                  [attr.data-testid]="'money-refund-method-' + row.value"
                  [disabled]="!row.available || isProcessing()"
                  (click)="method.set(row.value)"
                  class="w-full min-h-11 px-3 py-2 flex items-center gap-2.5 rounded-xl border text-left transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                  [ngClass]="
                    method() === row.value
                      ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
                      : 'border-border bg-surface text-text-primary enabled:hover:border-text-secondary enabled:hover:bg-text-secondary/10'
                  "
                >
                  <app-icon [name]="row.icon" [size]="16" class="flex-shrink-0" />
                  <span class="flex-1 min-w-0">
                    <span class="block text-sm font-semibold break-words">{{ row.label }}</span>
                    @if (!row.available && row.reason_unavailable) {
                      <span class="block text-xs text-text-secondary mt-0.5 break-words">{{
                        row.reason_unavailable
                      }}</span>
                    }
                  </span>
                  @if (method() === row.value) {
                    <app-icon name="check" [size]="16" class="flex-shrink-0" />
                  }
                </button>
              }
            </div>
            @if (wholeOnlyWarning()) {
              <p role="alert" class="mt-2 text-xs text-error">
                Wompi solo devuelve el pago completo: {{ payment()!.available | currency }}. Para
                devolver una parte, elige otro método.
              </p>
            }
          </div>

          <div role="radiogroup" aria-labelledby="money-refund-effect" [attr.aria-busy]="isPreviewing()">
            <p id="money-refund-effect" class="text-xs font-semibold text-text-secondary mb-2">
              ¿Qué pasa con el pedido?
            </p>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              @for (option of effects; track option.value) {
                <button
                  type="button"
                  role="radio"
                  [attr.aria-checked]="orderEffect() === option.value"
                  [attr.data-testid]="'money-refund-effect-' + option.value"
                  [disabled]="isProcessing() || blockedEffect(option.value) !== null"
                  (click)="orderEffect.set(option.value)"
                  class="w-full p-3 rounded-xl border text-left space-y-2 transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                  [ngClass]="
                    orderEffect() === option.value
                      ? 'border-primary/25 bg-primary/10'
                      : 'border-border bg-surface enabled:hover:border-text-secondary enabled:hover:bg-text-secondary/5'
                  "
                >
                  <span class="flex items-start gap-2.5">
                    <span
                      class="mt-0.5 w-4 h-4 rounded-full border-2 flex items-center justify-center flex-shrink-0"
                      [ngClass]="orderEffect() === option.value ? 'border-primary' : 'border-border'"
                      aria-hidden="true"
                    >
                      @if (orderEffect() === option.value) {
                        <span class="w-2 h-2 rounded-full bg-primary"></span>
                      }
                    </span>
                    <span class="text-sm font-semibold text-text-primary min-w-0">{{ option.label }}</span>
                  </span>
                  @if (blockedEffect(option.value); as reason) {
                    <span class="block text-xs text-text-secondary">{{ reason }}</span>
                  } @else {
                    @for (row of moneyRows(option.value); track row.label) {
                      <span class="flex justify-between gap-3 text-xs text-text-secondary">
                        <span>{{ row.label }}</span>
                        <span
                          class="tabular-nums whitespace-nowrap text-text-primary"
                          [ngClass]="row.strong ? 'font-bold' : 'font-semibold'"
                          >{{ row.value | currency }}</span
                        >
                      </span>
                    }
                    @if (option.value === 'discount' && preview()?.discount_closes_order) {
                      <span class="block text-xs text-text-secondary">El pedido se cierra como reembolsado.</span>
                    }
                  }
                </button>
              }
            </div>
            @if (previewError()) {
              <p role="alert" class="mt-2 text-xs text-error">{{ previewError() }}</p>
            }
          </div>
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

  readonly effects: readonly { value: RefundOrderEffect; label: string }[] = [
    { value: 'owed', label: 'El cliente lo sigue debiendo' },
    { value: 'discount', label: 'Dejarlo como descuento' },
  ];
  readonly reasonPresets = MONEY_REFUND_REASON_PRESETS;
  readonly otherReasonHint = OTHER_REASON_HINT;

  readonly options = signal<MoneyRefundOptions | null>(null);
  readonly loadError = signal<string | null>(null);
  readonly paymentId = signal<number | null>(null);
  readonly amount = signal<number | null>(null);
  readonly method = signal<RefundMethod | null>(null);
  readonly orderEffect = signal<RefundOrderEffect | null>(null);
  readonly reason = signal('');
  readonly preview = signal<MoneyRefundPreview | null>(null);
  readonly previewError = signal<string | null>(null);
  readonly isPreviewing = signal(false);
  readonly isProcessing = signal(false);
  readonly submitError = signal<string | null>(null);

  readonly payment = computed(
    () => this.options()?.payments.find((row) => row.id === this.paymentId()) ?? null,
  );
  readonly paymentOptions = computed<SelectorOption[]>(() =>
    (this.options()?.payments ?? []).map((row) => ({
      value: row.id,
      label: `${row.label} · ${this.format(row.available)}`,
    })),
  );
  readonly amountError = computed(() => {
    const amount = this.amount();
    if (amount === null) return null;
    if (amount <= 0) return 'El valor debe ser mayor que cero.';
    return amount > (this.payment()?.available ?? 0)
      ? 'Supera lo que queda por devolver de ese pago.'
      : null;
  });
  readonly wholeOnlyWarning = computed(() => {
    const payment = this.payment();
    return (
      !!payment?.original_whole_only &&
      this.method() === 'original_payment' &&
      this.amount() !== null &&
      this.amount() !== payment.available
    );
  });
  readonly reasonIncomplete = computed(() => reasonNeedsDetail(this.reason()));
  private readonly hasReason = computed(
    () => this.reason().trim().length >= 3 && !this.reasonIncomplete(),
  );
  readonly canSubmit = computed(() => {
    if (this.isProcessing() || !this.hasReason()) return false;
    if (this.debt()) return true;
    const effect = this.orderEffect();
    return (
      this.payment() !== null &&
      this.amount() !== null &&
      this.amountError() === null &&
      this.method() !== null &&
      !this.wholeOnlyWarning() &&
      effect !== null &&
      this.blockedEffect(effect) === null &&
      this.preview() !== null &&
      !this.isPreviewing()
    );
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
  private previewTimer: ReturnType<typeof setTimeout> | null = null;
  private previewRequest: Subscription | null = null;

  constructor() {
    // Solo al abrir: releer la orden en vivo no borra lo escrito.
    effect(() => {
      if (!this.isOpen()) return;
      untracked(() => this.start());
    });
    this.destroyRef.onDestroy(() => this.cancelPreview());
  }

  format(value: number): string {
    return this.currency.format(value);
  }

  loadOptions(): void {
    const orderId = this.orderId();
    if (orderId === null) return;
    this.loadError.set(null);
    this.options.set(null);
    this.orders
      .getMoneyRefundOptions(String(orderId))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (options) => {
          this.options.set(options);
          this.warnIfMaybeDone(options.now.paid);
          const kept = options.payments.some((row) => row.id === this.paymentId());
          if (!kept) this.selectPayment(options.payments[0]?.id ?? null);
          else this.schedulePreview(0);
        },
        error: (error) => this.loadError.set(extractApiErrorMessage(error)),
      });
  }

  selectPayment(id: number | null): void {
    this.paymentId.set(id);
    const methods = this.payment()?.methods.filter((row) => row.available) ?? [];
    if (!methods.some((row) => row.value === this.method())) {
      this.method.set(methods.length === 1 ? methods[0].value : null);
    }
    this.schedulePreview(0);
  }

  onAmountChange(raw: string): void {
    const value = Number(raw);
    this.amount.set(raw.trim() === '' || !Number.isFinite(value) ? null : value);
    this.submitError.set(null);
    this.schedulePreview(300);
  }

  pickReason(reason: string): void {
    this.reason.set(applyReason(this.reason(), reason, MONEY_REFUND_REASON_PRESETS));
  }

  /** Por qué no se puede elegir esa opción con el valor escrito. */
  blockedEffect(effect: RefundOrderEffect): string | null {
    return effect === 'discount' ? (this.preview()?.discount_blocked_reason ?? null) : null;
  }

  /** Total, pagado y saldo del pedido con esa opción; sin valor escrito, los de hoy. */
  moneyRows(effect: RefundOrderEffect): { label: string; value: number; strong: boolean }[] {
    const money: OrderMoney | undefined = this.preview()?.[effect] ?? this.options()?.now;
    if (!money) return [];
    return [
      { label: 'Total', value: money.total, strong: false },
      { label: 'Pagado', value: money.paid, strong: false },
      { label: 'Saldo', value: money.balance, strong: true },
    ];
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
        amount: this.amount()!,
        payment_id: this.paymentId()!,
        refund_method: this.method()!,
        order_effect: this.orderEffect()!,
        reason: this.reason().trim(),
        expected_paid: this.preview()!.now.paid,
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
    this.cancelPreview();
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
    this.cancelPreview();
    this.failed = false;
    this.unconfirmedPaid = null;
    this.options.set(null);
    this.loadError.set(null);
    this.paymentId.set(null);
    this.amount.set(null);
    this.method.set(null);
    this.orderEffect.set(null);
    this.reason.set('');
    this.submitError.set(null);
    if (!this.debt()) this.loadOptions();
  }

  private cancelPreview(): void {
    if (this.previewTimer !== null) clearTimeout(this.previewTimer);
    this.previewTimer = null;
    this.previewRequest?.unsubscribe();
    this.previewRequest = null;
    this.preview.set(null);
    this.previewError.set(null);
    this.isPreviewing.set(false);
  }

  /** Los valores que se ven siempre son los del monto escrito: al cambiarlo se borran. */
  private schedulePreview(delay: number): void {
    this.cancelPreview();
    const orderId = this.orderId();
    const amount = this.amount();
    const payment_id = this.paymentId();
    if (orderId === null || amount === null || payment_id === null || this.amountError()) return;
    this.isPreviewing.set(true);
    this.previewTimer = setTimeout(() => {
      this.previewTimer = null;
      this.previewRequest = this.orders
        .previewMoneyRefund(String(orderId), { amount, payment_id })
        .subscribe({
          next: (preview) => {
            this.preview.set(preview);
            this.isPreviewing.set(false);
            this.warnIfMaybeDone(preview.now.paid);
            const chosen = this.orderEffect();
            if (chosen && this.blockedEffect(chosen)) this.orderEffect.set(null);
          },
          error: (error) => {
            this.previewError.set(extractApiErrorMessage(error));
            this.isPreviewing.set(false);
          },
        });
    }, delay);
  }
}
