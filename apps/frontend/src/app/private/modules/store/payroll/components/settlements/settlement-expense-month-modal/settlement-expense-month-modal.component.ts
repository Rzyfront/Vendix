import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { Subscription } from 'rxjs';

import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { AlertBannerComponent } from '../../../../../../../shared/components';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../../../shared/components/input/input.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import {
  ReopenPeriodModalComponent,
  canReopenFiscalPeriods,
  yearLockedNotice,
} from '../../../../../../../shared/components/reopen-period-modal/reopen-period-modal.component';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { AccountingService } from '../../../../accounting/services/accounting.service';
import {
  PayrollSettlement,
  SettlementExpenseChoice,
  SettlementExpenseDateOptions,
  SettlementExpenseMonth,
} from '../../../interfaces/payroll.interface';
import { PayrollService } from '../../../services/payroll.service';
import {
  SETTLEMENT_EXPENSE_MONTH_LABELS,
  longDay,
  monthOf,
} from '../settlement-labels';

/** QUI-1454: antes de aprobar, pregunta en qué mes queda el gasto. */
@Component({
  selector: 'app-settlement-expense-month-modal',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    FormsModule,
    InputComponent,
    ModalComponent,
    ReopenPeriodModalComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      title="Aprobar liquidación"
      [subtitle]="settlement()?.settlement_number || ''"
      size="md"
    >
      @if (options()) {
        <div class="space-y-4">
          <fieldset class="space-y-2">
            <legend class="text-sm font-semibold text-text-primary mb-2">
              ¿En qué mes queda el gasto?
            </legend>
            @for (choice of choices(); track choice.value) {
              <label
                class="flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors duration-150"
                [class]="selected() === choice.value
                  ? 'border-primary-500 bg-[var(--color-background)]'
                  : 'border-[var(--color-border)] hover:bg-[var(--color-background)]'"
                [attr.data-testid]="'expense-month-' + choice.value"
              >
                <input
                  type="radio"
                  name="settlement-expense-month"
                  class="mt-1 h-4 w-4 flex-shrink-0"
                  [value]="choice.value"
                  [checked]="selected() === choice.value"
                  (change)="selected.set(choice.value)"
                />
                <span class="space-y-0.5 min-w-0">
                  <span class="block text-sm font-semibold text-text-primary">{{ choice.title }}</span>
                  <span class="block text-xs text-text-secondary">{{ choice.description }}</span>
                </span>
              </label>
            }
          </fieldset>

          @if (selected() === 'custom') {
            <app-input
              label="Fecha del gasto"
              type="date"
              [required]="true"
              [ngModel]="customDate()"
              [min]="options()!.termination_date"
              [max]="options()!.today"
              (ngModelChange)="customDate.set($event)"
            ></app-input>
            @if (customDate() && !customInRange()) {
              <p class="text-xs text-[var(--color-error)]" role="alert">
                Elige una fecha entre el {{ longDay(options()!.termination_date) }} y el {{ longDay(options()!.today) }}.
              </p>
            }
          }

          @if (closed(); as c) {
            <app-alert-banner variant="warning" tone="token" icon="lock" [heading]="c.month + ' está cerrado'">
              <p>{{ closedHelp() }}</p>
              @if (c.period && canReopen()) {
                <div class="mt-2">
                  <app-button variant="outline" size="sm" (clicked)="openReopen()">Reabrir mes</app-button>
                </div>
              }
            </app-alert-banner>
          } @else if (expenseDate(); as day) {
            <div class="p-3 rounded-lg bg-[var(--color-surface-secondary)] text-sm text-text-secondary" data-testid="expense-date">
              <p>El gasto quedará el <strong class="text-text-primary">{{ longDay(day) }}</strong>.</p>
              <p class="text-xs mt-1">
                El valor de la liquidación no cambia, y el pago queda el día en que la pagues.
              </p>
            </div>
          }
        </div>
      } @else if (loadError()) {
        <app-alert-banner variant="danger" tone="token" icon="alert-triangle">
          <p>{{ loadError() }}</p>
          <div class="mt-2">
            <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
          </div>
        </app-alert-banner>
      } @else {
        <p class="text-sm text-text-secondary" role="status">Cargando las fechas…</p>
      }

      <div slot="footer" class="flex items-center justify-end gap-3">
        <app-button variant="outline" size="sm" (clicked)="isOpenChange.emit(false)">Volver</app-button>
        <app-button
          variant="success"
          size="sm"
          [disabled]="!canConfirm()"
          [loading]="loading()"
          (clicked)="confirm()"
        >
          Aprobar
        </app-button>
      </div>
    </app-modal>

    <vendix-reopen-period-modal
      [(isOpen)]="reopenOpen"
      [period]="reopening()"
      [loading]="reopenLoading()"
      [errorMessage]="reopenError()"
      (confirmed)="reopen($event)"
    ></vendix-reopen-period-modal>
  `,
})
export class SettlementExpenseMonthModalComponent {
  private readonly payroll = inject(PayrollService);
  private readonly accounting = inject(AccountingService);
  private readonly auth = inject(AuthFacade);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = input(false);
  readonly settlement = input<PayrollSettlement | null>(null);
  /** La aprobación se está enviando. */
  readonly loading = input(false);
  readonly isOpenChange = output<boolean>();
  readonly confirmed = output<SettlementExpenseChoice>();

  readonly options = signal<SettlementExpenseDateOptions | null>(null);
  readonly loadError = signal<string | null>(null);
  readonly selected = signal<SettlementExpenseMonth>('termination');
  readonly customDate = signal('');

  readonly reopenOpen = signal(false);
  readonly reopening = signal<SettlementExpenseDateOptions['closed_months'][number] | null>(null);
  readonly reopenLoading = signal(false);
  readonly reopenError = signal<string | null>(null);

  readonly longDay = longDay;
  private loadRequest?: Subscription;

  /** Solo el id: que el detalle termine de cargar no borra lo ya elegido. */
  private readonly openSettlementId = computed(() =>
    this.isOpen() ? this.settlement()?.id : undefined,
  );

  readonly canReopen = computed(() =>
    canReopenFiscalPeriods(this.auth.isOwner(), this.auth.userRoles()),
  );

  readonly choices = computed(() => {
    const options = this.options();
    if (!options) return [];
    const approval = {
      value: 'approval' as SettlementExpenseMonth,
      title: SETTLEMENT_EXPENSE_MONTH_LABELS['approval'],
      description: `Hoy, ${longDay(options.today)}.`,
    };
    // El retiro todavía no llega: el gasto no puede quedar en una fecha futura.
    if (!options.termination_available) return [approval];
    return [
      {
        value: 'termination' as SettlementExpenseMonth,
        title: `${SETTLEMENT_EXPENSE_MONTH_LABELS['termination']} (sugerido)`,
        description: `${longDay(options.termination_date)}. Es lo usual: el gasto queda en el mes en que la persona dejó de trabajar.`,
      },
      approval,
      {
        value: 'custom' as SettlementExpenseMonth,
        title: SETTLEMENT_EXPENSE_MONTH_LABELS['custom'],
        description: 'Entre el día del retiro y hoy.',
      },
    ];
  });

  readonly customInRange = computed(() => {
    const options = this.options();
    const day = this.customDate();
    return !!options && !!day && day >= options.termination_date && day <= options.today;
  });

  /** Fecha exacta del gasto (YYYY-MM-DD); vacía mientras falte elegirla. */
  readonly expenseDate = computed<string | null>(() => {
    const options = this.options();
    if (!options) return null;
    if (this.selected() === 'termination') return options.termination_date;
    if (this.selected() === 'approval') return options.today;
    return this.customInRange() ? this.customDate() : null;
  });

  /** El mes elegido está cerrado; sin `period`, su año también y no se reabre. */
  readonly closed = computed(() => {
    const options = this.options();
    const day = this.expenseDate();
    if (!options || !day) return null;
    const year = Number(day.slice(0, 4));
    if (options.locked_years.includes(year)) {
      return { month: monthOf(day), period: null, year };
    }
    const period = options.closed_months.find(
      (month) => month.start_date <= day && day <= month.end_date,
    );
    return period ? { month: monthOf(day), period, year } : null;
  });

  readonly closedHelp = computed(() => {
    const closed = this.closed();
    if (!closed) return '';
    if (!closed.period) return `${yearLockedNotice([closed.year])}. Elige otro mes para el gasto.`;
    return this.canReopen()
      ? 'Elige otro mes para el gasto, o reábrelo.'
      : 'Elige otro mes para el gasto, o pide al dueño o a un administrador que lo reabra.';
  });

  readonly canConfirm = computed(
    () => !!this.expenseDate() && !this.closed() && !this.loading(),
  );

  constructor() {
    // Cada apertura empieza de cero, con las fechas y los cierres de ese momento.
    effect(() => {
      const id = this.openSettlementId();
      untracked(() => {
        this.loadRequest?.unsubscribe();
        this.options.set(null);
        this.reopenOpen.set(false);
        this.customDate.set('');
        if (id) this.load(true);
      });
    });
  }

  load(suggest = !this.options()): void {
    const id = this.settlement()?.id;
    if (!id) return;
    this.loadError.set(null);
    this.loadRequest?.unsubscribe();
    this.loadRequest = this.payroll
      .getSettlementExpenseDateOptions(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => {
          this.options.set(data);
          if (suggest) {
            this.selected.set(data.termination_available ? 'termination' : 'approval');
          }
        },
        error: (error: unknown) => {
          this.options.set(null);
          this.loadError.set(parseApiError(error).userMessage);
        },
      });
  }

  confirm(): void {
    const expense_date = this.expenseDate();
    if (!this.canConfirm() || !expense_date) return;
    this.confirmed.emit({ expense_month: this.selected(), expense_date });
  }

  openReopen(): void {
    this.reopening.set(this.closed()?.period ?? null);
    this.reopenError.set(null);
    this.reopenOpen.set(true);
  }

  reopen(reason: string): void {
    const period = this.reopening();
    if (!period) return;
    this.reopenLoading.set(true);
    this.reopenError.set(null);
    this.accounting
      .reopenFiscalPeriod(period.id, reason)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.reopenLoading.set(false);
          this.reopenOpen.set(false);
          this.toast.success('Mes reabierto');
          this.load(false);
        },
        error: (error: unknown) => {
          this.reopenLoading.set(false);
          this.reopenError.set(parseApiError(error).userMessage);
        },
      });
  }
}
