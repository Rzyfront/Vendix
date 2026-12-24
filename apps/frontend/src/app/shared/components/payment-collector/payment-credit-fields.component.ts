import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  model,
  OnInit,
  signal,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormControl, ReactiveFormsModule } from '@angular/forms';

import { IconComponent } from '../icon/icon.component';
import type { IconName } from '../icon/icons.registry';
import { CurrencyInputDirective } from '../../directives/currency-input.directive';
import { CurrencyFormatService, CurrencyPipe } from '../../pipes/currency';
import { toLocalDateString } from '../../utils/date.util';
import {
  PaymentMethodType,
  resolvePaymentIcon,
  type PaymentMethod,
} from '../../models/payment-method.model';
import type {
  BankAccountSelectOption,
  CreditTerms,
} from './payment-collector.model';

type Frequency = 'weekly' | 'biweekly' | 'monthly';

interface InstallmentPreview {
  amount: number;
  due_date: string;
}

/**
 * Credit slice of the payment collector — isolates all installment-plan state
 * (count, frequency, first date, interest, initial payment + its method) behind
 * a single `terms` {@link CreditTerms} `model()`. The parent two-way binds
 * `[(terms)]`; `null` means "not a usable plan yet".
 *
 * Pure UI math only — it derives a live installment preview but performs no
 * network calls. The backend computes the authoritative schedule.
 */
