import { Component, DestroyRef, computed, effect, inject, signal } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';
import { EMPTY, Subject } from 'rxjs';
import { catchError, map, switchMap } from 'rxjs/operators';

import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  EmptyStateComponent,
  SpinnerComponent,
} from '../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { formatDateOnlyUTC } from '../../../../../../shared/utils/date.util';
import { toApiErrorView } from '../../../../../../core/utils/api-error-view';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { OrganizationStoresService } from '../../../stores/services/organization-stores.service';
import {
  ChartAccountRow,
  FiscalPeriodRow,
  OrgAccountingService,
  OrgBalanceSheetReport,
  OrgFinancialReportKind,
  OrgGeneralLedgerReport,
  OrgIncomeStatementReport,
  OrgReportAccountRow,
  OrgReportMeta,
  OrgTrialBalanceReport,
} from '../../services/org-accounting.service';
import { OrgEstablishmentSelection } from '../../../shared/components/org-fiscal-scope-selector.component';

/** One row of the report, shared by the screen and the download (F9-R12). */
export interface ReportRow {
  kind: 'section' | 'account' | 'total' | 'note';
  cells: Array<string | number | null>;
}

export interface ReportTable {
  headers: string[];
  /** Index of the money columns (formatted on screen, plain in the file). */
  money: number[];
  rows: ReportRow[];
}

const KIND_OPTIONS: Array<{ id: OrgFinancialReportKind; label: string }> = [
  { id: 'trial-balance', label: 'Balance de prueba' },
  { id: 'income-statement', label: 'Estado de resultados' },
  { id: 'balance-sheet', label: 'Balance General' },
  { id: 'general-ledger', label: 'Libro mayor' },
];

type AnyReport =
  | OrgTrialBalanceReport
  | OrgIncomeStatementReport
  | OrgBalanceSheetReport
  | OrgGeneralLedgerReport;

const accountRow = (a: OrgReportAccountRow, value: number): ReportRow => ({
  kind: 'account',
  cells: [a.account_code, a.account_name, value],
});

/** Builds the rows of each report from the API answer (no ids, F9-R13). */
export function buildReportTable(kind: OrgFinancialReportKind, data: AnyReport): ReportTable {
  if (kind === 'trial-balance') {
    const tb = data as OrgTrialBalanceReport;
    return {
      headers: ['Código', 'Cuenta', 'Débito', 'Crédito', 'Saldo'],
      money: [2, 3, 4],
      rows: [
        ...tb.accounts.map((a) => ({
          kind: 'account' as const,
          cells: [a.account_code, a.account_name, a.total_debit, a.total_credit, a.signed_balance ?? a.balance],
        })),
        { kind: 'total', cells: ['', 'Totales', tb.totals.total_debit, tb.totals.total_credit, null] },
      ],
    };
  }

  if (kind === 'income-statement') {
    const is = data as OrgIncomeStatementReport;
    const section = (title: string, s: { accounts: OrgReportAccountRow[]; total: number }): ReportRow[] =>
      s.accounts.length === 0
        ? []
        : [
            { kind: 'section', cells: ['', title, null] },
            ...s.accounts.map((a) => accountRow(a, a.signed_balance ?? 0)),
            { kind: 'total', cells: ['', `Total ${title.toLowerCase()}`, s.total] },
          ];
    return {
      headers: ['Código', 'Cuenta', 'Valor'],
      money: [2],
      rows: [
        ...section('Ingresos', is.revenue),
        ...section('Costo de ventas', is.cost_of_sales),
        ...section('Costos de producción', is.production_costs),
        { kind: 'total', cells: ['', 'Utilidad bruta', is.gross_profit] },
        ...section('Gastos operacionales', is.operating_expenses),
        { kind: 'total', cells: ['', 'Resultado del periodo', is.net_income] },
      ],
    };
  }

  if (kind === 'balance-sheet') {
    const bs = data as OrgBalanceSheetReport;
    const section = (title: string, s: { accounts: OrgReportAccountRow[]; total: number }): ReportRow[] => [
      { kind: 'section', cells: ['', title, null] },
      ...s.accounts.map((a) => accountRow(a, a.signed_balance ?? 0)),
      { kind: 'total', cells: ['', `Total ${title.toLowerCase()}`, s.total] },
    ];
    const memo = bs.memorandum_accounts;
    return {
      headers: ['Código', 'Cuenta', 'Valor'],
      money: [2],
      rows: [
        ...section('Activos', bs.assets),
        ...section('Pasivos', bs.liabilities),
        ...section('Patrimonio', bs.equity),
        { kind: 'total', cells: ['', 'Total pasivo y patrimonio', bs.balance_check.total_liabilities_and_equity] },
        // R3 · DT-61: informative section, outside the totals.
        ...(memo.accounts.length === 0
          ? []
          : [
              { kind: 'section' as const, cells: ['', 'Cuentas de orden (informativas)', null] },
              ...memo.accounts.map((a) => accountRow(a, a.signed_balance ?? 0)),
              { kind: 'note' as const, cells: ['', memo.note, null] },
            ]),
      ],
    };
  }

  const gl = data as OrgGeneralLedgerReport;
  return {
    headers: ['Fecha', 'Asiento', 'Establecimiento', 'Descripción', 'Débito', 'Crédito', 'Saldo'],
    money: [4, 5, 6],
    rows: [
      { kind: 'total', cells: ['', '', '', 'Saldo inicial', null, null, gl.opening_balance] },
      ...gl.lines.map((l) => ({
        kind: 'account' as const,
        cells: [
          l.entry_date ? formatDateOnlyUTC(l.entry_date) : '',
          l.entry_number,
          l.store?.name ?? 'Sin establecimiento (organización)',
          l.line_description || l.entry_description || '',
          l.debit_amount,
          l.credit_amount,
          l.running_balance,
        ],
      })),
      {
        kind: 'total',
        cells: ['', '', '', 'Totales y saldo final', gl.totals.total_debit, gl.totals.total_credit, gl.closing_balance],
      },
    ],
  };
}

