import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  OnInit,
  computed,
  inject,
  input,
  model,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { Observable } from 'rxjs';

import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import {
  SelectorComponent,
  SelectorOption,
} from '../../../../../../shared/components/selector/selector.component';
import {
  ExpensePaymentSource,
  ExpensePaymentSources,
  PayExpenseDto,
} from '../../interfaces/expense.interface';
import { ExpensesService } from '../../services/expenses.service';
import { describeExpenseError } from '../../utils/expense-feedback.util';

/**
 * QUI-1423 — «¿De dónde salió el dinero?»: caja, banco u otro medio. `value`
 * queda en `null` hasta que la respuesta esté completa; quien lo usa no deja
 * pagar mientras tanto.
 */
@Component({
  selector: 'vendix-expense-payment-source',
  standalone: true,
  imports: [FormsModule, ButtonComponent, IconComponent, SelectorComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-3 rounded-xl border border-border bg-surface p-3">
      <p class="text-sm font-medium text-text-primary">{{ heading() }}</p>

      @if (loading()) {
        <div class="flex items-center gap-2 text-sm text-text-secondary" role="status">
          <app-icon name="loader-2" [size]="14" [spin]="true"></app-icon>
          Buscando cajas y cuentas…
        </div>
      } @else if (loadError()) {
        <div class="space-y-2" role="alert">
          <p class="text-sm text-text-secondary">{{ loadError() }}</p>
          <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
        </div>
      } @else {
        <div class="grid grid-cols-3 gap-2" role="radiogroup" [attr.aria-label]="heading()">
          @for (option of options; track option.value) {
            <button
              type="button"
              role="radio"
              class="flex min-h-11 flex-col items-center justify-center gap-1 rounded-xl border px-2 py-2 text-sm font-semibold"
              [class]="
                source() === option.value
                  ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
                  : 'border-border text-text-secondary'
              "
              [attr.aria-checked]="source() === option.value"
              (click)="choose(option.value)"
            >
              <app-icon [name]="option.icon" [size]="16"></app-icon>
              {{ option.label }}
            </button>
          }
        </div>

        @switch (source()) {
          @case ('cash') {
            @if (needsSession()) {
              <p class="text-sm text-warning" role="alert">
                No tienes una caja abierta. Abre una caja, o elige banco u otro medio.
              </p>
            } @else if (sessionOptions().length > 1) {
              <app-selector
                label="Caja"
                placeholder="Elige la caja"
                [required]="true"
                [options]="sessionOptions()"
                [ngModel]="sessionId()"
                (ngModelChange)="chooseSession($event)"
              ></app-selector>
            }
            @if (sessionOptions().length > 0) {
              <p class="text-xs text-text-secondary">
                Quedará como {{ incoming() ? 'entrada' : 'salida' }} en {{ sessionLabel() || 'la caja que elijas' }}.
              </p>
            }
          }
          @case ('bank') {
            @if (bankOptions().length > 0) {
              <app-selector
                label="Cuenta bancaria"
                placeholder="Elige la cuenta"
                [required]="true"
                [options]="bankOptions()"
                [ngModel]="bankId()"
                (ngModelChange)="chooseBank($event)"
              ></app-selector>
            }
            <p class="text-xs text-text-secondary">
              {{ incoming() ? 'No entra a la caja.' : 'No se descuenta de la caja.' }}
            </p>
          }
          @case ('other') {
            <p class="text-xs text-text-secondary">
              @if (incoming()) {
                No entra a la caja ni al banco.
              } @else {
                Por ejemplo, dinero propio o tarjeta de crédito. No se descuenta de la caja ni del banco.
              }
            </p>
          }
        }
      }
    </div>
  `,
})
export class ExpensePaymentSourceComponent implements OnInit {
  private readonly expensesService = inject(ExpensesService);
  private readonly destroyRef = inject(DestroyRef);

  readonly value = model<PayExpenseDto | null>(null);
  readonly heading = input('¿De dónde salió el dinero?');
  /** El dinero entra (un pago recibido) en vez de salir. */
  readonly incoming = input(false);
  /** De dónde leer cajas y cuentas; por defecto, las de Gastos. */
  readonly loader = input<
    (() => Observable<{ data: ExpensePaymentSources }>) | null
  >(null);

  readonly options: {
    value: ExpensePaymentSource;
    label: string;
    icon: string;
  }[] = [
    { value: 'cash', label: 'Caja', icon: 'banknote' },
    { value: 'bank', label: 'Banco', icon: 'landmark' },
    { value: 'other', label: 'Otro medio', icon: 'wallet' },
  ];

  readonly loading = signal(true);
  readonly loadError = signal<string | null>(null);
  readonly source = signal<ExpensePaymentSource | null>(null);
  readonly sessionId = signal<number | null>(null);
  readonly bankId = signal<number | null>(null);
  private readonly sources = signal<ExpensePaymentSources | null>(null);

  readonly sessionOptions = computed<SelectorOption[]>(() =>
    (this.sources()?.cash.sessions ?? []).map((session) => ({
      value: session.id,
      label: session.is_own
        ? `${session.name} (tu caja)`
        : `${session.name} (abierta por ${session.opened_by_name || 'otra persona'})`,
    })),
  );
  readonly bankOptions = computed<SelectorOption[]>(() =>
    (this.sources()?.bank_accounts ?? []).map((account) => ({
      value: account.id,
      label: [
        account.name,
        account.bank_name,
        account.last4 && `••${account.last4}`,
      ]
        .filter(Boolean)
        .join(' · '),
    })),
  );
  readonly sessionLabel = computed(
    () =>
      this.sessionOptions().find((o) => o.value === this.sessionId())?.label ??
      '',
  );
  /** La tienda usa cajas y no hay ninguna abierta que la persona pueda usar. */
  readonly needsSession = computed(
    () =>
      !!this.sources()?.cash.register_enabled &&
      this.sessionOptions().length === 0,
  );

  ngOnInit(): void {
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.loadError.set(null);
    const sources$: Observable<{ data: ExpensePaymentSources }> =
      this.loader()?.() ?? this.expensesService.getPaymentSources();
    sources$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => {
          this.sources.set(data);
          const { sessions } = data.cash;
          // La propia, o la única: no hay nada que elegir.
          const session =
            sessions.find((s) => s.is_own) ??
            (sessions.length === 1 ? sessions[0] : undefined);
          this.sessionId.set(session?.id ?? null);
          this.bankId.set(
            data.bank_accounts.length === 1 ? data.bank_accounts[0].id : null,
          );
          this.loading.set(false);
        },
        error: (error: unknown) => {
          this.loadError.set(describeExpenseError(error));
          this.loading.set(false);
        },
      });
  }

  choose(source: ExpensePaymentSource): void {
    this.source.set(source);
    this.sync();
  }

  chooseSession(id: number | string | null): void {
    this.sessionId.set(id ? Number(id) : null);
    this.sync();
  }

  chooseBank(id: number | string | null): void {
    this.bankId.set(id ? Number(id) : null);
    this.sync();
  }

  private sync(): void {
    this.value.set(this.answer());
  }

  private answer(): PayExpenseDto | null {
    const sessionId = this.sessionId();
    const bankId = this.bankId();
    switch (this.source()) {
      case 'cash':
        if (!this.sources()?.cash.register_enabled) {
          return { payment_source: 'cash' };
        }
        return sessionId
          ? { payment_source: 'cash', cash_session_id: sessionId }
          : null;
      case 'bank':
        if (this.bankOptions().length === 0) return { payment_source: 'bank' };
        return bankId
          ? { payment_source: 'bank', bank_account_id: bankId }
          : null;
      case 'other':
        return { payment_source: 'other' };
      default:
        return null;
    }
  }
}