@Component({
  selector: 'app-payment-credit-fields',
  standalone: true,
  imports: [ReactiveFormsModule, IconComponent, CurrencyInputDirective, CurrencyPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './payment-credit-fields.component.html',
  styleUrl: './payment-credit-fields.component.scss',
})
export class PaymentCreditFieldsComponent implements OnInit {
  private readonly currencyFormat = inject(CurrencyFormatService);
  readonly currencySymbol = this.currencyFormat.currencySymbol;
  /** Two-way terms model; `null` until the plan is usable. */
  readonly terms = model<CreditTerms | null>(null);

  /**
   * Gross total of the credit sale (before subtracting the initial payment).
   * In the POS it is the cart `summary.total` (+ shipping on delivery), the
   * same figure sent as `total_amount` and persisted as `grand_total`: there is
   * no tip nor withholding deduction in credit mode. The server checks the
   * initial payment against that `grand_total` with the same rule
   * ({@link initialExceedsTotal}).
   */
  readonly financeBase = input<number>(0);
  /** Methods offered for the optional initial (down) payment. */
  readonly paymentMethods = input<PaymentMethod[]>([]);
  /** Credit shape to open with; the cashier can still toggle it. */
  readonly initialCreditType = input<'installments' | 'free'>('installments');
  /** QUI-1341 — terms the plan opens with (credit sale that replaces another one). */
  readonly initialTerms = input<Partial<CreditTerms> | null>(null);
  readonly currencyDecimals = input<number>();
  /**
   * QUI-1159 — destination accounts per `bank_transfer` method id. Includes
   * legacy entries (`id: null`, never linked to a `bank_accounts` row): picking
   * one registers the payment without `bank_account_id`, like the regular
   * charge does, and it lands in «Pagos sin asignar».
   */
  readonly bankAccountsByMethod = input<Record<string, BankAccountSelectOption[]>>({});
  /**
   * POS context only: offer the optional «Referencia» of a non-cash initial
   * payment. Other contexts keep their terms untouched.
   */
  readonly allowInitialReference = input<boolean>(false);
  /** Optional reference typed for the initial payment. */
  readonly initialPaymentReference = signal<string>('');
  /** The reference is offered for a non-cash initial payment above zero. */
  readonly showInitialReference = computed<boolean>(() => {
    if (!this.allowInitialReference() || (this.initialPayment() || 0) <= 0) return false;
    const method = this.initialMethod();
    return !!method && method.type !== PaymentMethodType.CASH;
  });

  // Independent slices — one signal per concern.
  /**
   * Credit shape: `installments` (financed cuota schedule) vs `free` (fiado
   * libre — open debt, no schedule). Restored from the legacy POS toggle
   * "Cuotas"/"Libre"; in `free` the installment fields + preview are hidden.
   */
  readonly creditType = signal<'installments' | 'free'>('installments');
  readonly numInstallments = signal<number>(3);
  /** Backend cap (`PosInstallmentTermsDto.num_installments` `@Max(60)`). */
  readonly maxInstallments = 60;
  /** Inline validation of the typed installment count (null = valid). */
  readonly numInstallmentsError = computed<string | null>(() => {
    const n = this.numInstallments();
    if (!Number.isInteger(n) || n < 1) return 'Ingresa un número entero de cuotas, mínimo 1';
    if (n > this.maxInstallments) return `El máximo es ${this.maxInstallments} cuotas`;
    return null;
  });
  readonly frequency = signal<Frequency>('monthly');
  readonly firstDate = signal<string>(this.defaultFirstDate());
  readonly interestRate = signal<number>(0);
  readonly interestType = signal<'simple' | 'compound'>('simple');
  readonly initialPaymentMethodId = signal<number | null>(null);
  /**
   * Explicit destination account picked for a transferred initial payment, by
   * its stable {@link BankAccountSelectOption.key} (legacy entries have no id).
   */
  readonly initialPaymentBankAccountKey = signal<string | null>(null);

  /** Currency-formatted initial payment via the shared directive (CVA). */
  readonly initialPaymentControl = new FormControl<number>(0, { nonNullable: true });
  protected readonly initialPayment = toSignal(
    this.initialPaymentControl.valueChanges,
    { initialValue: 0 },
  );

  readonly frequencyOptions: { value: Frequency; label: string }[] = [
    { value: 'weekly', label: 'Semanal' },
    { value: 'biweekly', label: 'Quincenal' },
    { value: 'monthly', label: 'Mensual' },
  ];

  /** Method chosen for the initial payment, resolved from the offered list. */
  readonly initialMethod = computed<PaymentMethod | null>(() => {
    const id = this.initialPaymentMethodId();
    if (id == null) return null;
    return this.paymentMethods().find((m) => Number(m.id) === id) ?? null;
  });

  /** True when there is an initial payment and it is a bank transfer. */
  readonly initialIsTransfer = computed<boolean>(
    () =>
      (this.initialPayment() || 0) > 0 &&
      this.initialMethod()?.type === PaymentMethodType.BANK_TRANSFER,
  );

  /** Destination accounts offered for the transferred initial payment. */
  readonly initialBankAccounts = computed<BankAccountSelectOption[]>(() => {
    const method = this.initialMethod();
    if (!method) return [];
    return this.bankAccountsByMethod()[String(method.id)] ?? [];
  });

  /**
   * Account that will travel: the explicit pick, or the only one configured.
   * `null` keeps the plan unusable (the backend would reject it anyway).
   */
  readonly effectiveInitialBankAccount = computed<BankAccountSelectOption | null>(() => {
    const accounts = this.initialBankAccounts();
    const picked = this.initialPaymentBankAccountKey();
    const match = picked != null ? accounts.find((a) => a.key === picked) : undefined;
    if (match) return match;
    return accounts.length === 1 ? accounts[0] : null;
  });

  /** Picked account is a legacy entry: the payment stays unassigned. */
  readonly initialBankAccountIsLegacy = computed<boolean>(() => {
    const account = this.effectiveInitialBankAccount();
    return account != null && account.id == null;
  });

  /**
   * An initial payment needs its method: without it the payment cannot be
   * classified in the cash register nor posted to the right account (the
   * backend rejects it with the cash register on). Only enforced when there is
   * at least one method to pick.
   */
  readonly initialMethodMissing = computed<boolean>(
    () =>
      (this.initialPayment() || 0) > 0 &&
      this.paymentMethods().length > 0 &&
      this.initialMethod() == null,
  );

  /**
   * The initial payment must stay below the sale total: same rule as the
   * server (`resolveCreditInitialPayment`, integer cents, `>=` rejects) over the
   * same gross total (see {@link financeBase}).
   */
  readonly initialExceedsTotal = computed<boolean>(() => {
    const initial = this.initialPayment() || 0;
    const base = this.financeBase() || 0;
    return initial > 0 && base > 0 && Math.round(initial * 100) >= Math.round(base * 100);
  });

  /** Base actually financed after the down payment. */
  readonly remainingToFinance = computed(() =>
    Math.max(0, (this.financeBase() || 0) - (this.initialPayment() || 0)),
  );

  /** Live, display-only installment schedule. */
  readonly installmentsPreview = computed<InstallmentPreview[]>(() => {
    const total = this.remainingToFinance();
    const n = this.numInstallments();
    if (this.numInstallmentsError() || total <= 0) return [];

    const freqDays: Record<Frequency, number> = { weekly: 7, biweekly: 14, monthly: 30 };
    const periodsPerYear: Record<Frequency, number> = { weekly: 52, biweekly: 26, monthly: 12 };
    const freq = this.frequency();
    const startDate = this.firstDate()
      ? new Date(this.firstDate() + 'T12:00:00')
      : new Date();

    const rawRate = this.interestRate() || 0;
    const annualRate = rawRate > 1 ? rawRate / 100 : rawRate;

    let scheduleTotal = total;
    if (annualRate > 0) {
      const r = annualRate / periodsPerYear[freq];
      scheduleTotal =
        this.interestType() === 'compound'
          ? Math.round(total * Math.pow(1 + r, n) * 100) / 100
          : Math.round((total + total * r * n) * 100) / 100;
    }

    const base = Math.round((scheduleTotal / n) * 100) / 100;
    return Array.from({ length: n }, (_, i) => {
      const due = new Date(startDate);
      due.setDate(due.getDate() + freqDays[freq] * i);
      return {
        amount:
          i === n - 1
            ? Math.round((scheduleTotal - base * (n - 1)) * 100) / 100
            : base,
        due_date: toLocalDateString(due),
      };
    });
  });

  /** Pure derivation of the emitted terms. */
  private readonly computedTerms = computed<CreditTerms | null>(() => {
    const initialPayment = this.initialPayment() || 0;
    const initialPaymentMethodId = this.initialPaymentMethodId() ?? undefined;
    const initialPaymentReference = this.showInitialReference()
      ? this.initialPaymentReference().trim() || undefined
      : undefined;

    // QUI-1159 — an initial payment the backend would reject keeps the plan
    // unusable (the gate stays closed and the reason is shown inline).
    if (this.initialExceedsTotal()) return null;
    if (this.initialMethodMissing()) return null;
    let initialPaymentBankAccountId: number | undefined;
    if (this.initialIsTransfer()) {
      const account = this.effectiveInitialBankAccount();
      if (account == null) return null;
      // A legacy account travels without id (payment left unassigned).
      initialPaymentBankAccountId = account.id ?? undefined;
    }

    // Fiado libre: open debt, no cuota schedule. Emit non-null terms so the
    // parent's `canSubmit` passes; the installment-specific fields are inert
    // for the backend, which only registers the initial payment.
    if (this.creditType() === 'free') {
      return {
        type: 'free',
        numInstallments: 1,
        frequency: this.frequency(),
        firstInstallmentDate: this.firstDate(),
        interestRate: 0,
        interestType: this.interestType(),
        initialPayment,
        initialPaymentMethodId,
        initialPaymentBankAccountId,
        initialPaymentReference,
      };
    }

    const n = this.numInstallments();
    if (this.numInstallmentsError()) return null;
    return {
      type: 'installments',
      numInstallments: n,
      frequency: this.frequency(),
      firstInstallmentDate: this.firstDate(),
      interestRate: this.interestRate(),
      interestType: this.interestType(),
      initialPayment,
      initialPaymentMethodId,
      initialPaymentBankAccountId,
      initialPaymentReference,
    };
  });

  ngOnInit(): void {
    const seed = this.initialTerms();
    const type = this.initialCreditType();
    // A forced 'free' (cash-on-delivery debt) wins over the seed.
    this.creditType.set(type === 'free' ? type : (seed?.type ?? type));
    if (seed?.numInstallments != null) this.numInstallments.set(seed.numInstallments);
    if (seed?.frequency) this.frequency.set(seed.frequency);
    if (seed?.interestRate != null) this.interestRate.set(seed.interestRate);
    if (seed?.interestType) this.interestType.set(seed.interestType);
  }

  constructor() {
    // Push the derived terms into the two-way model. Reads `computedTerms`
    // only; never reads `terms`, so there is no feedback loop.
    effect(() => this.terms.set(this.computedTerms()));
  }

  setCreditType(type: 'installments' | 'free'): void {
    this.creditType.set(type);
  }

  setFrequency(freq: Frequency): void {
    this.frequency.set(freq);
  }

  setInterestType(value: string): void {
    this.interestType.set(value === 'compound' ? 'compound' : 'simple');
  }

  onNumInstallments(value: string): void {
    // Keep what the cashier typed (no silent clamping): the inline message
    // names the problem and the terms stay null until the count is valid.
    const raw = String(value ?? '').trim();
    this.numInstallments.set(raw === '' ? 0 : Number(raw));
  }

  onInterestRate(value: string): void {
    this.interestRate.set(Math.max(0, Number(value) || 0));
  }

  onFirstDate(value: string): void {
    this.firstDate.set(value);
  }

  selectInitialMethod(method: PaymentMethod): void {
    const id = Number(method.id);
    this.initialPaymentMethodId.set(
      this.initialPaymentMethodId() === id ? null : id,
    );
    // Accounts belong to a method: a new method starts without a pick.
    this.initialPaymentBankAccountKey.set(null);
  }

  onInitialReference(value: string): void {
    this.initialPaymentReference.set(String(value ?? '').slice(0, 100));
  }

  onInitialBankAccount(key: string): void {
    const match = this.initialBankAccounts().find((a) => a.key === key);
    this.initialPaymentBankAccountKey.set(match ? match.key : null);
  }

  bankAccountLabel(account: BankAccountSelectOption): string {
    const parts = [account.bank_name, account.account_number, account.name].filter(
      (p): p is string => typeof p === 'string' && p.trim().length > 0,
    );
    return parts.length ? parts.join(' · ') : 'Cuenta bancaria';
  }

  isInitialMethod(method: PaymentMethod): boolean {
    return this.initialPaymentMethodId() === Number(method.id);
  }

  iconFor(method: PaymentMethod): IconName {
    return (method.icon as IconName) || (resolvePaymentIcon(method.type) as IconName);
  }

  private defaultFirstDate(): string {
    const date = new Date();
    date.setDate(date.getDate() + 30);
    return toLocalDateString(date);
  }
}
