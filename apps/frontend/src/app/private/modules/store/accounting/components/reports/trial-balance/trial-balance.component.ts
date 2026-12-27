import { Component, inject, computed, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';

import {
  FiscalPeriod,
  TrialBalanceReport,
} from '../../../interfaces/accounting.interface';
import {
  selectTrialBalance,
  selectReportLoading,
  selectFiscalPeriods,
} from '../../../state/selectors/accounting.selectors';
import { loadTrialBalance } from '../../../state/actions/accounting.actions';
import {
  ButtonComponent,
  CardComponent,
  IconComponent,
  SelectorComponent,
} from '../../../../../../../shared/components/index';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { UnpostedDocumentsNoticeComponent } from '../shared/unposted-documents-notice.component';
import { accountRowKey, accountTypeLabel } from '../shared/report-labels';
import { ReportAccountRow } from '../../../interfaces/accounting.interface';

@Component({
  selector: 'vendix-trial-balance',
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
              Cuadre de cuentas (balance de prueba)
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
          @if (report(); as r) {
            <vendix-unposted-documents-notice
              [notice]="r.unposted_documents"
              [fiscalPeriodId]="selectedPeriodId()"
            ></vendix-unposted-documents-notice>
          }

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
            <!-- Table Header (desktop) -->
            <div
              class="hidden md:grid md:grid-cols-12 gap-2 px-4 py-3 bg-[var(--color-surface-secondary)] rounded-lg
                        text-xs font-semibold text-text-secondary uppercase mb-1"
            >
              <div class="col-span-2">Código</div>
              <div class="col-span-4">Cuenta</div>
              <div class="col-span-1">Tipo</div>
              <div class="col-span-2 text-right">Débito</div>
              <div class="col-span-2 text-right">Crédito</div>
              <div class="col-span-1 text-right">Saldo</div>
            </div>

            @if (report.accounts.length === 0) {
              <div
                class="flex flex-col items-center justify-center py-16 text-text-secondary"
              >
                <app-icon name="file-text" [size]="48"></app-icon>
                <p class="mt-4">No hay datos para este periodo</p>
              </div>
            } @else {
              <div class="divide-y divide-border">
                @for (row of report.accounts; track trackKey(row)) {
                  <!-- Mobile -->
                  <div
                    class="md:hidden p-3 mx-0.5 my-1 bg-[var(--color-surface)] rounded-2xl shadow-[0_2px_8px_rgba(0,0,0,0.07)]"
                  >
                    <div class="flex justify-between items-start">
                      <div>
                        <p class="text-xs font-mono text-text-secondary">
                          {{ row.account_code }}
                        </p>
                        <p class="text-[15px] font-bold text-text-primary">
                          {{ row.account_name }}
                        </p>
                      </div>
                      <div class="text-right">
                        <p
                          class="text-[10px] font-bold uppercase text-text-secondary"
                        >
                          D: {{ row.total_debit | currency }}
                        </p>
                        <p
                          class="text-[10px] font-bold uppercase text-text-secondary"
                        >
                          C: {{ row.total_credit | currency }}
                        </p>
                        <p
                          class="text-sm font-bold font-mono"
                          [class]="
                            row.signed_balance >= 0 ? 'text-[var(--color-info)]' : 'text-error'
                          "
                        >
                          {{ row.signed_balance | currency }}
                        </p>
                      </div>
                    </div>
                  </div>
                  <!-- Desktop -->
                  <div
                    class="hidden md:grid md:grid-cols-12 gap-2 px-4 py-2 items-center hover:bg-[var(--color-surface-secondary)] transition-colors"
                  >
                    <div class="col-span-2 text-sm font-mono text-gray-600">
                      {{ row.account_code }}
                    </div>
                    <div class="col-span-4 text-sm">{{ row.account_name }}</div>
                    <div class="col-span-1 text-xs text-text-secondary">
                      {{ typeLabel(row) }}
                    </div>
                    <div class="col-span-2 text-right text-sm font-mono">
                      {{ row.total_debit | currency }}
                    </div>
                    <div class="col-span-2 text-right text-sm font-mono">
                      {{ row.total_credit | currency }}
                    </div>
                    <div
                      class="col-span-1 text-right text-sm font-mono font-bold"
                      [class]="
                        row.signed_balance >= 0 ? 'text-[var(--color-info)]' : 'text-error'
                      "
                    >
                      {{ row.signed_balance | currency }}
                    </div>
                  </div>
                }
              </div>

              <!-- Totals -->
              <div
                class="grid grid-cols-12 gap-2 px-4 py-3 bg-[var(--color-surface-secondary)] rounded-lg mt-2"
              >
                <div class="col-span-7 text-sm font-bold text-text-primary">
                  TOTALES
                </div>
                <div class="col-span-2 text-right text-sm font-mono font-bold">
                  {{ report.totals.total_debit | currency }}
                </div>
                <div class="col-span-2 text-right text-sm font-mono font-bold">
                  {{ report.totals.total_credit | currency }}
                </div>
                <div class="col-span-1"></div>
              </div>
              <p
                class="mt-2 px-4 text-sm font-medium"
                [class]="report.totals.is_balanced ? 'text-success' : 'text-error'"
              >
                {{
                  report.totals.is_balanced
                    ? 'Balanceado'
                    : 'No cuadra por ' + (report.totals.difference | currency)
                }}
              </p>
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
export class TrialBalanceComponent {
  private store = inject(Store);

  // State via toSignal
  readonly report = toSignal(this.store.select(selectTrialBalance), {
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

  typeLabel(row: ReportAccountRow): string {
    return accountTypeLabel(row);
  }

  loadReport(): void {
    const periodId = this.selectedPeriodId();
    if (periodId) {
      this.store.dispatch(
        loadTrialBalance({
          query: { fiscal_period_id: periodId },
        }),
      );
    }
  }
}