function csvCell(value: string | number | null): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'number' ? value.toFixed(2) : String(value);
  return /[",;\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** CSV with the same figures as the screen: title, scope, period, rows. */
export function reportToCsv(meta: OrgReportMeta, period: string, table: ReportTable): string {
  const lines = [
    [meta.title],
    [`Alcance: ${meta.scope_label}`],
    [`Periodo: ${period}`],
    [],
    table.headers,
    ...table.rows.map((r) => r.cells),
  ];
  return '﻿' + lines.map((cells) => cells.map(csvCell).join(';')).join('\n');
}

export function reportFileName(meta: OrgReportMeta, period: string): string {
  const slug = (text: string) =>
    text
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^A-Za-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase();
  return `${slug(meta.title)}-${slug(period)}.csv`;
}

/**
 * ORG_ADMIN — Contabilidad › Reportes (F9): balance de prueba, estado de
 * resultados, Balance General y libro mayor por establecimiento («Tienda
 * Norte», «Sin establecimiento (organización)») y consolidados («Todos»),
 * según el selector del panel. El título lo da el backend (F9-R7) y la
 * descarga trae las mismas cifras de la pantalla con el nombre del alcance
 * (F9-R12).
 */
@Component({
  selector: 'vendix-org-accounting-reports',
  standalone: true,
  imports: [AlertBannerComponent, ButtonComponent, CardComponent, EmptyStateComponent, SpinnerComponent],
  template: `
    <div class="w-full p-2 md:p-4 space-y-3">
      <app-card>
        <div class="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
          <div class="flex flex-wrap gap-2" role="tablist" aria-label="Reporte">
            @for (option of kindOptions; track option.id) {
              <button
                type="button"
                role="tab"
                class="min-h-11 rounded-md border px-3 py-2 text-sm"
                [class.border-primary]="kind() === option.id"
                [class.font-semibold]="kind() === option.id"
                [attr.aria-selected]="kind() === option.id"
                [attr.data-testid]="'report-kind-' + option.id"
                (click)="kind.set(option.id)"
              >
                {{ option.label }}
              </button>
            }
          </div>
          <div class="flex flex-wrap items-end gap-2">
            <label class="flex flex-col gap-1 text-xs text-text-secondary">
              Periodo
              <select
                class="min-h-11 rounded-md border border-border bg-background px-3 py-2 text-sm text-text-primary"
                data-testid="report-period"
                [value]="periodId() ?? ''"
                (change)="onPeriodChange($event)"
              >
                @for (period of periods(); track period.id) {
                  <option [value]="period.id">{{ period.name }}</option>
                }
              </select>
            </label>
            @if (kind() === 'general-ledger') {
              <label class="flex flex-col gap-1 text-xs text-text-secondary">
                Cuenta
                <select
                  class="min-h-11 rounded-md border border-border bg-background px-3 py-2 text-sm text-text-primary md:max-w-xs"
                  data-testid="report-account"
                  [value]="accountId() ?? ''"
                  (change)="onAccountChange($event)"
                >
                  <option value="">Elige la cuenta</option>
                  @for (account of accounts(); track account.id) {
                    <option [value]="account.id">{{ account.code }} · {{ account.name }}</option>
                  }
                </select>
              </label>
            }
            <app-button
              variant="outline"
              [disabled]="!table()"
              (clicked)="download()"
              data-testid="report-download"
            >
              Descargar
            </app-button>
          </div>
        </div>
      </app-card>

      @if (errorMessage(); as msg) {
        <app-alert-banner variant="danger" heading="No se pudo cargar el reporte">{{ msg }}</app-alert-banner>
      }

      <app-card [padding]="false">
        @if (loading()) {
          <div class="p-8"><app-spinner [center]="true" text="Cargando..." /></div>
        } @else if (kind() === 'general-ledger' && !accountId()) {
          <app-empty-state
            icon="book-open"
            title="Elige una cuenta"
            description="El libro mayor se consulta por cuenta."
            [showActionButton]="false"
          />
        } @else if (table(); as t) {
          <div class="px-3 pt-3 md:px-4">
            <h2 class="text-base font-semibold text-text-primary" data-testid="report-title">{{ meta()?.title }}</h2>
            <p class="text-xs text-text-secondary">{{ meta()?.scope_label }} · {{ periodName() }}</p>
          </div>
          <div class="overflow-x-auto p-2 md:p-4">
            <table class="w-full text-xs md:text-sm" data-testid="report-table">
              <thead class="bg-background-soft border-b border-border">
                <tr class="text-left text-text-secondary">
                  @for (header of t.headers; track $index) {
                    <th class="px-3 py-2 font-medium" [class.text-right]="t.money.includes($index)">{{ header }}</th>
                  }
                </tr>
              </thead>
              <tbody>
                @for (row of t.rows; track $index) {
                  <tr
                    class="border-b border-border/40"
                    [class.font-semibold]="row.kind !== 'account'"
                    [class.text-text-secondary]="row.kind === 'note'"
                  >
                    @for (cell of row.cells; track $index) {
                      <td class="px-3 py-2" [class.text-right]="t.money.includes($index)">
                        {{ t.money.includes($index) ? money(cell) : cell }}
                      </td>
                    }
                  </tr>
                }
              </tbody>
            </table>
          </div>
        } @else if (!errorMessage()) {
          <app-empty-state
            icon="bar-chart"
            title="Sin datos"
            description="Elige un periodo para ver el reporte."
            [showActionButton]="false"
          />
        }
      </app-card>
    </div>
  `,
})
export class OrgAccountingReportsComponent {
  private readonly service = inject(OrgAccountingService);
  private readonly stores = inject(OrganizationStoresService);
  private readonly auth = inject(AuthFacade);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  private readonly currency = inject(CurrencyFormatService);

  readonly kindOptions = KIND_OPTIONS;
  readonly kind = signal<OrgFinancialReportKind>('income-statement');
  readonly periods = signal<FiscalPeriodRow[]>([]);
  readonly periodId = signal<number | null>(null);
  readonly accounts = signal<ChartAccountRow[]>([]);
  readonly accountId = signal<number | null>(null);
  readonly loading = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly report = signal<{ kind: OrgFinancialReportKind; data: AnyReport } | null>(null);
  /** Latest request wins: a slow answer never overwrites a newer one. */
  private readonly requests$ = new Subject<{
    kind: OrgFinancialReportKind;
    fiscal_period_id: number;
    store_id: OrgEstablishmentSelection;
    account_id: number | null;
  }>();

  /** Establishment chosen in the panel selector (query param). */
  readonly establishment = toSignal(
    this.route.queryParamMap.pipe(
      map((params): OrgEstablishmentSelection => {
        const raw = params.get('store_id');
        if (raw === 'none') return 'none';
        const id = raw ? Number(raw) : NaN;
        return Number.isFinite(id) && id > 0 ? id : null;
      }),
    ),
    { initialValue: null as OrgEstablishmentSelection },
  );

  readonly meta = computed(() => this.report()?.data.meta ?? null);
  readonly table = computed(() => {
    const r = this.report();
    return r ? buildReportTable(r.kind, r.data) : null;
  });
  readonly periodName = computed(
    () => this.periods().find((p) => p.id === this.periodId())?.name ?? '',
  );

  constructor() {
    this.currency.loadCurrency();

    this.requests$
      .pipe(
        switchMap(({ kind, fiscal_period_id, store_id, account_id }) => {
          this.loading.set(true);
          this.errorMessage.set(null);
          return this.service
            .getFinancialReport<AnyReport>(kind, {
              fiscal_period_id,
              ...(store_id != null && { store_id }),
              ...(kind === 'general-ledger' && account_id && { account_id }),
            })
            .pipe(
              map((res) => ({ kind, data: res?.data })),
              catchError((err) => {
                this.fail(err);
                return EMPTY;
              }),
            );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ kind, data }) => {
        this.report.set(data ? { kind, data } : null);
        this.loading.set(false);
      });

    // Periods (and accounts): under fiscal_scope STORE without a store, the
    // periods of the first store (the backend matches the others by dates).
    effect(() => {
      const est = this.establishment();
      const storeScope = this.auth.fiscalScope() === 'STORE';
      if (typeof est === 'number' || !storeScope) {
        this.loadPeriods(typeof est === 'number' && storeScope ? est : null);
        return;
      }
      this.stores
        .getStores({ limit: 1 })
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (res) => {
            const first = (res?.data as unknown as Array<{ id: number }>)?.[0]?.id ?? null;
            this.loadPeriods(first);
          },
          error: (err) => this.fail(err),
        });
    });

    effect(() => {
      const kind = this.kind();
      const period = this.periodId();
      const establishment = this.establishment();
      const account = this.accountId();
      if (!period) return;
      if (kind === 'general-ledger' && !account) {
        this.report.set(null);
        return;
      }
      this.requests$.next({
        kind,
        fiscal_period_id: period,
        store_id: establishment,
        account_id: account,
      });
    });
  }

  onPeriodChange(event: Event): void {
    const id = Number((event.target as HTMLSelectElement).value);
    this.periodId.set(Number.isFinite(id) && id > 0 ? id : null);
  }

  onAccountChange(event: Event): void {
    const id = Number((event.target as HTMLSelectElement).value);
    this.accountId.set(Number.isFinite(id) && id > 0 ? id : null);
  }

  money(value: string | number | null): string {
    if (value === null || value === undefined || value === '') return '';
    return this.currency.format(Number(value));
  }

  download(): void {
    const meta = this.meta();
    const table = this.table();
    if (!meta || !table) return;
    const period = this.periodName();
    const blob = new Blob([reportToCsv(meta, period, table)], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = reportFileName(meta, period);
    link.click();
    URL.revokeObjectURL(url);
  }

  private loadPeriods(store_id: number | null): void {
    const query = store_id ? { store_id } : {};
    this.service
      .getFiscalPeriods(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const periods = res?.data ?? [];
          this.periods.set(periods);
          if (!periods.some((p) => p.id === this.periodId())) {
            this.periodId.set(periods[0]?.id ?? null);
          }
        },
        error: (err) => this.fail(err),
      });
    this.service
      .getChartOfAccounts(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) =>
          this.accounts.set((res?.data ?? []).filter((a) => a.accepts_entries !== false)),
        error: () => this.accounts.set([]),
      });
  }

  private fail(err: unknown): void {
    this.errorMessage.set(toApiErrorView(err, 'No se pudo cargar el reporte.').message);
    this.report.set(null);
    this.loading.set(false);
  }
}
