import { Component, inject, signal, computed } from '@angular/core';
import { Store } from '@ngrx/store';
import { toSignal } from '@angular/core/rxjs-interop';

import {
  ChartAccount,
  FiscalPeriod,
  GeneralLedgerReport,
} from '../../../interfaces/accounting.interface';
import {
  selectGeneralLedger,
  selectLeafAccounts,
  selectReportLoading,
  selectFiscalPeriods,
} from '../../../state/selectors/accounting.selectors';
import { loadGeneralLedger } from '../../../state/actions/accounting.actions';
import {
  ButtonComponent,
  CardComponent,
  IconComponent,
  SelectorComponent,
} from '../../../../../../../shared/components/index';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { formatDateOnlyUTC } from '../../../../../../../shared/utils/date.util';
import { UnpostedDocumentsNoticeComponent } from '../shared/unposted-documents-notice.component';

@Component({
  selector: 'vendix-general-ledger',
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
              Saldos por cuenta (mayor)
            </h2>
            <div class="flex flex-col md:flex-row items-stretch md:items-center gap-2 w-full md:w-auto">
              <app-selector
                [options]="periodOptions()"
                [value]="selectedPeriodId()"
                placeholder="Seleccionar periodo..."
                (valueChange)="onPeriodChange($event)"
                class="flex-1 md:w-48"
              ></app-selector>
              <app-selector
                [options]="accountOptions()"
                [searchable]="true"
                placeholder="Seleccionar cuenta..."
                searchPlaceholder="Buscar por código o nombre"
                (valueChange)="onAccountChange($event)"
                class="flex-1 md:w-72"
              ></app-selector>
              <app-button variant="outline" size="sm" (clicked)="loadReport()">
                <app-icon name="refresh-cw" [size]="14" slot="icon"></app-icon>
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

            <div class="mb-3">
              <p class="text-sm text-text-primary">
                <span class="font-mono text-text-secondary">{{ report.account.code }}</span>
                <span class="font-bold ml-2">{{ report.account.name }}</span>
              </p>
            </div>

            <div
              class="bg-[var(--color-surface)] rounded-xl shadow-[0_2px_8px_rgba(0,0,0,0.07)] border border-border overflow-hidden"
            >
              <div
                class="hidden md:grid md:grid-cols-12 gap-2 px-4 py-2 bg-[var(--color-surface-secondary)]
                          text-xs font-semibold text-text-secondary uppercase border-b border-border"
              >
                <div class="col-span-2">Fecha</div>
                <div class="col-span-2">Asiento</div>
                <div class="col-span-3">Descripción</div>
                <div class="col-span-2 text-right">Débito</div>
                <div class="col-span-1 text-right">Crédito</div>
                <div class="col-span-2 text-right">Saldo</div>
              </div>

              <!-- Opening balance -->
              <div class="px-4 py-2 flex justify-between items-center border-b border-border bg-[var(--color-surface-secondary)]">
                <span class="text-sm font-semibold text-text-primary">Saldo inicial</span>
                <span class="text-sm font-mono font-bold">{{ report.opening_balance | currency }}</span>
              </div>

              @if (report.lines.length === 0) {
                <div class="flex flex-col items-center justify-center py-12 text-text-secondary">
                  <app-icon name="book" [size]="40"></app-icon>
                  <p class="mt-3 text-sm">No hay movimientos de esta cuenta en el periodo</p>
                </div>
              } @else {
                <div class="divide-y divide-border">
                  @for (line of report.lines; track line.line_id) {
                    <!-- Mobile -->
                    <div class="md:hidden p-3">
                      <div class="flex justify-between items-start">
                        <div>
                          <p class="text-xs text-text-secondary">
                            {{ dateLabel(line.entry_date) }} - {{ line.entry_number }}
                          </p>
                          <p class="text-sm">{{ line.line_description || line.entry_description }}</p>
                          @if (line.third_party_name) {
                            <p class="text-xs text-text-secondary">{{ line.third_party_name }}</p>
                          }
                        </div>
                        <div class="text-right">
                          @if (line.debit_amount > 0) {
                            <p class="text-xs text-[var(--color-info)]">D: {{ line.debit_amount | currency }}</p>
                          }
                          @if (line.credit_amount > 0) {
                            <p class="text-xs text-success">C: {{ line.credit_amount | currency }}</p>
                          }
                          <p class="text-sm font-bold font-mono">{{ line.running_balance | currency }}</p>
                        </div>
                      </div>
                    </div>
                    <!-- Desktop -->
                    <div
                      class="hidden md:grid md:grid-cols-12 gap-2 px-4 py-2 items-center hover:bg-[var(--color-surface-secondary)] transition-colors"
                    >
                      <div class="col-span-2 text-sm text-gray-600">{{ dateLabel(line.entry_date) }}</div>
                      <div class="col-span-2 text-sm font-mono text-text-secondary">{{ line.entry_number }}</div>
                      <div class="col-span-3 text-sm truncate">
                        {{ line.line_description || line.entry_description }}
                        @if (line.third_party_name) {
                          <span class="block text-xs text-text-secondary">{{ line.third_party_name }}</span>
                        }
                      </div>
                      <div class="col-span-2 text-right text-sm font-mono">
                        @if (line.debit_amount > 0) { {{ line.debit_amount | currency }} } @else { - }
                      </div>
                      <div class="col-span-1 text-right text-sm font-mono">
                        @if (line.credit_amount > 0) { {{ line.credit_amount | currency }} } @else { - }
                      </div>
                      <div class="col-span-2 text-right text-sm font-mono font-bold">
                        {{ line.running_balance | currency }}
                      </div>
                    </div>
                  }
                </div>
              }

              <!-- Totals -->
              <div class="px-4 py-3 bg-[var(--color-surface-secondary)] border-t border-border flex flex-wrap gap-x-6 gap-y-1 justify-end text-sm">
                <span>Débito: <span class="font-mono font-bold">{{ report.totals.total_debit | currency }}</span></span>
                <span>Crédito: <span class="font-mono font-bold">{{ report.totals.total_credit | currency }}</span></span>
                <span>Saldo final: <span class="font-mono font-bold">{{ report.closing_balance | currency }}</span></span>
              </div>
            </div>
          } @else {
            <div
              class="flex flex-col items-center justify-center py-16 text-text-secondary"
            >
              <app-icon name="book" [size]="48"></app-icon>
              <p class="mt-4">Selecciona un periodo y una cuenta para generar el reporte</p>
            </div>
          }
        </div>
      </app-card>
    </div>
  `,
})
export class GeneralLedgerComponent {
  private store = inject(Store);

  readonly report = toSignal(this.store.select(selectGeneralLedger), {
    initialValue: null as GeneralLedgerReport | null,
  });
  readonly loading = toSignal(this.store.select(selectReportLoading), {
    initialValue: false,
  });
  readonly periods = toSignal(this.store.select(selectFiscalPeriods), {
    initialValue: [] as FiscalPeriod[],
  });
  readonly accounts = toSignal(this.store.select(selectLeafAccounts), {
    initialValue: [] as ChartAccount[],
  });

  readonly selectedPeriodId = signal<number | null>(null);
  readonly selectedAccountId = signal<number | null>(null);

  readonly periodOptions = computed(() =>
    this.periods().map((p) => ({ value: p.id, label: p.name })),
  );
  readonly accountOptions = computed(() =>
    this.accounts().map((a) => ({
      value: a.id,
      label: `${a.code} — ${a.name}`,
    })),
  );

  onPeriodChange(value: string | number | null): void {
    this.selectedPeriodId.set(toId(value));
    this.loadReport();
  }

  onAccountChange(value: string | number | null): void {
    this.selectedAccountId.set(toId(value));
    this.loadReport();
  }

  loadReport(): void {
    const periodId = this.selectedPeriodId();
    const accountId = this.selectedAccountId();
    if (periodId && accountId) {
      this.store.dispatch(
        loadGeneralLedger({
          query: { fiscal_period_id: periodId, account_id: accountId },
        }),
      );
    }
  }

  dateLabel(value: string): string {
    return value ? formatDateOnlyUTC(value) : '';
  }
}

function toId(value: string | number | null): number | null {
  if (value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
