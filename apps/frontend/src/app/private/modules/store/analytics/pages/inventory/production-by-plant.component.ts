import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  OnInit,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule, ActivatedRoute } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { forkJoin } from 'rxjs';
import type { EChartsOption } from 'echarts';

import {
  CardComponent,
  ChartComponent,
  IconComponent,
  StatsComponent,
} from '../../../../../../shared/components';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { OptionsDropdownComponent } from '../../../../../../shared/components/options-dropdown/options-dropdown.component';
import {
  DropdownAction,
  FilterConfig,
  FilterValues,
} from '../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import { DateRangeFilter } from '../../interfaces/analytics.interface';
import {
  ConsumptionByPlantRow,
  ProductionByPlantRow,
  ProductionByPlantTotals,
} from '../../interfaces/inventory-analytics.interface';
import { AnalyticsService } from '../../services/analytics.service';
import { AnalyticsRefreshService, Refreshable } from '../../../shared/services/analytics-refresh.service';
import { getViewsByCategory, AnalyticsView } from '../../config/analytics-registry';
import { AnalyticsCardComponent } from '../../components/analytics-card/analytics-card.component';
import { getDefaultStartDate, getDefaultEndDate } from '../../../../../../shared/utils/date.util';
import { queryParamsToDateRange } from '../../../shared/utils/date-range-params.util';
import { truncateLabel } from '../../../../../../shared/utils/chart-labels.util';

const EMPTY_TOTALS: ProductionByPlantTotals = {
  orders_count: 0,
  produced_qty: 0,
  standard_cost: 0,
  actual_cost: 0,
  cost_variance: 0,
  avg_unit_cost: 0,
  plants_count: 0,
};

/**
 * Analítica de producción por planta (espejo del reporte «Producción por
 * planta»). Solo stats y gráficas: el detalle en tabla vive en Reportes.
 */
@Component({
  selector: 'vendix-production-by-plant',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    CommonModule,
    RouterModule,
    CardComponent,
    ChartComponent,
    StatsComponent,
    IconComponent,
    AnalyticsCardComponent,
    OptionsDropdownComponent,
  ],
  styles: [
    `
      :host {
        display: block;
        margin: -16px;
        @media (min-width: 768px) {
          margin: -24px;
        }
      }
      :host ::ng-deep .stats-container {
        padding: 0;
        margin: 0;
        margin-bottom: 0;
      }
      :host ::ng-deep .results-header {
        padding: 0.75rem 1rem;
      }
    `,
  ],
  template: `
    <div class="space-y-6 w-full max-w-[1600px] mx-auto py-4">
      <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
        <app-stats
          title="Costo real"
          [value]="actualCostFormatted()"
          iconName="dollar-sign"
          iconBgColor="bg-green-100"
          iconColor="text-green-600"
          [loading]="loading()"
        ></app-stats>

        <app-stats
          title="Cantidad producida"
          [value]="producedQtyFormatted()"
          smallText=" unidades"
          iconName="package"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-600"
          [loading]="loading()"
        ></app-stats>

        <app-stats
          title="Órdenes producidas"
          [value]="totals().orders_count"
          smallText=" órdenes"
          iconName="clipboard-check"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-600"
          [loading]="loading()"
        ></app-stats>
      </div>

      <app-card shadow="none" [padding]="false" overflow="hidden" [showHeader]="true">
        <div slot="header" class="results-header flex items-center justify-between gap-3 flex-wrap">
          <div class="flex items-center gap-3 min-w-0">
            <app-icon name="factory" [size]="20" class="shrink-0 text-[var(--color-primary)]"></app-icon>
            <span class="results-header__title text-base md:text-lg font-bold text-[var(--color-text-primary)] leading-tight whitespace-nowrap">
              Producción por planta
              <span class="results-header__count text-xs md:text-sm text-text-secondary font-normal ml-2">
                @if (rows().length > 0) {
                  ({{ rows().length }} plantas)
                }
              </span>
            </span>
          </div>

          <div class="flex items-end gap-2 flex-wrap shrink-0">
            <app-options-dropdown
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
          <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <app-card shadow="none" [responsivePadding]="true">
              <div class="flex items-center justify-between mb-2">
                <span class="text-sm font-bold text-[var(--color-text-primary)]">
                  Costo real vs planificado por planta
                </span>
                <span class="text-xs text-text-secondary">Lo producido en el período</span>
              </div>
              <div class="h-[320px]">
                @if (loading()) {
                  <div class="h-full flex items-center justify-center">
                    <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
                  </div>
                } @else if (rows().length === 0) {
                  <div class="h-full flex flex-col items-center justify-center text-text-secondary">
                    <app-icon name="factory" [size]="40" class="mb-2 opacity-50"></app-icon>
                    <p class="text-xs">Sin producción en el período</p>
                  </div>
                } @else {
                  <app-chart [options]="costChartOptions()"></app-chart>
                }
              </div>
            </app-card>

            <app-card shadow="none" [responsivePadding]="true">
              <div class="flex items-center justify-between mb-2">
                <span class="text-sm font-bold text-[var(--color-text-primary)]">
                  Costo de insumos por planta
                </span>
                <span class="text-xs text-text-secondary">Consumo registrado en las órdenes</span>
              </div>
              <div class="h-[320px]">
                @if (loading()) {
                  <div class="h-full flex items-center justify-center">
                    <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
                  </div>
                } @else if (consumption().length === 0) {
                  <div class="h-full flex flex-col items-center justify-center text-text-secondary">
                    <app-icon name="package-open" [size]="40" class="mb-2 opacity-50"></app-icon>
                    <p class="text-xs">Sin consumo de insumos en el período</p>
                  </div>
                } @else {
                  <app-chart [options]="supplyChartOptions()"></app-chart>
                }
              </div>
            </app-card>
          </div>
        </div>
      </app-card>

      <app-card shadow="none" [responsivePadding]="true" class="md:mt-4">
        <span class="text-sm font-bold text-[var(--color-text-primary)]">Vistas de Inventario</span>
        <div class="grid grid-cols-2 md:grid-cols-4 gap-3 mt-3">
          @for (view of inventoryViews; track view.key) {
            <app-analytics-card [view]="view"></app-analytics-card>
          }
        </div>
      </app-card>
    </div>
  `,
})
export class ProductionByPlantComponent implements OnInit, Refreshable {
  private readonly destroyRef = inject(DestroyRef);
  private readonly analyticsService = inject(AnalyticsService);
  private readonly analyticsRefresh = inject(AnalyticsRefreshService);
  private readonly toastService = inject(ToastService);
  private readonly currencyService = inject(CurrencyFormatService);
  private readonly route = inject(ActivatedRoute);

