import { Component, OnInit, inject, computed, signal,
  DestroyRef } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { RouterModule, ActivatedRoute } from '@angular/router';


import { CardComponent } from '../../../../../../shared/components/card/card.component';
import { ChartComponent } from '../../../../../../shared/components/chart/chart.component';
import { StatsComponent } from '../../../../../../shared/components/stats/stats.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';

import { AnalyticsService } from '../../services/analytics.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { DateRangeFilter } from '../../interfaces/analytics.interface';
import {
  getDefaultStartDate,
  getDefaultEndDate} from '../../../../../../shared/utils/date.util';
import { queryParamsToDateRange } from '../../../shared/utils/date-range-params.util';
import { truncateLabel } from '../../../../../../shared/utils/chart-labels.util';
import {
  OptionsDropdownComponent } from '../../../../../../shared/components/options-dropdown/options-dropdown.component';
import {
  DropdownAction,
  FilterConfig,
  FilterValues } from '../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import {
  SalesByCategory,
  SalesAnalyticsQueryDto} from '../../interfaces/sales-analytics.interface';

import { EChartsOption } from 'echarts';
import { getViewsByCategory, AnalyticsView } from '../../config/analytics-registry';
import { AnalyticsCardComponent } from '../../components/analytics-card/analytics-card.component';

/**
 * Validated categorical palette (dataviz/palette.md), same as the payments
 * donut. From the 8th slice on, the donut folds the tail into "Otras".
 */
const CATEGORICAL_PALETTE = ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4', '#008300', '#4a3aa7', '#e34948'];
const OTHERS_COLOR = '#9ca3af';

