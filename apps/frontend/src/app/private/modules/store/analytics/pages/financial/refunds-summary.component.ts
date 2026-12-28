import {
  Component,
  DestroyRef,
  OnInit,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';
import type { EChartsOption } from 'echarts';
import type { Subscription } from 'rxjs';
import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  ChartComponent,
  IconComponent,
  ItemListCardConfig,
  PaginationComponent,
  ResponsiveDataViewComponent,
  StatsComponent,
  TableColumn,
} from '../../../../../../shared/components';
import { CurrencyPipe, CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import {
  RefundsSummary,
  RefundListRow,
  AnalyticsService,
} from '../../services/analytics.service';
import { AnalyticsCardComponent } from '../../components/analytics-card/analytics-card.component';
import { getViewsByCategory, AnalyticsView } from '../../config/analytics-registry';
import { DateRangeFilter } from '../../interfaces/analytics.interface';
import {
  getDefaultStartDate,
  getDefaultEndDate,
  formatChartPeriod,
  formatPanelDateTime,
} from '../../../../../../shared/utils/date.util';
import { queryParamsToDateRange } from '../../../shared/utils/date-range-params.util';
import { truncateLabel } from '../../../../../../shared/utils/chart-labels.util';
import { comparisonLabelFor } from '../../utils/comparison-label.util';
import {
  AnalyticsRefreshService,
  Refreshable,
} from '../../../shared/services/analytics-refresh.service';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { OptionsDropdownComponent } from '../../../../../../shared/components/options-dropdown/options-dropdown.component';
import {
  FilterConfig,
  FilterValues,
  } from '../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import { ReportDownloadService } from '../../../../../../shared/services/report-download.service';
import { DateRangeSyncService } from '../../../shared/services/date-range-sync.service';
import { ExportButtonComponent } from '../../components/export-button/export-button.component';
import { ReturnsWithoutRefundComponent } from './returns-without-refund.component';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';

/** Spanish labels for `refunds_state_enum`. */
const REFUND_STATE_LABELS: Record<string, string> = {
  requested: 'Solicitado',
  pending_approval: 'Pendiente de aprobación',
  approved: 'Aprobado',
  processing: 'En proceso',
  completed: 'Completado',
  failed: 'Fallido',
  cancelled: 'Cancelado',
};

const REFUND_STATE_COLORS: Record<string, string> = {
  requested: '#6b7280',
  pending_approval: '#d97706',
  approved: '#2563eb',
  processing: '#7c3aed',
  completed: '#16a34a',
  failed: '#dc2626',
  cancelled: '#6b7280',
};

const NO_REASON_LABEL = 'Sin motivo';
const reasonLabel = (val: string | null | undefined): string =>
  val?.trim() || NO_REASON_LABEL;

/** ECharts renders tooltip formatters as HTML: escape every data-driven text. */
const escapeHtml = (value: unknown): string =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
const LIST_LIMIT = 20;

@Component({
  selector: 'vendix-refunds-summary',
  standalone: true,
  imports: [
    ExportButtonComponent,
    AlertBannerComponent,
    ButtonComponent,
    CardComponent,
    StatsComponent,
    ChartComponent,
    IconComponent,
    PaginationComponent,
    ResponsiveDataViewComponent,
    CurrencyPipe,
    AnalyticsCardComponent,
    OptionsDropdownComponent,
    ReturnsWithoutRefundComponent,
  ],
  styles: [
    `
      :host {
        display: block;
        margin: -16px;
        @media (min-width: 768px) { margin: -24px; }
      }
      :host ::ng-deep .stats-container { padding: 0; margin: 0; margin-bottom: 0; }
      :host ::ng-deep .results-header { padding: 0.75rem 1rem; }
    `,
  ],
  template: `
    <div class="space-y-6 w-full max-w-[1600px] mx-auto py-4">
      <!-- Stats Cards -->
      @if (loading()) {
        <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
          @for (i of [1, 2, 3, 4]; track i) {
            <div class="bg-surface border border-border rounded-xl p-4 animate-pulse">
              <div class="h-4 bg-gray-200 rounded w-1/2 mb-2"></div>
              <div class="h-8 bg-gray-200 rounded w-3/4"></div>
            </div>
          }
        </div>
      } @else if (data()) {
        <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
          <app-stats
            title="Total reembolsado"
            [value]="data()?.total_refunds | currency"
            [smallText]="refundsGrowthLabel()"
            iconName="rotate-ccw"
            iconBgColor="bg-red-100"
            iconColor="text-red-600"
          ></app-stats>

          <app-stats
            title="Reembolsos"
            [value]="data()?.refunds_count ?? 0"
            [smallText]="refundsCountGrowthLabel()"
            iconName="receipt"
            iconBgColor="bg-orange-100"
            iconColor="text-orange-600"
          ></app-stats>

          <app-stats
            title="Tasa de devolución"
            [value]="returnRateValue()"
            [smallText]="returnRateHint()"
            iconName="percent"
            iconBgColor="bg-yellow-100"
            iconColor="text-yellow-600"
          ></app-stats>

          <app-stats
            title="Devolución promedio"
            [value]="data()?.average_refund | currency"
            [smallText]="averageRefundGrowthLabel()"
            iconName="calculator"
            iconBgColor="bg-blue-100"
            iconColor="text-blue-600"
          ></app-stats>
        </div>
      }

      <app-card shadow="none" [padding]="false" overflow="hidden" [showHeader]="true">
        <div slot="header" class="results-header flex items-center justify-between gap-3 flex-wrap">
          <div class="flex items-center gap-2 min-w-0">
            <app-icon name="rotate-ccw" [size]="20" class="shrink-0 text-[var(--color-primary)]"></app-icon>
            <span class="results-header__title text-base md:text-lg font-bold text-[var(--color-text-primary)] leading-tight whitespace-nowrap">Resumen de Reembolsos</span>
          </div>
          <div class="flex items-end gap-2 flex-wrap shrink-0">
            <vendix-export-button [loading]="exporting()" (export)="exportReport()"></vendix-export-button>
            <app-options-dropdown
              [adaptive]="true"
              class="shadow-[0_2px_8px_rgba(0,0,0,0.07)] md:shadow-none rounded-[10px]"
              [filters]="filterConfigs"
              [filterValues]="filterValues()"
              triggerLabel="Filtros"
              triggerIcon="filter"
              [debounceMs]="350"
              (filterChange)="onFilterChange($event)"
              (clearAllFilters)="onClearAllFilters()"
            ></app-options-dropdown>
          </div>
        </div>

        <div class="p-4 space-y-6">
          @if (summaryError()) {
            <app-alert-banner variant="danger" icon="alert-circle">
              No se pudo cargar el resumen de reembolsos. Las tarjetas y gráficos no reflejan el período.
              <div bannerActions class="mt-2">
                <app-button variant="outline" size="sm" (clicked)="loadSummary()">Reintentar</app-button>
              </div>
            </app-alert-banner>
          }

          @if (inconsistentCount() > 0) {
            <app-alert-banner variant="warning" icon="alert-triangle">
              {{ inconsistentMessage() }}
            </app-alert-banner>
          }

          <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <!-- (a) Breakdown subtotal / IVA / envío -->
            <app-card shadow="none" [padding]="false" overflow="hidden" [showHeader]="true">
              <div slot="header" class="results-header flex flex-col">
                <span class="text-sm font-bold text-[var(--color-text-primary)]">Composición de reembolsos</span>
                <span class="text-xs text-[var(--color-text-secondary)]">{{ (data()?.interest_refunds ?? 0) > 0 ? 'Subtotal, IVA, envío e intereses devueltos' : 'Subtotal, IVA y envío devueltos' }}</span>
              </div>
              <div class="p-4">
                @if (loading()) {
                  <div class="h-48 flex items-center justify-center">
                    <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
                  </div>
                } @else if (summaryError()) {
                  <div class="h-48 flex flex-col items-center justify-center text-[var(--color-text-secondary)]">
                    <app-icon name="alert-circle" [size]="40" class="mb-2 opacity-50"></app-icon>
                    <p class="text-xs">No se pudo cargar</p>
                  </div>
                } @else if (!hasRefunds()) {
                  <div class="h-48 flex flex-col items-center justify-center text-[var(--color-text-secondary)]">
                    <app-icon name="bar-chart-3" [size]="40" class="mb-2 opacity-50"></app-icon>
                    <p class="text-xs">Sin reembolsos en este período</p>
                  </div>
                } @else {
                  <app-chart [options]="breakdownChartOptions()" size="small" [showLegend]="true"></app-chart>
                }
                <p class="mt-3 text-xs text-[var(--color-text-secondary)] flex items-start gap-1.5">
                  <app-icon name="info" [size]="14" class="shrink-0 mt-0.5"></app-icon>
                  <span>El IVA devuelto reduce el IVA a pagar; no es una pérdida de la tienda.</span>
                </p>
                <p class="mt-3 text-xs text-[var(--color-text-secondary)] flex items-start gap-1.5">
                  <app-icon name="info" [size]="14" class="shrink-0 mt-0.5"></app-icon>
                  <span>Incluye lo devuelto de ventas canceladas, y el IVA del envío va dentro de Envío. Por eso el IVA puede ser distinto al de Resumen de Impuestos.</span>
                </p>
              </div>
            </app-card>

            <!-- (b) Time series -->
            <app-card shadow="none" [padding]="false" overflow="hidden" [showHeader]="true">
              <div slot="header" class="results-header flex flex-col">
                <span class="text-sm font-bold text-[var(--color-text-primary)]">Reembolsos por día</span>
                <span class="text-xs text-[var(--color-text-secondary)]">Monto reembolsado según el día de la tienda</span>
              </div>
              <div class="p-4">
                @if (loading()) {
                  <div class="h-64 flex items-center justify-center">
                    <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
                  </div>
                } @else if (summaryError()) {
                  <div class="h-64 flex flex-col items-center justify-center text-[var(--color-text-secondary)]">
                    <app-icon name="alert-circle" [size]="40" class="mb-2 opacity-50"></app-icon>
                    <p class="text-xs">No se pudo cargar</p>
                  </div>
                } @else if (!hasRefunds()) {
                  <div class="h-64 flex flex-col items-center justify-center text-[var(--color-text-secondary)]">
                    <app-icon name="line-chart" [size]="40" class="mb-2 opacity-50"></app-icon>
                    <p class="text-xs">Sin reembolsos en este período</p>
                  </div>
                } @else {
                  <app-chart [options]="seriesChartOptions()" size="large" [showLegend]="false"></app-chart>
                }
              </div>
            </app-card>

            <!-- (c) Top refunded products -->
            <app-card shadow="none" [padding]="false" overflow="hidden" [showHeader]="true">
              <div slot="header" class="results-header flex flex-col">
                <span class="text-sm font-bold text-[var(--color-text-primary)]">Productos más devueltos</span>
                <span class="text-xs text-[var(--color-text-secondary)]">Top 10 por monto reembolsado</span>
              </div>
              <div class="p-4">
                @if (loading()) {
                  <div class="h-64 flex items-center justify-center">
                    <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
                  </div>
                } @else if (summaryError()) {
                  <div class="h-64 flex flex-col items-center justify-center text-[var(--color-text-secondary)]">
                    <app-icon name="alert-circle" [size]="40" class="mb-2 opacity-50"></app-icon>
                    <p class="text-xs">No se pudo cargar</p>
                  </div>
                } @else if (topProducts().length === 0) {
                  <div class="h-64 flex flex-col items-center justify-center text-[var(--color-text-secondary)] text-center">
                    <app-icon name="package" [size]="40" class="mb-2 opacity-50"></app-icon>
                    <p class="text-xs">Sin productos devueltos en este período</p>
                  </div>
                } @else {
                  <app-chart [options]="topProductsChartOptions()" size="large" [showLegend]="false"></app-chart>
                }
              </div>
            </app-card>

            <!-- (d) By reason -->
            <app-card shadow="none" [padding]="false" overflow="hidden" [showHeader]="true">
              <div slot="header" class="results-header flex flex-col">
                <span class="text-sm font-bold text-[var(--color-text-primary)]">Reembolsos por motivo</span>
                <span class="text-xs text-[var(--color-text-secondary)]">Cantidad y monto por motivo</span>
              </div>
              <div class="p-4">
                @if (loading()) {
                  <div class="h-64 flex items-center justify-center">
                    <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
                  </div>
                } @else if (summaryError()) {
                  <div class="h-64 flex flex-col items-center justify-center text-[var(--color-text-secondary)]">
                    <app-icon name="alert-circle" [size]="40" class="mb-2 opacity-50"></app-icon>
                    <p class="text-xs">No se pudo cargar</p>
                  </div>
                } @else if (reasons().length === 0) {
                  <div class="h-64 flex flex-col items-center justify-center text-[var(--color-text-secondary)]">
                    <app-icon name="message-square" [size]="40" class="mb-2 opacity-50"></app-icon>
                    <p class="text-xs">Sin reembolsos en este período</p>
                  </div>
                } @else {
                  <ul class="space-y-3">
                    @for (r of reasons(); track r.label) {
                      <li>
                        <div class="flex items-center justify-between gap-3 text-sm">
                          <span class="truncate text-[var(--color-text-primary)]" [title]="r.label">{{ r.label }}</span>
                          <span class="shrink-0 font-semibold text-[var(--color-text-primary)]">{{ r.amount | currency }}</span>
                        </div>
                        <div class="mt-1 flex items-center gap-2">
                          <div class="h-2 flex-1 rounded-full bg-[var(--color-border)] overflow-hidden">
                            <div class="h-full rounded-full bg-orange-500" [style.width.%]="r.share"></div>
                          </div>
                          <span class="shrink-0 text-xs text-[var(--color-text-secondary)]">
                            {{ r.count }} {{ r.count === 1 ? 'reembolso' : 'reembolsos' }}
                          </span>
                        </div>
                      </li>
                    }
                  </ul>
                }
              </div>
            </app-card>
          </div>

          <!-- Refunds table -->
          <app-card shadow="none" [padding]="false" overflow="hidden" [showHeader]="true">
            <div slot="header" class="results-header flex items-center justify-between gap-2">
              <span class="text-sm font-bold text-[var(--color-text-primary)]">Detalle de reembolsos</span>
              @if (!listLoading() && !listError()) {
                <span class="text-xs text-[var(--color-text-secondary)]">{{ listTotal() }} en el período</span>
              }
            </div>
            <div class="p-4 space-y-4">
              @if (listError()) {
                <app-alert-banner variant="danger" icon="alert-circle">
                  No se pudo cargar el detalle de reembolsos.
                  <div bannerActions class="mt-2">
                    <app-button variant="outline" size="sm" (clicked)="loadList()">Reintentar</app-button>
                  </div>
                </app-alert-banner>
              } @else {
                <app-responsive-data-view
                  [data]="refunds()"
                  [columns]="tableColumns"
                  [cardConfig]="cardConfig"
                  [loading]="listLoading()"
                  [striped]="true"
                  tableSize="sm"
                  emptyIcon="rotate-ccw"
                  emptyMessage="No hay reembolsos en este período"
                ></app-responsive-data-view>
              }

              <app-pagination
                [currentPage]="listPage()"
                [totalPages]="listTotalPages()"
                [total]="listTotal()"
                [limit]="listLimit"
                infoStyle="range"
                (pageChange)="onPageChange($event)"
              ></app-pagination>
            </div>
          </app-card>

          <vendix-returns-without-refund
            [dateRange]="dateRange()"
            [summary]="data()?.without_refund ?? null"
          ></vendix-returns-without-refund>

          <!-- Quick Links -->
          <app-card shadow="none" [responsivePadding]="true" class="md:mt-4">
            <span class="text-sm font-bold text-[var(--color-text-primary)]">Vistas de Financiero</span>
            <div class="grid grid-cols-2 md:grid-cols-4 gap-3 mt-3">
              @for (view of financialViews; track view.key) {
                <app-analytics-card [view]="view"></app-analytics-card>
              }
            </div>
          </app-card>
        </div>
      </app-card>
    </div>
  `,
})
export class RefundsSummaryComponent implements OnInit, Refreshable {
  private readonly downloads = inject(ReportDownloadService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly analyticsService = inject(AnalyticsService);
  private readonly analyticsRefresh = inject(AnalyticsRefreshService);
  private readonly currencyService = inject(CurrencyFormatService);
  private readonly settingsFacade = inject(StoreSettingsFacade);
  private readonly route = inject(ActivatedRoute);

  readonly loading = signal(true);
  readonly exporting = signal(false);
  readonly data = signal<RefundsSummary | null>(null);
  readonly summaryError = signal(false);
  /** In-flight requests: a newer load cancels the previous one (no stale overwrite). */
  private summarySub?: Subscription;
  private listSub?: Subscription;

  readonly listLimit = initialPageSize(LIST_LIMIT);
  readonly refunds = signal<RefundListRow[]>([]);
  readonly listLoading = signal(true);
  readonly listError = signal(false);
  readonly listPage = signal(1);
  readonly listTotal = signal(0);
  readonly listTotalPages = computed(() =>
    Math.max(1, Math.ceil(this.listTotal() / this.listLimit)),
  );

  /** Rango compartido con las demás vistas de Analíticas y Reportes. */
  readonly dateRange = inject(DateRangeSyncService).dateRange;

  readonly financialViews: AnalyticsView[] = getViewsByCategory('financial');

  // ---------------------------------------------------------------- cards

  readonly hasRefunds = computed(() => (this.data()?.refunds_count ?? 0) > 0);

  readonly returnRateValue = computed(() => {
    const rate = this.data()?.return_rate;
    return rate === null || rate === undefined ? 'Sin base' : this.formatPercent(rate);
  });

  readonly returnRateHint = computed(() => {
    const d = this.data();
    const previousLabel = comparisonLabelFor(this.dateRange().preset);
    if (!d) return '';
    const previous =
      d.previous_return_rate === null || d.previous_return_rate === undefined
        ? 'sin base'
        : this.formatPercent(d.previous_return_rate);
    const head = d.return_rate === null ? 'Sin ventas en el período' : 'De las ventas del período';
    return `${head} · ${previousLabel}: ${previous}`;
  });

  readonly inconsistentCount = computed(() => this.data()?.inconsistent_refunds ?? 0);

  readonly inconsistentMessage = computed(() => {
    const n = this.inconsistentCount();
    return n === 1
      ? '1 reembolso tiene un desglose (subtotal + IVA + envío) que no suma su monto; revísalo.'
      : `${n} reembolsos tienen un desglose (subtotal + IVA + envío) que no suma su monto; revísalos.`;
  });

  readonly topProducts = computed(() => this.data()?.top_products ?? []);

  readonly reasons = computed(() => {
    // One row per label (unique `track`): null / '' / blank reasons are the
    // same "Sin motivo" bucket even if the API sends them apart.
    const merged = new Map<string, { label: string; count: number; amount: number }>();
    for (const r of this.data()?.by_reason ?? []) {
      const label = reasonLabel(r.reason);
      const row = merged.get(label) ?? { label, count: 0, amount: 0 };
      row.count += Number(r.count) || 0;
      row.amount += Number(r.amount) || 0;
      merged.set(label, row);
    }
    const rows = [...merged.values()];
    const max = rows.reduce((acc, r) => Math.max(acc, r.amount), 0);
    return rows.map((r) => ({
      ...r,
      share: max > 0 ? Math.max(2, (r.amount / max) * 100) : 0,
    }));
  });

  readonly refundsGrowthLabel = computed(() =>
    this.growthLabel(this.data()?.refunds_growth),
  );
  readonly refundsCountGrowthLabel = computed(() =>
    this.growthLabel(this.data()?.refunds_count_growth),
  );
  readonly averageRefundGrowthLabel = computed(() =>
    this.growthLabel(this.data()?.average_refund_growth),
  );

  /** A `null` growth means no base to compare against: never render it as 0 %. */
  private growthLabel(growth: number | null | undefined): string {
    const previousLabel = comparisonLabelFor(this.dateRange().preset);
    if (growth === null || growth === undefined) {
      return `Sin base vs ${previousLabel}`;
    }
    const sign = growth > 0 ? '+' : '';
    return `${sign}${growth.toFixed(1)} % vs ${previousLabel}`;
  }

  // ---------------------------------------------------------------- charts

  private chartTextColor(): string {
    const style = getComputedStyle(document.documentElement);
    return style.getPropertyValue('--color-text-secondary').trim() || '#6b7280';
  }

  private moneyTooltip = (params: any): string => {
    const list = Array.isArray(params) ? params : [params];
    let html = list[0]?.name ? `<strong>${escapeHtml(list[0].name)}</strong><br/>` : '';
    for (const p of list) {
      if (p.value != null) {
        html += `${p.marker} ${escapeHtml(p.seriesName)}: <b>${escapeHtml(this.currencyService.format(Number(p.value)))}</b><br/>`;
      }
    }
    return html;
  };

  /**
   * Axis/tooltip formatters run inside ECharts, outside signal tracking: read
   * the currency signals here so the options rebuild once the currency resolves.
   */
  private trackCurrency(): void {
    this.currencyService.currentCurrency();
    this.currencyService.resolution();
  }

  readonly breakdownChartOptions = computed<EChartsOption>(() => {
    this.trackCurrency();
    const d = this.data();
    const textColor = this.chartTextColor();
    const parts = [
      { name: 'Subtotal', value: d?.subtotal_refunds ?? 0, color: '#f97316' },
      { name: 'IVA', value: d?.tax_refunds ?? 0, color: '#f59e0b' },
      { name: 'Envío', value: d?.shipping_refunds ?? 0, color: '#3b82f6' },
      ...((d?.interest_refunds ?? 0) > 0
        ? [{ name: 'Intereses', value: d!.interest_refunds, color: '#8b5cf6' }]
        : []),
    ];
    return {
      tooltip: { trigger: 'item', formatter: (p: any) => this.moneyTooltip({ ...p, name: '' }) },
      legend: {
        data: parts.map((p) => p.name),
        bottom: 0,
        left: 'center',
        itemWidth: 14,
        itemHeight: 14,
        textStyle: { color: textColor },
      },
      grid: { left: '3%', right: '4%', top: '8%', bottom: '28%', containLabel: true },
      xAxis: {
        type: 'value',
        axisLabel: { color: textColor, formatter: (v: number) => this.currencyService.formatChartAxis(v) },
        splitLine: { lineStyle: { color: '#e5e7eb' } },
      },
      yAxis: { type: 'category', data: ['Reembolsado'], axisLabel: { show: false }, axisLine: { show: false } },
      series: parts.map((p) => ({
        name: p.name,
        type: 'bar' as const,
        stack: 'total',
        data: [p.value],
        itemStyle: { color: p.color },
        barMaxWidth: 48,
      })),
    };
  });

  readonly seriesChartOptions = computed<EChartsOption>(() => {
    this.trackCurrency();
    const points = this.data()?.series ?? [];
    const textColor = this.chartTextColor();
    return {
      tooltip: { trigger: 'axis', formatter: this.moneyTooltip },
      grid: { left: '3%', right: '4%', top: '6%', bottom: '8%', containLabel: true },
      xAxis: {
        type: 'category',
        data: points.map((p) => formatChartPeriod(p.period, 'day')),
        axisLine: { lineStyle: { color: '#e5e7eb' } },
        axisLabel: { color: textColor },
      },
      yAxis: {
        type: 'value',
        min: 0,
        axisLine: { show: false },
        axisLabel: { color: textColor, formatter: (v: number) => this.currencyService.formatChartAxis(v) },
        splitLine: { lineStyle: { color: '#e5e7eb' } },
      },
      series: [
        {
          name: 'Reembolsado',
          type: 'bar' as const,
          data: points.map((p) => p.amount),
          itemStyle: { color: '#ef4444' },
          barMaxWidth: 32,
        },
      ],
    };
  });

  readonly topProductsChartOptions = computed<EChartsOption>(() => {
    this.trackCurrency();
    // Highest first at the top of a horizontal bar chart → reverse the list.
    const products = [...this.topProducts()].reverse();
    const textColor = this.chartTextColor();
    return {
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' }, formatter: this.moneyTooltip },
      grid: { left: '3%', right: '6%', top: '3%', bottom: '3%', containLabel: true },
      xAxis: {
        type: 'value',
        axisLabel: { color: textColor, formatter: (v: number) => this.currencyService.formatChartAxis(v) },
        splitLine: { lineStyle: { color: '#e5e7eb' } },
      },
      yAxis: {
        type: 'category',
        data: products.map((p) => p.product_name),
        axisLabel: { color: textColor, formatter: (v: string) => truncateLabel(v, 18) },
        axisLine: { lineStyle: { color: '#e5e7eb' } },
      },
      series: [
        {
          name: 'Reembolsado',
          type: 'bar' as const,
          data: products.map((p) => p.refund_amount),
          itemStyle: { color: '#f97316' },
          barMaxWidth: 24,
        },
      ],
    };
  });

  // ---------------------------------------------------------------- table

  readonly tableColumns: TableColumn[] = [
    {
      key: 'created_at',
      label: 'Fecha',
      priority: 1,
      transform: (val: string | null) => this.formatDate(val),
    },
    { key: 'order_number', label: 'Orden', priority: 1, defaultValue: '-' },
    { key: 'customer_name', label: 'Cliente', priority: 2, defaultValue: 'Sin cliente' },
    {
      key: 'amount',
      label: 'Monto',
      align: 'right',
      priority: 1,
      transform: (val: number) => this.currencyService.format(Number(val) || 0),
    },
    {
      key: 'reason',
      label: 'Motivo',
      priority: 3,
      // The table skips `transform` for null/'' and shows `defaultValue`.
      defaultValue: NO_REASON_LABEL,
      transform: (val: string | null) => reasonLabel(val),
    },
    {
      key: 'state',
      label: 'Estado',
      priority: 2,
      badge: true,
      badgeConfig: {
        type: 'custom',
        colorFn: (val: string) => REFUND_STATE_COLORS[val] ?? '#6b7280',
        size: 'sm',
      },
      transform: (val: string) => this.stateLabel(val),
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'order_number',
    titleTransform: (item: RefundListRow) => item.order_number || `Orden #${item.order_id}`,
    subtitleTransform: (item: RefundListRow) => item.customer_name || 'Sin cliente',
    avatarFallbackIcon: 'rotate-ccw',
    badgeKey: 'state',
    badgeConfig: {
      type: 'custom',
      colorFn: (val: string) => REFUND_STATE_COLORS[val] ?? '#6b7280',
      size: 'sm',
    },
    badgeTransform: (val: string) => this.stateLabel(val),
    detailKeys: [
      { key: 'created_at', label: 'Fecha', transform: (val: string | null) => this.formatDate(val) },
      {
        key: 'reason',
        label: 'Motivo',
        defaultValue: NO_REASON_LABEL,
        transform: (val: string | null) => reasonLabel(val),
      },
    ],
    footerKey: 'amount',
    footerLabel: 'Monto',
    footerTransform: (val: number) => this.currencyService.format(Number(val) || 0),
  };

  private stateLabel(state: string): string {
    return REFUND_STATE_LABELS[state] ?? state;
  }

  /** `created_at` is an instant: render it in the STORE timezone. */
  private formatDate(value: string | null): string {
    if (!value) return '-';
    return formatPanelDateTime(value, this.settingsFacade.timezone());
  }

  private formatPercent(value: number): string {
    return `${value.toFixed(1)} %`;
  }

  // ---------------------------------------------------------------- data

  constructor() {
    // Same pattern as the other financial views: the shell's refresh reloads.
    effect(() => {
      if (this.analyticsRefresh.refreshSignal() > 0) {
        untracked(() => this.loadData());
      }
    });
  }

  ngOnInit(): void {
    const urlRange = queryParamsToDateRange(this.route.snapshot.queryParamMap);
    if (urlRange) {
      this.dateRange.set(urlRange);
    }
    this.currencyService.loadCurrency();
    this.loadData();
  }

  refresh(): void {
    this.loadData();
  }

  loadData(): void {
    this.loadSummary();
    this.listPage.set(1);
    this.loadList();
  }

  loadSummary(): void {
    this.summarySub?.unsubscribe();
    this.loading.set(true);
    this.summaryError.set(false);

    this.summarySub = this.analyticsService
      .getRefundsSummary({ date_range: this.dateRange() })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.data.set(response?.data ?? null);
          this.loading.set(false);
        },
        error: () => {
          this.data.set(null);
          this.summaryError.set(true);
          this.loading.set(false);
        },
      });
  }

  loadList(): void {
    this.listSub?.unsubscribe();
    this.listLoading.set(true);
    this.listError.set(false);
    this.listSub = this.analyticsService
      .getRefundsList({
        date_range: this.dateRange(),
        page: this.listPage(),
        limit: this.listLimit,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.refunds.set(response?.data ?? []);
          this.listTotal.set(response?.meta?.total ?? 0);
          this.listLoading.set(false);
        },
        error: () => {
          this.refunds.set([]);
          this.listTotal.set(0);
          this.listError.set(true);
          this.listLoading.set(false);
        },
      });
  }

  onPageChange(page: number): void {
    this.listPage.set(page);
    this.loadList();
  }

  exportReport(): void {
    this.downloads.download(
      this.analyticsService.exportReport('financial/refunds', { date_range: this.dateRange() }),
      { base: 'reembolsos', range: this.dateRange() },
      this.exporting,
    );
  }

  readonly filterConfigs: FilterConfig[] = [
    {
      key: 'date_range',
      label: 'Período',
      type: 'date-range', calendar: true, withTime: true,
    },
  ];

  readonly filterValues = computed<FilterValues>(() => {
    const range = this.dateRange();
    return {
      date_range_start: range.start_date || null,
      date_range_end: range.end_date || null,
      date_range_preset: range.preset || null,
    };
  });

  onFilterChange(values: FilterValues): void {
    const start = values['date_range_start'] as string;
    const end = values['date_range_end'] as string;
    const preset = values['date_range_preset'] as string;
    if (start && end) {
      this.dateRange.set({
        start_date: start,
        end_date: end,
        preset: (preset || 'custom') as DateRangeFilter['preset'],
      });
      this.loadData();
    }
  }

  onClearAllFilters(): void {
    this.dateRange.set({
      start_date: getDefaultStartDate(),
      end_date: getDefaultEndDate(),
      preset: 'thisMonth',
    });
    this.loadData();
  }
}
