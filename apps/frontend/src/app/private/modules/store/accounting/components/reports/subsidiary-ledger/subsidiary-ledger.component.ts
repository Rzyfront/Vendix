import { Component, TemplateRef, inject, signal, computed, viewChild } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';

import { environment } from '../../../../../../../../environments/environment';
import {
  ButtonComponent,
  CardComponent,
  DateRangePickerComponent,
  IconComponent,
  InputComponent,
  ResponsiveDataViewComponent,
} from '../../../../../../../shared/components/index';
import type { ItemListCardConfig, TableColumn } from '../../../../../../../shared/components/index';
import { ReportDownloadService } from '../../../../../../../shared/services/report-download.service';
import { ExportButtonComponent } from '../../../../analytics/components/export-button/export-button.component';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { formatDateOnlyUTC } from '../../../../../../../shared/utils/date.util';
import { AuxiliaryLedgerLine, AuxiliaryLedgerReport } from '../../../interfaces/accounting.interface';
import { EntrySourceLinkComponent } from '../../journal-entries/entry-source-link/entry-source-link.component';
import { ThirdPartyPickerComponent } from '../../shared/third-party-picker/third-party-picker.component';
import { CostCenterFilterComponent } from '../../shared/cost-center-filter/cost-center-filter.component';
import {
  ACCOUNTING_FILTER_LABELS,
  AUXILIARY_LEDGER_LABELS,
} from '../../shared/accounting-filter.labels';

interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
}

/**
 * FT2 · RT4.1: libro auxiliar (art. 48-55 C.Co) por cuenta (con subcuentas) y
 * por tercero (NIT o nombre, nunca id), combinables. Por cuenta muestra saldo
 * inicial, cada movimiento con su documento origen enlazado y saldo final
 * según su naturaleza. Lee GET /store/accounting/reports/auxiliary-ledger.
 */