  constructor() {
    effect(() => {
      const count = this.analyticsRefresh.refreshSignal();
      if (count > 0) {
        untracked(() => this.loadData());
      }
    });
  }

  readonly loading = signal(true);
  readonly exporting = signal(false);
  readonly rows = signal<ProductionByPlantRow[]>([]);
  readonly consumption = signal<ConsumptionByPlantRow[]>([]);
  readonly totals = signal<ProductionByPlantTotals>(EMPTY_TOTALS);

  readonly dateRange = signal<DateRangeFilter>({
    start_date: getDefaultStartDate(),
    end_date: getDefaultEndDate(),
    preset: 'thisMonth',
  });

  readonly actualCostFormatted = computed(() =>
    this.currencyService.format(this.totals().actual_cost),
  );
  readonly producedQtyFormatted = computed(() =>
    Number(this.totals().produced_qty || 0).toLocaleString('es-CO'),
  );

  readonly costChartOptions = signal<EChartsOption>({});
  readonly supplyChartOptions = signal<EChartsOption>({});

  readonly inventoryViews: AnalyticsView[] = getViewsByCategory('inventory').filter(
    (v) => v.key !== 'inventory_production_by_plant',
  );

  readonly dropdownActions = computed<DropdownAction[]>(() => [
    { action: 'export-xlsx', label: 'Exportar XLSX', icon: 'download' },
  ]);

  readonly filterConfigs = computed<FilterConfig[]>(() => [
    { key: 'date_range', type: 'date-range', label: 'Período' },
  ]);

  readonly dropdownFilterValues = computed<FilterValues>(() => {
    const dr = this.dateRange();
    return {
      date_range_start: dr?.start_date ?? null,
      date_range_end: dr?.end_date ?? null,
      date_range_preset: (dr?.preset ?? null) as string | null,
    };
  });

  ngOnInit(): void {
    const urlRange = queryParamsToDateRange(this.route.snapshot.queryParamMap);
    if (urlRange) {
      this.dateRange.set(urlRange);
    }
    this.loadData();
  }

  refresh(): void {
    this.loadData();
  }

  onFiltersDropdownChange(values: FilterValues): void {
    const start = values['date_range_start'] as string | null;
    const end = values['date_range_end'] as string | null;
    const preset = values['date_range_preset'] as string | null;
    if (!start || !end) return;

    this.dateRange.set({
      start_date: start,
      end_date: end,
      preset: (preset ?? undefined) as DateRangeFilter['preset'],
    });
    this.loadData();
  }

  onClearAllFilters(): void {
    this.dateRange.set({
      start_date: getDefaultStartDate(),
      end_date: getDefaultEndDate(),
      preset: 'thisMonth',
    });
    this.loadData();
  }

