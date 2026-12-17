import { ChangeDetectionStrategy, Component, computed, effect, inject, input, model, output, untracked } from '@angular/core';
import { PaymentModalComponent, ToastService } from '../../../../../../../shared/components';
import type { PaymentSubmit } from '../../../../../../../shared/components/payment-collector/payment-collector.model';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { newDepositRequestId } from '../open-session-deposit/deposit-payment-methods.util';
import type { DepositPaymentInput } from '../service-stations.service';

/** Customer shape the shared payment modal accepts. */
export type DepositModalCustomer = { id: number | string } | null;

/**
 * Maps what the shared collector emits to the body every deposit endpoint takes
 * (open, recharge, agenda, POS). Returns null when the submit carries no usable method.
 */
export function toDepositPaymentInput(submit: PaymentSubmit, requestId: string): DepositPaymentInput | null {
  const amount = Number(submit.amount);
  if (!Number.isFinite(amount) || amount <= 0 || !submit.methodType) return null;
  return {
    amount,
    method: String(submit.methodType),
    ...(submit.storePaymentMethodId != null ? { store_payment_method_id: submit.storePaymentMethodId } : {}),
    ...(submit.bankAccountId != null ? { bank_account_id: submit.bankAccountId } : {}),
    request_id: requestId,
  };
}

/**
 * Single deposit collection modal (QUI-1195): station page, recharge, agenda and POS all
 * receive deposits through this wrapper over the shared payment collector (single tender,
 * saved store methods, transfer asks for the bank account).
 *
 * The parent closes it (`open.set(false)`) once the deposit is saved; while it stays open
 * after a failure the same `request_id` is reused, so a retry never double-registers.
 */
@Component({
  selector: 'app-deposit-payment-modal',
  standalone: true,
  imports: [PaymentModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-payment-modal
      [open]="open()"
      (openChange)="open.set($event)"
      [title]="title()"
      [subtitle]="subtitleText()"
      size="md"
      context="generic"
      [amount]="amount()"
      [customer]="customer()"
      [isProcessing]="isProcessing()"
      [submitLabel]="submitLabel() ?? undefined"
      [autoLoad]="true"
      [allowMultiTender]="false"
      [allowTip]="false"
      [allowCredit]="false"
      [allowWallet]="false"
      [allowWompi]="false"
      [allowAmountOverride]="true"
      (submit)="onSubmit($event)"
      (closed)="onClosed()"
    />
  `,
})
export class DepositPaymentModalComponent {
  private readonly toast = inject(ToastService);
  private readonly currency = inject(CurrencyFormatService);

  readonly open = model<boolean>(false);
  readonly title = input<string>('Registrar anticipo');
  readonly subtitle = input<string | null>(null);
  /** Suggested amount; the cashier may edit it. */
  readonly amount = input.required<number>();
  /** The deposit cannot be confirmed below this amount. */
  readonly minimum = input<number | null>(null);
  readonly customer = input<DepositModalCustomer>(null);
  readonly isProcessing = input<boolean>(false);
  readonly submitLabel = input<string | null>(null);

  readonly confirmed = output<DepositPaymentInput>();
  readonly closed = output<void>();

  /** Idempotency key of the current attempt: kept while the modal stays open. */
  private requestId = newDepositRequestId();

  readonly subtitleText = computed<string | undefined>(() => {
    const minimum = this.minimum();
    const parts = [this.subtitle(), minimum != null && minimum > 0 ? `Mínimo ${this.currency.format(minimum)}` : null];
    const text = parts.filter((p): p is string => !!p).join(' · ');
    return text || undefined;
  });

  constructor() {
    // A reopened modal is a new attempt.
    effect(() => {
      if (this.open()) untracked(() => (this.requestId = newDepositRequestId()));
    });
  }

  onSubmit(submit: PaymentSubmit): void {
    const input = toDepositPaymentInput(submit, this.requestId);
    if (!input) {
      this.toast.error('Selecciona el medio de pago e indica el monto del anticipo.');
      return;
    }
    const minimum = this.minimum();
    if (minimum != null && minimum > 0 && input.amount < minimum) {
      this.toast.error(`El anticipo debe ser de al menos ${this.currency.format(minimum)}.`);
      return;
    }
    this.confirmed.emit(input);
  }

  onClosed(): void {
    this.closed.emit();
  }
}