@Component({
  selector: 'vendix-subsidiary-ledger',
  standalone: true,
  imports: [
    ExportButtonComponent,
    ButtonComponent,
    CardComponent,
    DateRangePickerComponent,
    IconComponent,
    InputComponent,
    ResponsiveDataViewComponent,
    EntrySourceLinkComponent,
    ThirdPartyPickerComponent,
    CostCenterFilterComponent,
  ],
  template: `
    <div class="w-full">
      <app-card [responsive]="true" [padding]="false" customClasses="md:min-h-[400px]">
        <div
          class="sticky top-0 z-10 bg-background px-2 py-1.5 -mt-[5px]
                 md:mt-0 md:static md:bg-transparent md:px-4 md:py-4 md:border-b md:border-border"
        >
          <div class="flex flex-col gap-3">
            <div class="flex items-center justify-between">
              <h2 class="text-[13px] font-bold text-gray-600 tracking-wide md:text-lg md:font-semibold md:text-text-primary">
                {{ labels.title }}
              </h2>
              <div class="flex items-center gap-2">
                <vendix-export-button [loading]="exporting()" [disabled]="!report()" (export)="exportReport()" />
                <app-button variant="outline" size="sm" [disabled]="!canQuery()" (clicked)="loadReport()">
                  <app-icon name="refresh-cw" [size]="14" slot="icon"></app-icon>
                </app-button>
              </div>
            </div>
            <p class="text-xs text-text-secondary">{{ labels.hint }}</p>

            <div class="grid grid-cols-1 gap-2 md:grid-cols-6 md:items-end">
              <app-input
                data-testid="ledger-account"
                [label]="filterLabels.account"
                [placeholder]="filterLabels.account_placeholder"
                [maxlength]="20"
                (inputChange)="accountCode.set($event)"
              ></app-input>
              <div class="md:col-span-2">
                <vendix-third-party-picker
                  scope="store"
                  [value]="thirdParty()"
                  (valueChange)="thirdParty.set($event)"
                  (picked)="thirdPartyLabel.set($event?.display ?? null)"
                ></vendix-third-party-picker>
              </div>
              <vendix-cost-center-filter
                [value]="costCenter()"
                (valueChange)="costCenter.set($event)"
              ></vendix-cost-center-filter>
              <app-date-range-picker
                class="md:col-span-2"
                [label]="filterLabels.date_range"
                [block]="true"
                [initialFrom]="dateFrom()"
                [initialTo]="dateTo()"
                (dateRangeChange)="dateFrom.set($event.from); dateTo.set($event.to)"
              ></app-date-range-picker>
            </div>
            <div class="flex justify-end">
              <app-button
                variant="primary"
                size="sm"
                data-testid="ledger-query"
                [disabled]="!canQuery()"
                (clicked)="loadReport()"
              >
                {{ labels.query }}
              </app-button>
            </div>
          </div>
        </div>

        <div class="relative p-2 md:p-4">
          @if (loading()) {
            <div class="absolute inset-0 z-10 flex items-center justify-center bg-[color-mix(in_srgb,var(--color-surface)_50%,transparent)]">
              <div class="h-8 w-8 animate-spin rounded-full border-b-2 border-[var(--color-primary)]"></div>
            </div>
          }

          @if (errorMessage(); as err) {
            <div class="flex flex-col items-center justify-center py-10 text-error">
              <app-icon name="alert-triangle" [size]="32"></app-icon>
              <p class="mt-2 text-sm">{{ err }}</p>
            </div>
          } @else if (report(); as r) {
            <div class="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-sm text-gray-600" data-testid="ledger-heading">
              @if (r.account) {
                <span>{{ labels.account_heading }}: <span class="font-mono font-bold">{{ r.account.code }}</span> — {{ r.account.name }}</span>
              }
              @if (r.third_party) {
                <span>{{ filterLabels.third_party }}: <span class="font-bold">{{ thirdPartyLabel() ?? r.third_party.display }}</span></span>
              }
              @if (r.cost_center) {
                <span>{{ filterLabels.cost_center }}: <span class="font-bold">{{ r.cost_center.name }}</span></span>
              }
            </div>

            @if (r.lines_truncated) {
              <div class="mb-3 rounded-lg border border-warning bg-warning-light px-3 py-2 text-xs" data-testid="ledger-truncated">
                {{ truncatedMessage() }}
              </div>
            }

            @if (r.accounts.length === 0) {
              <div class="flex flex-col items-center justify-center py-16 text-text-secondary">
                <app-icon name="book-open" [size]="48"></app-icon>
                <p class="mt-4">{{ labels.empty }}</p>
              </div>
            }

            <div class="space-y-4">
              @for (section of r.accounts; track section.account_code) {
                <div
                  class="overflow-hidden rounded-xl border border-border bg-[var(--color-surface)] shadow-[0_2px_8px_rgba(0,0,0,0.07)]"
                  data-testid="ledger-account-section"
                >
                  <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-[var(--color-surface-secondary)] px-4 py-3">
                    <div class="flex items-center gap-2">
                      <span class="font-mono text-sm text-text-secondary">{{ section.account_code }}</span>
                      <span class="text-sm font-bold text-text-primary">{{ section.account_name }}</span>
                      <span class="rounded bg-[var(--color-primary-light)] px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-[var(--color-primary)]">
                        {{ labels.nature }}: {{ section.nature_label }}
                      </span>
                    </div>
                    <span class="text-sm">
                      {{ labels.opening_balance }}:
                      <span class="font-mono font-bold" data-testid="ledger-opening">{{ money(section.opening_balance) }}</span>
                    </span>
                  </div>

                  <app-responsive-data-view
                    [data]="section.lines"
                    [columns]="lineColumns()"
                    [cardConfig]="lineCardConfig"
                    [loading]="false"
                    [emptyMessage]="labels.empty"
                    emptyIcon="book-open"
                  ></app-responsive-data-view>

                  <div class="flex flex-wrap justify-end gap-4 border-t border-border px-4 py-2 font-mono text-sm font-semibold">
                    <span>{{ labels.total_debit }}: {{ money(section.total_debit) }}</span>
                    <span>{{ labels.total_credit }}: {{ money(section.total_credit) }}</span>
                    <span>
                      {{ labels.closing_balance }}:
                      <span data-testid="ledger-closing">{{ money(section.closing_balance) }}</span>
                    </span>
                  </div>
                </div>
              }
            </div>

            @if (r.accounts.length > 1) {
              <div class="mt-3 flex flex-wrap justify-end gap-4 font-mono text-sm" data-testid="ledger-totals">
                <span>{{ labels.opening_balance }}: {{ money(r.totals.opening_balance) }}</span>
                <span>{{ labels.total_debit }}: {{ money(r.totals.total_debit) }}</span>
                <span>{{ labels.total_credit }}: {{ money(r.totals.total_credit) }}</span>
                <span class="font-bold">{{ labels.closing_balance }}: {{ money(r.totals.closing_balance) }}</span>
              </div>
            }
          } @else {
            <div class="flex flex-col items-center justify-center py-16 text-text-secondary">
              <app-icon name="book-open" [size]="48"></app-icon>
              <p class="mt-4">{{ labels.start }}</p>
            </div>
          }
        </div>
      </app-card>

      <ng-template #sourceCell let-row>
        <vendix-entry-source-link [source]="row.source" />
      </ng-template>
    </div>
  `,
})
export class SubsidiaryLedgerComponent {
  private readonly http = inject(HttpClient);
  private readonly downloads = inject(ReportDownloadService);
  private readonly currencyFormat = inject(CurrencyFormatService);

  protected readonly labels = AUXILIARY_LEDGER_LABELS;
  protected readonly filterLabels = ACCOUNTING_FILTER_LABELS;

  readonly accountCode = signal('');
  /** NIT (o nombre) del tercero elegido en el buscador; nunca un id. */
  readonly thirdParty = signal<string | null>(null);
  readonly thirdPartyLabel = signal<string | null>(null);
  /** FV6 fix1: código del centro de costo; nunca un id. */
  readonly costCenter = signal('');
  readonly dateFrom = signal<string | null>(null);
  readonly dateTo = signal<string | null>(null);