  onActionsDropdownClick(action: string): void {
    if (action === 'export-xlsx') {
      this.exportReport();
    }
  }

  loadData(): void {
    this.loading.set(true);
    const query = { date_range: this.dateRange() };

    forkJoin({
      production: this.analyticsService.getProductionByPlant(query),
      consumption: this.analyticsService.getConsumptionByPlant(query),
    })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ production, consumption }) => {
          const rows = production.data ?? [];
          const supplies = consumption.data ?? [];
          this.rows.set(rows);
          this.consumption.set(supplies);
          this.totals.set(production.meta?.totals ?? this.sumTotals(rows));
          this.updateCharts(rows, supplies);
          this.loading.set(false);
        },
        error: () => {
          this.toastService.error('Error al cargar la producción por planta');
          this.rows.set([]);
          this.consumption.set([]);
          this.totals.set(EMPTY_TOTALS);
          this.updateCharts([], []);
          this.loading.set(false);
        },
      });
  }

  /** Fallback when the backend sends no `meta.totals`. */
  private sumTotals(rows: ProductionByPlantRow[]): ProductionByPlantTotals {
    const sum = (f: (r: ProductionByPlantRow) => number) =>
      rows.reduce((s, r) => s + (Number(f(r)) || 0), 0);
    const produced = sum((r) => r.produced_qty);
    const actual = sum((r) => r.actual_cost);
    return {
      orders_count: sum((r) => r.orders_count),
      produced_qty: produced,
      standard_cost: sum((r) => r.standard_cost),
      actual_cost: actual,
      cost_variance: sum((r) => r.cost_variance),
      avg_unit_cost: produced > 0 ? actual / produced : 0,
      plants_count: rows.length,
    };
  }

  private barChart(
    names: string[],
    series: Array<{ name: string; data: number[]; color: string }>,
  ): EChartsOption {
    return {
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        valueFormatter: (v) => this.currencyService.format(Number(v) || 0),
      },
      legend: series.length > 1 ? { bottom: 0, textStyle: { color: '#6b7280', fontSize: 11 } } : undefined,
      grid: { left: '3%', right: '4%', bottom: series.length > 1 ? '14%' : '8%', top: '5%', containLabel: true },
      xAxis: {
        type: 'category',
        data: names,
        axisLine: { lineStyle: { color: '#e5e7eb' } },
        axisLabel: {
          color: '#6b7280',
          fontSize: 11,
          formatter: (val: string) => truncateLabel(val, 14),
        },
      },
      yAxis: {
        type: 'value',
        min: 0,
        axisLine: { show: false },
        axisLabel: {
          color: '#6b7280',
          fontSize: 11,
          formatter: (v: number) => this.currencyService.formatChartAxis(v),
        },
        splitLine: { lineStyle: { color: '#e5e7eb' } },
      },
      series: series.map((s) => ({
        name: s.name,
        type: 'bar' as const,
        data: s.data,
        itemStyle: { color: s.color, borderRadius: [4, 4, 0, 0] },
        barMaxWidth: 36,
      })),
    };
  }

  private updateCharts(rows: ProductionByPlantRow[], supplies: ConsumptionByPlantRow[]): void {
    if (rows.length === 0) {
      this.costChartOptions.set({});
    } else {
      this.costChartOptions.set(
        this.barChart(
          rows.map((r) => r.plant_name),
          [
            { name: 'Costo real', data: rows.map((r) => Number(r.actual_cost) || 0), color: '#3b82f6' },
            { name: 'Costo planificado', data: rows.map((r) => Number(r.standard_cost) || 0), color: '#9ca3af' },
          ],
        ),
      );
    }

    if (supplies.length === 0) {
      this.supplyChartOptions.set({});
      return;
    }
    const byPlant = new Map<string, number>();
    for (const s of supplies) {
      byPlant.set(s.plant_name, (byPlant.get(s.plant_name) ?? 0) + (Number(s.total_cost) || 0));
    }
    const entries = Array.from(byPlant.entries()).sort((a, b) => b[1] - a[1]);
    this.supplyChartOptions.set(
      this.barChart(
        entries.map(([name]) => name),
        [{ name: 'Costo de insumos', data: entries.map(([, cost]) => cost), color: '#10b981' }],
      ),
    );
  }

  exportReport(): void {
    this.exporting.set(true);
    this.analyticsService
      .exportProductionByPlant({ date_range: this.dateRange() })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (blob) => {
          const url = window.URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `produccion_por_planta_${this.dateRange().end_date}.xlsx`;
          a.click();
          window.URL.revokeObjectURL(url);
          this.exporting.set(false);
          this.toastService.success('Reporte exportado correctamente');
        },
        error: () => {
          this.toastService.error('Error al exportar el reporte');
          this.exporting.set(false);
        },
      });
  }
}
