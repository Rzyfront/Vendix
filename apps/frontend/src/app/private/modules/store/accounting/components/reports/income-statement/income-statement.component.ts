import { Component, inject, computed, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';

import {
  FiscalPeriod,
  IncomeStatementReport,
} from '../../../interfaces/accounting.interface';
import {
  selectIncomeStatement,
  selectReportLoading,
  selectFiscalPeriods,
} from '../../../state/selectors/accounting.selectors';
import { loadIncomeStatement } from '../../../state/actions/accounting.actions';
import {
  ButtonComponent,
  CardComponent,
  IconComponent,
  SelectorComponent,
} from '../../../../../../../shared/components/index';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { UnpostedDocumentsNoticeComponent } from '../shared/unposted-documents-notice.component';
import { accountRowKey } from '../shared/report-labels';
import { ReportAccountRow } from '../../../interfaces/accounting.interface';

@Component({
  selector: 'vendix-income-statement',
  standalone: true,
  imports: [
    CurrencyPipe,
    UnpostedDocumentsNoticeComponent,
    ButtonComponent,
    CardComponent,
    IconComponent,
    SelectorComponent,
  ],
  template: `
    <div class="w-full">
      <!-- Unified Container -->
      <app-card
        [responsive]="true"
        [padding]="false"
        customClasses="md:min-h-[400px]"
      >
        <!-- Header -->
        <div
          class="sticky top-0 z-10 bg-background px-2 py-1.5 -mt-[5px]
                    md:mt-0 md:static md:bg-transparent md:px-4 md:py-4 md:border-b md:border-border"
        >
          <div
            class="flex flex-col gap-2 md:flex-row md:justify-between md:items-center md:gap-4"
          >
            <h2
              class="text-[13px] font-bold text-gray-600 tracking-wide
                       md:text-lg md:font-semibold md:text-text-primary"
            >
              Estado de Resultados
            </h2>
            <div class="flex items-center gap-2 w-full md:w-auto">
              <app-selector
                [options]="periodOptions()"
                [value]="selectedPeriodId()"
                placeholder="Seleccionar periodo..."
                (valueChange)="onPeriodChange($event)"
                class="flex-1 md:w-48"
              ></app-selector>
              <app-button variant="outline" size="sm" (clicked)="loadReport()">
                <app-icon name="refresh-cw" [size]="14" slot="icon" ></app-icon>
              </app-button>
              <ng-content select="[reportActions]"></ng-content>
            </div>
          </div>
        </div>

        <!-- Data Content -->
        <div class="relative p-2 md:p-4">
          @if (loading()) {
            <div
              class="absolute inset-0 bg-[color-mix(in_srgb,var(--color-surface)_50%,transparent)] z-10 flex items-center justify-center"
            >
              <div
                class="animate-spin rounded-full h-8 w-8 border-b-2 border-[var(--color-primary)]"
              ></div>
            </div>
          }

          @if (report(); as report) {
            <vendix-unposted-documents-notice
              [notice]="report.unposted_documents"
              [fiscalPeriodId]="selectedPeriodId()"
            ></vendix-unposted-documents-notice>
            <div class="space-y-4">
              <div
                class="bg-[var(--color-surface)] rounded-xl shadow-[0_2px_8px_rgba(0,0,0,0.07)] border border-border overflow-hidden"
              >
                <div class="px-4 py-3 bg-success-light border-b border-border">
                  <h3 class="text-sm font-bold text-success uppercase">
                    Ingresos
                  </h3>
                </div>
                @if (report.revenue.accounts.length) {
                  <div class="divide-y divide-border">
                    @for (row of report.revenue.accounts; track trackKey(row)) {
                      <div class="px-4 py-2 flex justify-between items-center">
                        <div>
                          <span class="text-xs font-mono text-text-secondary mr-2">{{ row.account_code }}</span>
                          <span class="text-sm">{{ row.account_name }}</span>
                        </div>
                        <span class="text-sm font-mono font-medium text-success">
                          {{ row.signed_balance | currency }}
                        </span>
                      </div>
                    }
                  </div>
                }
                <div
                  class="px-4 py-3 bg-success-light border-t border-border flex justify-between"
                >
                  <span class="text-sm font-bold text-success">Total Ingresos</span>
                  <span class="text-sm font-mono font-bold text-success">
                    {{ report.revenue.total | currency }}
                  </span>
                </div>
              </div>
              <div
                class="bg-[var(--color-surface)] rounded-xl shadow-[0_2px_8px_rgba(0,0,0,0.07)] border border-border overflow-hidden"
              >
                <div class="px-4 py-3 bg-error-light border-b border-border">
                  <h3 class="text-sm font-bold text-error uppercase">
                    Costo de ventas
                  </h3>
                </div>
                @if (report.cost_of_sales.accounts.length) {
                  <div class="divide-y divide-border">
                    @for (row of report.cost_of_sales.accounts; track trackKey(row)) {
                      <div class="px-4 py-2 flex justify-between items-center">
                        <div>
                          <span class="text-xs font-mono text-text-secondary mr-2">{{ row.account_code }}</span>
                          <span class="text-sm">{{ row.account_name }}</span>
                        </div>
                        <span class="text-sm font-mono font-medium text-error">
                          {{ row.signed_balance | currency }}
                        </span>
                      </div>
                    }
                  </div>
                }
                <div
                  class="px-4 py-3 bg-error-light border-t border-border flex justify-between"
                >
                  <span class="text-sm font-bold text-error">Total Costo de ventas</span>
                  <span class="text-sm font-mono font-bold text-error">
                    {{ report.cost_of_sales.total | currency }}
                  </span>
                </div>
              </div>
              @if (report.production_costs.accounts.length) {
              <div
                class="bg-[var(--color-surface)] rounded-xl shadow-[0_2px_8px_rgba(0,0,0,0.07)] border border-border overflow-hidden"
              >
                <div class="px-4 py-3 bg-error-light border-b border-border">
                  <h3 class="text-sm font-bold text-error uppercase">
                    Costos de producción
                  </h3>
                </div>
                @if (report.production_costs.accounts.length) {
                  <div class="divide-y divide-border">
                    @for (row of report.production_costs.accounts; track trackKey(row)) {
                      <div class="px-4 py-2 flex justify-between items-center">
                        <div>
                          <span class="text-xs font-mono text-text-secondary mr-2">{{ row.account_code }}</span>
                          <span class="text-sm">{{ row.account_name }}</span>
                        </div>
                        <span class="text-sm font-mono font-medium text-error">
                          {{ row.signed_balance | currency }}
                        </span>
                      </div>
                    }
                  </div>
                }
                <div
                  class="px-4 py-3 bg-error-light border-t border-border flex justify-between"
                >
                  <span class="text-sm font-bold text-error">Total Costos de producción</span>
                  <span class="text-sm font-mono font-bold text-error">
                    {{ report.production_costs.total | currency }}
                  </span>
                </div>
              </div>
              }

              <!-- Gross profit -->
              <div class="px-4 py-3 rounded-xl border border-border bg-[var(--color-surface-secondary)] flex justify-between">
                <span class="text-sm font-bold text-text-primary">Utilidad bruta</span>
                <span class="text-sm font-mono font-bold">{{ report.gross_profit | currency }}</span>
              </div>

              <div
                class="bg-[var(--color-surface)] rounded-xl shadow-[0_2px_8px_rgba(0,0,0,0.07)] border border-border overflow-hidden"
              >
                <div class="px-4 py-3 bg-error-light border-b border-border">
                  <h3 class="text-sm font-bold text-error uppercase">
                    Gastos operacionales
                  </h3>
                </div>
                @if (report.operating_expenses.accounts.length) {
                  <div class="divide-y divide-border">
                    @for (row of report.operating_expenses.accounts; track trackKey(row)) {
                      <div class="px-4 py-2 flex justify-between items-center">
                        <div>
                          <span class="text-xs font-mono text-text-secondary mr-2">{{ row.account_code }}</span>
                          <span class="text-sm">{{ row.account_name }}</span>
                        </div>
                        <span class="text-sm font-mono font-medium text-error">
                          {{ row.signed_balance | currency }}
                        </span>
                      </div>
                    }
                  </div>
                }
                <div
                  class="px-4 py-3 bg-error-light border-t border-border flex justify-between"
                >
                  <span class="text-sm font-bold text-error">Total Gastos operacionales</span>
                  <span class="text-sm font-mono font-bold text-error">
                    {{ report.operating_expenses.total | currency }}
                  </span>
                </div>
              </div>

              <!-- Net Income -->
              <div
                class="p-4 rounded-xl border-2"
                [class]="
                  report.net_income >= 0
                    ? 'bg-success-light border-success'
                    : 'bg-error-light border-error'
                "
              >
                <div class="flex items-center justify-between">
                  <div class="flex items-center gap-3">
                    <app-icon
                      [name]="report.net_income >= 0 ? 'trending-up' : 'trending-down'"
                      [size]="24"
                      [class]="report.net_income >= 0 ? 'text-success' : 'text-error'"
                    ></app-icon>
                    <span
                      class="text-lg font-bold"
                      [class]="report.net_income >= 0 ? 'text-success' : 'text-error'"
                    >
                      Resultado del periodo
                    </span>
                  </div>
                  <span
                    class="text-xl font-mono font-bold"
                    [class]="report.net_income >= 0 ? 'text-success' : 'text-error'"
                  >
                    {{ report.net_income | currency }}
                  </span>
                </div>
              </div>
            </div>
          } @else {
            <div
              class="flex flex-col items-center justify-center py-16 text-text-secondary"
            >
              <app-icon name="bar-chart-2" [size]="48"></app-icon>
              <p class="mt-4">Selecciona un periodo para generar el reporte</p>
            </div>
          }
        </div>
      </app-card>
    </div>
  `,
})
export class IncomeStatementComponent {
  private store = inject(Store);

  // State via toSignal
  readonly report = toSignal(this.store.select(selectIncomeStatement), {
    initialValue: null,
  });
  readonly loading = toSignal(this.store.select(selectReportLoading), {
    initialValue: false,
  });
  readonly periods = toSignal(this.store.select(selectFiscalPeriods), {
    initialValue: [] as FiscalPeriod[],
  });

  // ✅ Signals properly configured (already migrated, cleanup unused effect)
  readonly periodOptions = computed(() =>
    this.periods().map((p) => ({
      value: p.id,
      label: p.name,
    })),
  );
  readonly selectedPeriodId = signal<number | null>(null);

  onPeriodChange(value: string | number | null): void {
    this.selectedPeriodId.set(value === null || value === '' ? null : Number(value));
    this.loadReport();
  }

  trackKey(row: ReportAccountRow): string {
    return accountRowKey(row);
  }

  loadReport(): void {
    const periodId = this.selectedPeriodId();
    if (periodId) {
      this.store.dispatch(
        loadIncomeStatement({
          query: { fiscal_period_id: periodId },
        }),
      );
    }
  }
}