  readonly loading = signal(false);
  readonly exporting = signal(false);
  /** Filtros de lo que está en pantalla: el Excel usa estos, no los que se estén editando. */
  private readonly appliedParams = signal(new HttpParams());
  readonly errorMessage = signal<string | null>(null);
  readonly report = signal<AuxiliaryLedgerReport | null>(null);

  private readonly sourceCell = viewChild<TemplateRef<unknown>>('sourceCell');

  /** Columnas de los movimientos (tabla en escritorio, tarjetas en móvil). */
  readonly lineColumns = computed<TableColumn[]>(() => [
    { key: 'entry_date', label: this.labels.columns.date, transform: (v) => this.date(v) },
    { key: 'entry_number', label: this.labels.columns.entry },
    { key: 'source', label: this.labels.columns.source, template: this.sourceCell() },
    { key: 'third_party_display', label: this.labels.columns.third_party, defaultValue: '—' },
    { key: 'store_name', label: this.labels.columns.store, defaultValue: '—' },
    { key: 'cost_center_name', label: this.labels.columns.cost_center, defaultValue: '—' },
    {
      key: 'line_description',
      label: this.labels.columns.description,
      transform: (_v, row?: AuxiliaryLedgerLine) => this.description(row),
    },
    { key: 'debit_amount', label: this.labels.columns.debit, align: 'right', transform: (v) => this.amount(v) },
    { key: 'credit_amount', label: this.labels.columns.credit, align: 'right', transform: (v) => this.amount(v) },
    { key: 'running_balance', label: this.labels.columns.balance, align: 'right', transform: (v) => this.money(v) },
  ]);

  readonly lineCardConfig: ItemListCardConfig = {
    titleKey: 'entry_number',
    subtitleTransform: (row: AuxiliaryLedgerLine) =>
      [this.date(row.entry_date), row.source?.display].filter(Boolean).join(' · '),
    noteTransform: (row: AuxiliaryLedgerLine) =>
      [row.third_party_display, row.store_name, row.cost_center_name, this.description(row)].filter((v) => v && v !== '—').join(' · '),
    detailKeys: [
      { key: 'debit_amount', label: this.labels.columns.debit, icon: 'arrow-down-circle', transform: (v) => this.amount(v) },
      { key: 'credit_amount', label: this.labels.columns.credit, icon: 'arrow-up-circle', transform: (v) => this.amount(v) },
    ],
    footerKey: 'running_balance',
    footerLabel: this.labels.columns.balance,
    footerTransform: (v) => this.money(v),
  };

  readonly canQuery = computed(
    () => this.accountCode().trim().length > 0 || !!this.thirdParty() || !!this.costCenter(),
  );
  readonly truncatedMessage = computed(() =>
    this.labels.truncated(String(this.report()?.line_limit ?? '').replace(/\B(?=(\d{3})+(?!\d))/g, '.')),
  );

  exportReport(): void {
    const params = this.appliedParams();
    const from = params.get('date_from');
    const to = params.get('date_to');
    this.downloads.download(
      this.http.get(`${environment.apiUrl}/store/accounting/reports/auxiliary-ledger/export`, {
        params,
        responseType: 'blob',
      }),
      { base: 'libro_auxiliar', range: from && to ? { start_date: from, end_date: to } : null },
      this.exporting,
    );
  }

  money(value: number): string {
    return this.currencyFormat.format(Number(value) || 0);
  }

  date(value: string | null): string {
    return value ? formatDateOnlyUTC(value) : '—';
  }

  private amount(value: number): string {
    return Number(value) > 0 ? this.money(value) : '—';
  }

  private description(row: AuxiliaryLedgerLine | undefined): string {
    return row?.line_description || row?.entry_description || '—';
  }

  async loadReport(): Promise<void> {
    if (!this.canQuery()) return;
    this.loading.set(true);
    this.errorMessage.set(null);

    let params = new HttpParams();
    const account = this.accountCode().trim();
    if (account) params = params.set('account_code', account);
    if (this.thirdParty()) params = params.set('third_party', this.thirdParty()!);
    if (this.costCenter()) params = params.set('cost_center', this.costCenter());
    if (this.dateFrom()) params = params.set('date_from', this.dateFrom()!);
    if (this.dateTo()) params = params.set('date_to', this.dateTo()!);

    try {
      const response = await firstValueFrom(
        this.http.get<ApiResponse<AuxiliaryLedgerReport>>(
          `${environment.apiUrl}/store/accounting/reports/auxiliary-ledger`,
          { params },
        ),
      );
      this.report.set(response.data);
      this.appliedParams.set(params);
    } catch (err: any) {
      this.report.set(null);
      this.errorMessage.set(err?.error?.message || this.labels.error);
    } finally {
      this.loading.set(false);
    }
  }
}

