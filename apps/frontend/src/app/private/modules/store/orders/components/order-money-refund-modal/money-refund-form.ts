import { computed, signal } from '@angular/core';
import type { Observable, Subscription } from 'rxjs';
import type { SelectorOption } from '../../../../../../shared/components/selector/selector.component';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import type {
  CreateMoneyRefundRequest,
  MoneyRefundOptions,
  MoneyRefundPreview,
  OrderMoney,
  RefundMethod,
  RefundOrderEffect,
} from '../../interfaces/order.interface';

/** De dónde salen los pagos del pedido y sus cuentas. */
export interface MoneyRefundSource {
  orderId: () => string | number | null;
  format: (value: number) => string;
  getMoneyRefundOptions: (orderId: string) => Observable<MoneyRefundOptions>;
  previewMoneyRefund: (
    orderId: string,
    dto: { amount: number; payment_id: number },
  ) => Observable<MoneyRefundPreview>;
  /** Lo pagado según el servidor, cada vez que se lee. */
  onPaidRead?: (paid: number) => void;
}

/**
 * QUI-1397 — estado de «cuánto dinero, por dónde sale y qué pasa con el pedido». Si el
 * cliente lo sigue debiendo o es descuento siempre lo elige la persona.
 */
export class MoneyRefundForm {
  readonly options = signal<MoneyRefundOptions | null>(null);
  readonly loadError = signal<string | null>(null);
  readonly paymentId = signal<number | null>(null);
  readonly amount = signal<number | null>(null);
  readonly method = signal<RefundMethod | null>(null);
  readonly orderEffect = signal<RefundOrderEffect | null>(null);
  readonly preview = signal<MoneyRefundPreview | null>(null);
  readonly previewError = signal<string | null>(null);
  readonly isPreviewing = signal(false);

  readonly payment = computed(
    () => this.options()?.payments.find((row) => row.id === this.paymentId()) ?? null,
  );
  readonly paymentOptions = computed<SelectorOption[]>(() =>
    (this.options()?.payments ?? []).map((row) => ({
      value: row.id,
      label: `${row.label} · ${this.source.format(row.available)}`,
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
  /** Todo elegido y con los números del valor escrito a la vista. */
  readonly isReady = computed(() => {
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

  private previewTimer: ReturnType<typeof setTimeout> | null = null;
  private previewRequest: Subscription | null = null;
  private optionsRequest: Subscription | null = null;

  constructor(private readonly source: MoneyRefundSource) {}

  /** Lo elegido, listo para enviar. Solo con `isReady()`. */
  value(): Omit<CreateMoneyRefundRequest, 'reason'> {
    return {
      amount: this.amount()!,
      payment_id: this.paymentId()!,
      refund_method: this.method()!,
      order_effect: this.orderEffect()!,
      expected_paid: this.preview()!.now.paid,
    };
  }

  reset(): void {
    this.cancel();
    this.options.set(null);
    this.loadError.set(null);
    this.paymentId.set(null);
    this.amount.set(null);
    this.method.set(null);
    this.orderEffect.set(null);
  }

  /** Suelta lo que esté en camino. */
  cancel(): void {
    this.optionsRequest?.unsubscribe();
    this.optionsRequest = null;
    this.cancelPreview();
  }

  loadOptions(): void {
    const orderId = this.source.orderId();
    if (orderId === null) return;
    this.loadError.set(null);
    this.options.set(null);
    this.optionsRequest?.unsubscribe();
    this.optionsRequest = this.source
      .getMoneyRefundOptions(String(orderId))
      .subscribe({
        next: (options) => {
          this.options.set(options);
          this.source.onPaidRead?.(options.now.paid);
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
    this.schedulePreview(300);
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
    const orderId = this.source.orderId();
    const amount = this.amount();
    const payment_id = this.paymentId();
    if (orderId === null || amount === null || payment_id === null || this.amountError()) return;
    this.isPreviewing.set(true);
    this.previewTimer = setTimeout(() => {
      this.previewTimer = null;
      this.previewRequest = this.source
        .previewMoneyRefund(String(orderId), { amount, payment_id })
        .subscribe({
          next: (preview) => {
            this.preview.set(preview);
            this.isPreviewing.set(false);
            this.source.onPaidRead?.(preview.now.paid);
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
