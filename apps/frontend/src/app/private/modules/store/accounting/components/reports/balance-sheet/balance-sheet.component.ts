import { Component, inject, signal, computed } from '@angular/core';
import { Store } from '@ngrx/store';
import { toSignal } from '@angular/core/rxjs-interop';

import {
  FiscalPeriod,
  BalanceSheetReport,
} from '../../../interfaces/accounting.interface';
import {
  selectBalanceSheet,
  selectReportLoading,
  selectFiscalPeriods,
} from '../../../state/selectors/accounting.selectors';
import { loadBalanceSheet } from '../../../state/actions/accounting.actions';
import {
  ButtonComponent,
  CardComponent,
  IconComponent,
  SelectorComponent,
} from '../../../../../../../shared/components/index';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { formatDateOnlyUTC } from '../../../../../../../shared/utils/date.util';
import { UnpostedDocumentsNoticeComponent } from '../shared/unposted-documents-notice.component';
import { accountRowKey } from '../shared/report-labels';
import { ReportAccountRow } from '../../../interfaces/accounting.interface';

@Component({
  selector: 'vendix-balance-sheet',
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
              Balance General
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
            @if (report.basis?.cut_off_date; as cutOff) {
              <p class="mb-3 text-xs text-text-secondary">
                Saldos acumulados al {{ dateLabel(cutOff) }}
              </p>
            }
            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <!-- Assets -->
              <div
                class="bg-[var(--color-surface)] rounded-xl shadow-[0_2px_8px_rgba(0,0,0,0.07)] border border-border overflow-hidden"
              >
                <div class="px-4 py-3 bg-[var(--color-info-light)] border-b border-border">
                  <h3 class="text-sm font-bold text-[var(--color-info)] uppercase">
                    Activos
                  </h3>
                </div>
                @if (report.assets.accounts.length) {
                  <div class="divide-y divide-border">
                    @for (row of report.assets.accounts; track trackKey(row)) {
                      <div class="px-4 py-2 flex justify-between items-center">
                        <div>
                          <span class="text-xs font-mono text-text-secondary mr-2">{{
                            row.account_code
                          }}</span>
                          <span class="text-sm">{{ row.account_name }}</span>
                        </div>
                        <span class="text-sm font-mono font-medium">{{
                          row.signed_balance | currency
                        }}</span>
                      </div>
                    }
                  </div>
                }
                <div
                  class="px-4 py-3 bg-[var(--color-info-light)] border-t border-border flex justify-between"
                >
                  <span class="text-sm font-bold text-[var(--color-info)]"
                    >Total Activos</span
                  >
                  <span class="text-sm font-mono font-bold text-[var(--color-info)]">{{
                    report.assets.total | currency
                  }}</span>
                </div>
              </div>

              <!-- Liabilities + Equity -->
              <div class="space-y-4">
                <!-- Liabilities -->
                <div
                  class="bg-[var(--color-surface)] rounded-xl shadow-[0_2px_8px_rgba(0,0,0,0.07)] border border-border overflow-hidden"
                >
                  <div class="px-4 py-3 bg-warning-light border-b border-border">
                    <h3 class="text-sm font-bold text-warning uppercase">
                      Pasivos
                    </h3>
                  </div>
                  @if (report.liabilities.accounts.length) {
                    <div class="divide-y divide-border">
                      @for (
                        row of report.liabilities.accounts;
                        track trackKey(row)
                      ) {
                        <div
                          class="px-4 py-2 flex justify-between items-center"
                        >
                          <div>
                            <span
                              class="text-xs font-mono text-text-secondary mr-2"
                              >{{ row.account_code }}</span
                            >
                            <span class="text-sm">{{ row.account_name }}</span>
                          </div>
                          <span class="text-sm font-mono font-medium">{{
                            row.signed_balance | currency
                          }}</span>
                        </div>
                      }
                    </div>
                  }
                  <div
                    class="px-4 py-3 bg-warning-light border-t border-border flex justify-between"
                  >
                    <span class="text-sm font-bold text-warning"
                      >Total Pasivos</span
                    >
                    <span class="text-sm font-mono font-bold text-warning">{{
                      report.liabilities.total | currency
                    }}</span>
                  </div>
                </div>

                <!-- Equity -->
                <div
                  class="bg-[var(--color-surface)] rounded-xl shadow-[0_2px_8px_rgba(0,0,0,0.07)] border border-border overflow-hidden"
                >
                  <div class="px-4 py-3 bg-purple-50 border-b border-border">
                    <h3 class="text-sm font-bold text-purple-800 uppercase">
                      Patrimonio
                    </h3>
                  </div>
                  @if (report.equity.accounts.length) {
                    <div class="divide-y divide-border">
                      @for (
                        row of report.equity.accounts;
                        track trackKey(row)
                      ) {
                        <div
                          class="px-4 py-2 flex justify-between items-center"
                        >
                          <div>
                            <span
                              class="text-xs font-mono text-text-secondary mr-2"
                              >{{ row.account_code }}</span
                            >
                            <span class="text-sm">{{ row.account_name }}</span>
                          </div>
                          <span class="text-sm font-mono font-medium">{{
                            row.signed_balance | currency
                          }}</span>
                        </div>
                      }
                    </div>
                  }
                  @if (report.result_of_the_year; as result) {
                    <p class="px-4 py-2 text-xs text-text-secondary border-t border-border">
                      Incluye el resultado del ejercicio {{ result.year }}:
                      {{ result.current | currency }}
                      @if (result.prior_unclosed) {
                        · ejercicios anteriores sin cerrar: {{ result.prior_unclosed | currency }}
                      }
                    </p>
                  }
                  <div
                    class="px-4 py-3 bg-purple-50 border-t border-border flex justify-between"
                  >
                    <span class="text-sm font-bold text-purple-800"
                      >Total Patrimonio</span
                    >
                    <span class="text-sm font-mono font-bold text-purple-800">{{
                      report.equity.total | currency
                    }}</span>
                  </div>
                </div>
              </div>
            </div>

            <!-- Balance Check -->
            <div
              class="mt-4 p-4 rounded-lg border"
              [class]="
                report.balance_check.is_balanced
                  ? 'bg-success-light border-success'
                  : 'bg-error-light border-error'
              "
            >
              <div class="flex items-center justify-between">
                <div class="flex items-center gap-2">
                  <app-icon
                    [name]="report.balance_check.is_balanced ? 'check-circle' : 'alert-circle'"
                    [size]="20"
                    [class]="report.balance_check.is_balanced ? 'text-success' : 'text-error'"
                  ></app-icon>
                  <span
                    class="text-sm font-medium"
                    [class]="report.balance_check.is_balanced ? 'text-success' : 'text-error'"
                  >
                    {{
                      report.balance_check.is_balanced
                        ? 'Balanceado'
                        : 'No cuadra por ' + (report.balance_check.difference | currency)
                    }}
                  </span>
                </div>
                <div class="text-right text-sm font-mono">
                  <span class="text-text-secondary">Pasivo + Patrimonio: </span>
                  <span class="font-bold">{{
                    report.balance_check.total_liabilities_and_equity | currency
                  }}</span>
                </div>
              </div>
            </div>

            <!-- Memorandum accounts (informative only; never added to totals) -->
            @if (report.memorandum_accounts; as memo) {
              @if (memo.accounts.length) {
                <div
                  class="mt-4 bg-[var(--color-surface)] rounded-xl border border-border overflow-hidden"
                >
                  <div class="px-4 py-3 bg-[var(--color-surface-secondary)] border-b border-border">
                    <h3 class="text-sm font-bold text-text-primary uppercase">
                      Cuentas de orden (informativas)
                    </h3>
                    <p class="text-xs text-text-secondary mt-1">{{ memo.note }}</p>
                  </div>
                  <div class="divide-y divide-border">
                    @for (row of memo.accounts; track trackKey(row)) {
                      <div class="px-4 py-2 flex justify-between items-center">
                        <div>
                          <span class="text-xs font-mono text-text-secondary mr-2">{{ row.account_code }}</span>
                          <span class="text-sm">{{ row.account_name }}</span>
                        </div>
                        <span class="text-sm font-mono font-medium">{{
                          row.signed_balance | currency
                        }}</span>
                      </div>
                    }
                  </div>
                </div>
              }
            }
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
export class BalanceSheetComponent {
  private store = inject(Store);

  // Signal-based state
  readonly report = toSignal(this.store.select(selectBalanceSheet), {
    initialValue: null as BalanceSheetReport | null,
  });
  readonly loading = toSignal(this.store.select(selectReportLoading), {
    initialValue: false,
  });
  readonly periods = toSignal(this.store.select(selectFiscalPeriods), {
    initialValue: [] as FiscalPeriod[],
  });

  // ✅ Migrated to signals (Section 9 — antipatrón variables planas)
  readonly selectedPeriodId = signal<number | null>(null);
  readonly periodOptions = computed(() =>
    this.periods().map((p) => ({
      value: p.id,
      label: p.name,
    }))
  );

  onPeriodChange(value: string | number | null): void {
    this.selectedPeriodId.set(value === null || value === '' ? null : Number(value));
    this.loadReport();
  }

  loadReport(): void {
    const periodId = this.selectedPeriodId();
    if (periodId) {
      this.store.dispatch(
        loadBalanceSheet({
          query: { fiscal_period_id: periodId },
        }),
      );
    }
  }

  trackKey(row: ReportAccountRow): string {
    return accountRowKey(row);
  }

  dateLabel(value: string): string {
    return formatDateOnlyUTC(value);
  }
}