@Component({
  selector: 'vendix-sales-by-category',
  standalone: true,
  imports: [
    RouterModule,
    CardComponent,
    ChartComponent,
    StatsComponent,
    IconComponent,
    AnalyticsCardComponent,

    OptionsDropdownComponent,],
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
      <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
        <app-stats
          title="Total Categorías"
          [value]="getCategoryCount()"
          smallText=" categorías"
          iconName="folder"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-600"
        ></app-stats>

        <app-stats
          title="Total Ingresos"
          [value]="getTotalRevenue()"
          iconName="dollar-sign"
          iconBgColor="bg-green-100"
          iconColor="text-green-600"
        ></app-stats>

        <app-stats
          title="Categoría Top"
          [value]="getTopCategoryName()"
          iconName="trophy"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-600"
        ></app-stats>

        <app-stats
          title="Ingreso Promedio"
          [value]="getAvgRevenue()"
          smallText="por categoría"
          iconName="bar-chart-2"
          iconBgColor="bg-purple-100"
          iconColor="text-purple-600"
        ></app-stats>
      </div>

          <app-card shadow="none" [padding]="false" overflow="hidden" [showHeader]="true">
      <div slot="header" class="results-header flex items-center justify-between gap-3 flex-wrap">
        <div class="flex items-center gap-2 min-w-0">
          <app-icon name="folder" [size]="20" class="shrink-0 text-[var(--color-primary)]"></app-icon>
          <span class="results-header__title text-base md:text-lg font-bold text-[var(--color-text-primary)] leading-tight whitespace-nowrap">Ventas por Categoría</span>
        </div>
        <div class="flex items-end gap-2 flex-wrap shrink-0">
        <app-options-dropdown
                    class="shadow-[0_2px_8px_rgba(0,0,0,0.07)] md:shadow-none rounded-[10px]"
                    [filters]="filterConfigs()"
                    [filterValues]="dropdownFilterValues()"
                    [actions]="dropdownActions()"
                    [showActions]="true"
                    triggerLabel="Acciones"
                    triggerIcon="plus"
                    [debounceMs]="350"
                    [isLoading]="exporting()"
                    (filterChange)="onFiltersDropdownChange($event)"
                    (clearAllFilters)="onClearAllFilters()"
                    (actionClick)="onActionsDropdownClick($event)"
                  ></app-options-dropdown>
        </div>
      </div>
      <div class="p-4 space-y-6">


      <!-- Content Grid -->
      <div class="grid grid-cols-1 gap-6">
        <app-card
          shadow="none"
          [padding]="false"
          overflow="hidden"
          [showHeader]="true"
        >
          <div slot="header" class="results-header flex flex-col">
            <span class="text-sm font-bold text-[var(--color-text-primary)]"
              >Distribución por Categoría</span
            >
          </div>
          <div class="p-4">
            @if (chartLoading()) {
              <div class="h-64 flex items-center justify-center">
                <div
                  class="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"
                ></div>
              </div>
            } @else if (chartData().length === 0) {
              <div class="h-64 flex flex-col items-center justify-center text-text-secondary">
                <app-icon name="pie-chart" [size]="48" class="mb-2 opacity-50"></app-icon>
                <p>No hay datos para el período seleccionado</p>
              </div>
            } @else {
              <app-chart [options]="chartOptions()" size="large"></app-chart>

              <div class="mt-4 overflow-x-auto">
                <table class="w-full text-left text-sm">
                  <thead>
                    <tr class="border-b border-[var(--color-border)] text-xs text-text-secondary">
                      <th class="py-2 pr-3 font-semibold">Categoría</th>
                      <th class="py-2 px-3 font-semibold text-right">Unidades</th>
                      <th class="py-2 px-3 font-semibold text-right">Ingreso</th>
                      <th class="py-2 pl-3 font-semibold text-right">% participación</th>
                    </tr>
                  </thead>
                  <tbody>
                    @for (row of chartData(); track row.category_id) {
                      <tr class="border-b border-[var(--color-border)] last:border-b-0">
                        <td class="py-2 pr-3 text-[var(--color-text-primary)]">
                          <span class="inline-flex items-center gap-1.5">
                            @if (row.category_id === uncategorizedId) {
                              <app-icon name="alert-triangle" [size]="14" class="text-amber-500 shrink-0"></app-icon>
                            } @else if (row.attributable === false) {
                              <app-icon name="truck" [size]="14" class="text-text-secondary shrink-0"></app-icon>
                            }
                            {{ row.category_name }}
                            @if (row.attributable === false) {
                              <span class="text-xs text-text-secondary">(no atribuible)</span>
                            }
                          </span>
                        </td>
                        <td class="py-2 px-3 text-right tabular-nums">
                          {{ row.attributable === false ? '—' : row.units_sold }}
                        </td>
                        <td class="py-2 px-3 text-right tabular-nums">{{ formatCurrency(row.revenue) }}</td>
                        <td class="py-2 pl-3 text-right tabular-nums">{{ formatPercent(row.percentage_of_total) }}</td>
                      </tr>
                    }
                  </tbody>
                  <tfoot>
                    <tr class="border-t-2 border-[var(--color-border)] font-bold text-[var(--color-text-primary)]">
                      <td class="py-2 pr-3">Total</td>
                      <td class="py-2 px-3 text-right tabular-nums">{{ tableTotals().units }}</td>
                      <td class="py-2 px-3 text-right tabular-nums">{{ formatCurrency(tableTotals().revenue) }}</td>
                      <td class="py-2 pl-3 text-right tabular-nums">{{ formatPercent(tableTotals().percentage) }}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            }
            @if (!chartLoading()) {
              <p class="mt-3 text-xs text-text-secondary">{{ attributionNote }}</p>
            }
          </div>
        </app-card>
      </div>

      <!-- Quick Links -->
      <app-card shadow="none" [responsivePadding]="true" class="md:mt-4">
        <span class="text-sm font-bold text-[var(--color-text-primary)]">Vistas de Ventas</span>
        <div class="grid grid-cols-2 md:grid-cols-4 gap-3 mt-3">
          @for (view of salesViews; track view.key) {
            <app-analytics-card [view]="view"></app-analytics-card>
          }
        </div>
      </app-card>
          </div>
    </app-card>
</div>

`})
export class SalesByCategoryComponent implements OnInit {
  private destroyRef = inject(DestroyRef);
  private analyticsService = inject(AnalyticsService);
  private toastService = inject(ToastService);
  private currencyService = inject(CurrencyFormatService);
  private readonly route = inject(ActivatedRoute);
  chartLoading = signal(false);
  exporting = signal(false);
  chartData = signal<SalesByCategory[]>([]);
  chartOptions = signal<EChartsOption>({});
  private chartQueryKey = signal<string | null>(null);
  dateRange = signal<DateRangeFilter>({
    start_date: getDefaultStartDate(),
    end_date: getDefaultEndDate(),
    preset: 'thisMonth'});

  readonly salesViews: AnalyticsView[] = getViewsByCategory('sales').filter(
    (v) => v.key !== 'sales_by_category'
  );

  /** Row of the lines without a category: always shown, it is a data alert. */
  readonly uncategorizedId = 0;

  /**
   * QUI-612: footnote with the base of the shares and the attribution policy
   * of the endpoint (`attribution_policy: 'primary'`).
   */
  readonly attributionNote =
    'Participación sobre el ingreso operacional del período (sin IVA, neto de descuentos, igual que Resumen de Ventas). ' +
    'Cada venta se atribuye una sola vez a la categoría principal del producto (la de menor id). ' +
    'El envío se muestra aparte porque no pertenece a ninguna categoría.';

  /** Rows that are real categories ("Envío" is not one). */
  readonly categoryRows = computed(() =>
    this.chartData().filter((row) => row.attributable !== false),
  );

  /** Footer of the table: Σ of EVERY row = operating revenue of the period. */
  readonly tableTotals = computed(() => {
    const rows = this.chartData();
    return {
      units: this.categoryRows().reduce((sum, r) => sum + (r.units_sold || 0), 0),
      revenue: rows.reduce((sum, r) => sum + (r.revenue || 0), 0),
      percentage: rows.reduce((sum, r) => sum + (r.percentage_of_total || 0), 0),
    };
  });

  ngOnInit(): void {
    this.currencyService.loadCurrency();

    // Read date range from URL query params (e.g. when navigating from Reports)
    const urlRange = queryParamsToDateRange(this.route.snapshot.queryParamMap);
    const initial: DateRangeFilter = urlRange ?? {
      start_date: getDefaultStartDate(),
      end_date: getDefaultEndDate(),
      preset: 'thisMonth',
    };
    this.dateRange.set(initial);
    this.dropdownFilterValues.set({
      date_range_start: initial.start_date,
      date_range_end: initial.end_date,
      date_range_preset: initial.preset ?? null,
    });
    this.invalidateModeData();

    this.loadChartData();
  }

  /**
   * Filters surfaced via the unified `<app-options-dropdown>`.
   * Always starts with `date-range` (Período) and grows from there.
   */
  readonly filterConfigs = computed<FilterConfig[]>(() => [
    { key: 'date_range', type: 'date-range', label: 'Período' },
  ]);

  /**
   * Mirror state exposed back to the dropdown so its internal `localFilterValues`
   * stays in sync with the canonical `dateRange` signal — including resets.
   */
  readonly dropdownFilterValues = signal<FilterValues>({});

  onFiltersDropdownChange(values: FilterValues): void {
    const start = values['date_range_start'] as string | null;
    const end = values['date_range_end'] as string | null;
    const preset = values['date_range_preset'] as string | null;
    if (!start || !end) {
      return;
    }

    const next: DateRangeFilter = {
      start_date: start,
      end_date: end,
      preset: (preset || 'custom') as DateRangeFilter['preset'],
    };

    const current = this.dateRange();
    if (
      next.start_date === current.start_date &&
      next.end_date === current.end_date &&
      next.preset === current.preset
    ) {
      return;
    }

    this.dateRange.set(next);
    this.dropdownFilterValues.set({
      date_range_start: next.start_date,
      date_range_end: next.end_date,
      date_range_preset: next.preset ?? null,
    });
    this.invalidateModeData();
    this.loadChartData();
  }

  onClearAllFilters(): void {
    const defaults: DateRangeFilter = {
      start_date: getDefaultStartDate(),
      end_date: getDefaultEndDate(),
      preset: 'thisMonth',
    };
    this.dateRange.set(defaults);
    this.dropdownFilterValues.set({
      date_range_start: defaults.start_date,
      date_range_end: defaults.end_date,
      date_range_preset: defaults.preset ?? null,
    });
    this.invalidateModeData();
    this.loadChartData();
  }

  private buildQuery(): SalesAnalyticsQueryDto {
    // No `limit`: the categories of a store are a bounded set, and the total
    // must be the Σ of EVERY row (= Resumen de Ventas) with "Sin categoría"
    // never cut out of a top N.
    return {
      date_range: this.dateRange(),
    };
  }

  private buildQueryKey(): string {
    return JSON.stringify({ query: this.buildQuery() });
  }

  private invalidateModeData(): void {
    this.chartQueryKey.set(null);
  }

  private loadChartData(): void {
    const queryKey = this.buildQueryKey();
    if (this.chartQueryKey() === queryKey) return;

    this.chartLoading.set(true);

    this.analyticsService
      .getSalesByCategory(this.buildQuery())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          const rows = this.extractRows(response);
          this.chartData.set(rows);
          this.updateChart(rows);
          this.chartQueryKey.set(queryKey);
          this.chartLoading.set(false);
        },
        error: () => {
          this.toastService.error('Error al cargar ventas por categoría');
          this.chartLoading.set(false);
        }});
  }

  private extractRows(response: any): SalesByCategory[] {
    if (Array.isArray(response?.data)) return response.data;
    if (Array.isArray(response?.data?.data)) return response.data.data;
    return [];
  }

  /**
   * Donut of the shares the endpoint returns (`percentage_of_total`, same
   * response as the amounts). Only the donut folds the tail into "Otras" to
   * stay readable; the table always lists every row.
   */
  private updateChart(data: SalesByCategory[]): void {
    const slices = data.filter((row) => row.revenue > 0);
    const cap = CATEGORICAL_PALETTE.length;
    const head = slices.slice(0, slices.length > cap ? cap - 1 : cap);
    const tail = slices.slice(head.length);
    const items = head.map((row, i) => ({
      name: row.category_name,
      value: row.revenue,
      share: row.percentage_of_total,
      color: CATEGORICAL_PALETTE[i],
    }));
    if (tail.length) {
      items.push({
        name: 'Otras',
        value: tail.reduce((sum, row) => sum + row.revenue, 0),
        share: tail.reduce((sum, row) => sum + row.percentage_of_total, 0),
        color: OTHERS_COLOR,
      });
    }
    const shareByName = new Map(items.map((item) => [item.name, item.share]));

    this.chartOptions.set({
      tooltip: {
        trigger: 'item',
        formatter: (p: any) =>
          `${p.name}<br/><b>${this.formatCurrency(Number(p.value) || 0)}</b> (${this.formatPercent(shareByName.get(p.name) ?? 0)})`,
      },
      legend: {
        bottom: 0,
        left: 'center',
        itemWidth: 14,
        textStyle: { color: '#6b7280' },
        formatter: (name: string) => truncateLabel(name, 18),
      },
      series: [
        {
          name: 'Ingreso',
          type: 'pie',
          radius: ['45%', '70%'],
          center: ['50%', '45%'],
          avoidLabelOverlap: true,
          itemStyle: { borderRadius: 4, borderColor: 'var(--color-surface)', borderWidth: 2 },
          label: { show: false },
          data: items.map((item) => ({
            name: item.name,
            value: item.value,
            itemStyle: { color: item.color },
          })),
        },
      ],
    });
  }

  exportReport(): void {
    this.exporting.set(true);
    this.analyticsService
      .exportSalesAnalytics({ date_range: this.dateRange() })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (blob) => {
          const url = window.URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `ventas_categoria_${new Date().toISOString().split('T')[0]}.csv`;
          a.click();
          window.URL.revokeObjectURL(url);
          this.exporting.set(false);
        },
        error: () => {
          this.toastService.error('Error al exportar');
          this.exporting.set(false);
        }});
  }
  readonly dropdownActions = computed<DropdownAction[]>(() => [
    {
      action: 'export-xlsx',
      label: 'Exportar XLSX',
      icon: 'download',
    },
  ]);

  onActionsDropdownClick(action: string): void {
    if (action === 'export-xlsx') {
      this.exportReport();
    }
  }


  formatCurrency(value: number): string {
    return this.currencyService.format(value, 0);
  }

  formatPercent(value: number): string {
    return `${(value || 0).toFixed(2)} %`;
  }

  getCategoryCount(): number {
    return this.categoryRows().length;
  }

  getTotalRevenue(): string {
    return this.currencyService.format(this.tableTotals().revenue, 0);
  }

  getTopCategoryName(): string {
    const top = [...this.categoryRows()].sort((a, b) => b.revenue - a.revenue)[0];
    return top?.category_name?.substring(0, 15) || '-';
  }

  getAvgRevenue(): string {
    const rows = this.categoryRows();
    if (!rows.length) return '-';
    const total = rows.reduce((sum, c) => sum + (c.revenue || 0), 0);
    return this.currencyService.format(total / rows.length, 0);
  }
}
