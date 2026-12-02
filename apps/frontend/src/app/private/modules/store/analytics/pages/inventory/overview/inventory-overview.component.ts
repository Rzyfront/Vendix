import {Component, OnInit, OnDestroy, inject, signal, computed,
  DestroyRef} from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute } from '@angular/router';
import { Store } from '@ngrx/store';
import { Observable, combineLatest } from 'rxjs';
import { toSignal , takeUntilDestroyed} from '@angular/core/rxjs-interop';

import { CardComponent } from '../../../../../../../shared/components/card/card.component';
import { StatsComponent } from '../../../../../../../shared/components/stats/stats.component';
import { ChartComponent } from '../../../../../../../shared/components/chart/chart.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import {
  OptionsDropdownComponent } from '../../../../../../../shared/components/options-dropdown/options-dropdown.component';
import {
  DropdownAction,
  FilterConfig,
  FilterValues} from '../../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import {
  CurrencyPipe,
  CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { DateRangeFilter } from '../../../interfaces/analytics.interface';
import {
  InventorySummary,
  MovementTrend,
  InventoryValuation } from '../../../interfaces/inventory-analytics.interface';

import * as InventoryActions from './state/inventory-overview.actions';
import * as InventorySelectors from './state/inventory-overview.selectors';

import { EChartsOption } from 'echarts';
import {
  getDefaultStartDate,
  getDefaultEndDate,
  formatChartPeriod,
  formatStoreDateTime,
} from '../../../../../../../shared/utils/date.util';
import { queryParamsToDateRange } from '../../../../shared/utils/date-range-params.util';
import { truncateLabel, compactCountAxis } from '../../../../../../../shared/utils/chart-labels.util';
import { AnalyticsCardComponent } from '../../../components/analytics-card/analytics-card.component';
import { getViewsByCategory, AnalyticsView } from '../../../config/analytics-registry';

@Component({
  selector: 'vendix-inventory-overview',
  standalone: true,
  imports: [
    CommonModule,
    CardComponent,
    StatsComponent,
    ChartComponent,
    IconComponent,
    OptionsDropdownComponent,
    CurrencyPipe,
    AnalyticsCardComponent,
  ],
  templateUrl: './inventory-overview.component.html',
  styleUrls: ['./inventory-overview.component.scss'] })
export class InventoryOverviewComponent implements OnInit, OnDestroy {
  private destroyRef = inject(DestroyRef);
  private store = inject(Store);
  private currencyService = inject(CurrencyFormatService);
  private readonly route = inject(ActivatedRoute);
// Observables from store
  summary$: Observable<InventorySummary | null> = this.store.select(
    InventorySelectors.selectSummary,
  );
  movementTrends$: Observable<MovementTrend[]> = this.store.select(
    InventorySelectors.selectMovementTrends,
  );
  valuations$: Observable<InventoryValuation[]> = this.store.select(
    InventorySelectors.selectValuations,
  );
  loading$: Observable<boolean> = this.store.select(
    InventorySelectors.selectLoading,
  );
  loadingTrends$: Observable<boolean> = this.store.select(
    InventorySelectors.selectLoadingTrends,
  );
  loadingValuation$: Observable<boolean> = this.store.select(
    InventorySelectors.selectLoadingValuation,
  );
  exporting$: Observable<boolean> = this.store.select(
    InventorySelectors.selectExporting,
  );
  dateRange$: Observable<DateRangeFilter> = this.store.select(
    InventorySelectors.selectDateRange,
  );
  granularity$: Observable<string> = this.store.select(
    InventorySelectors.selectGranularity,
  );
  lowStockPct$: Observable<string> = this.store.select(
    InventorySelectors.selectLowStockPercentage,
  );
  outOfStockPct$: Observable<string> = this.store.select(
    InventorySelectors.selectOutOfStockPercentage,
  );

  readonly summary = toSignal(this.summary$, { initialValue: null });
  readonly loading = toSignal(this.loading$, { initialValue: false });
  readonly loadingTrends = toSignal(this.loadingTrends$, { initialValue: false });
  readonly loadingValuation = toSignal(this.loadingValuation$, { initialValue: false });
  readonly exporting = toSignal(this.exporting$, { initialValue: false });
  readonly lowStockPct = toSignal(this.lowStockPct$, { initialValue: '0' });
  readonly outOfStockPct = toSignal(this.outOfStockPct$, { initialValue: '0' });
  readonly dateRange = toSignal(this.dateRange$);

  /**
   * Instant of the stock snapshot in the STORE's timezone ("4 ago 2026, 10:32").
   * The summary is a balance, not a period: the date filter does not change it.
   */
  readonly snapshotLabel = computed(() => {
    const summary = this.summary();
    if (!summary?.as_of || !summary.timezone) return '';
    return formatStoreDateTime(summary.as_of, summary.timezone, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  });

  /** Warning when part of the stock entered the value at $0 (no cost recorded). */
  readonly uncostedSkuText = computed(() => {
    const summary = this.summary();
    const skus = summary?.skus_without_cost_layer ?? 0;
    if (!summary || skus === 0) return '';
    const { units_without_cost, units_total } = summary.coverage;
    const subject =
      skus === 1
        ? '1 SKU con existencias no tiene costo registrado'
        : `${skus.toLocaleString('es-CO')} SKU con existencias no tienen costo registrado`;
    const units = (n: number) => Number(n ?? 0).toLocaleString('es-CO');
    // Zero formatted with the store currency (symbol, position, decimals).
    const zero = this.currencyService.format(0, 0);
    return `${subject} (${units(units_without_cost)} de ${units(units_total)} unidades) y entra${skus === 1 ? '' : 'n'} al valor en ${zero}. El valor en stock está subestimado hasta que se registre ese costo.`;
  });

  // Chart options
  movementTrendChartOptions = signal<EChartsOption>({});
  valuationChartOptions = signal<EChartsOption>({});
  quantityChartOptions = signal<EChartsOption>({});

  readonly inventoryViews: AnalyticsView[] = getViewsByCategory('inventory');

  ngOnInit(): void {
    this.currencyService.loadCurrency();

    // Read date range from URL query params (e.g. when navigating from Reports)
    const urlRange = queryParamsToDateRange(this.route.snapshot.queryParamMap);
    if (urlRange) {
      this.store.dispatch(InventoryActions.setDateRange({ dateRange: urlRange }));
    }

    // Dispatch initial loads
    this.store.dispatch(InventoryActions.loadInventorySummary());
    this.store.dispatch(InventoryActions.loadMovementTrends());
    this.store.dispatch(InventoryActions.loadValuations());

    // Subscribe to movement trends to build trend chart
    combineLatest([this.movementTrends$, this.granularity$])
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(([trends, granularity]) => {
        this.updateMovementTrendChart(trends, granularity);
      });

    // Subscribe to valuations for both rose charts (value + quantity)
    this.valuations$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((valuations) => {
      this.updateValuationChart(valuations);
      this.updateQuantityChart(valuations);
    });
  }

  ngOnDestroy(): void {

this.store.dispatch(InventoryActions.clearInventoryOverviewState());
  }

  exportReport(): void {
    this.store.dispatch(InventoryActions.exportInventoryReport());
  }

  /**
   * Filter configs for the `<app-options-dropdown>` in the card header.
   * El primer (y único) item es el rango de fechas; el componente
   * descompone automáticamente la key en tres (`_start`/`_end`/`_preset`).
   */
  readonly filterConfigs = computed<FilterConfig[]>(() => [
    {
      key: 'date_range',
      type: 'date-range',
      label: 'Período',
    },
  ]);

  /**
   * Snapshot del estado del dropdown derivado del store NgRx: el padre
   * mantiene la verdad, el dropdown sólo la refleja.
   */
  readonly dropdownFilterValues = computed<FilterValues>(() => {
    const dr = this.dateRange();
    if (!dr) return {} as FilterValues;
    return {
      date_range_start: dr.start_date ?? null,
      date_range_end: dr.end_date ?? null,
      date_range_preset: (dr.preset ?? null) as string | null,
    } as FilterValues;
  });

  /**
   * Actions exposed via the `<app-options-dropdown>` in the card header.
   * Single action today (Export XLSX); kept as a `DropdownAction[]` computed
   * so future actions slot in without changing the template.
   */
  dropdownActions = computed<DropdownAction[]>(() => [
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

  /**
   * Handler unificado del dropdown: el `app-options-dropdown` emite las
   * tres keys (`date_range_start/_end/_preset`); las recomponemos al
   * `DateRangeFilter` que consume el store NgRx.
   */
  onFiltersDropdownChange(values: FilterValues): void {
    const start = values['date_range_start'] as string | null;
    const end = values['date_range_end'] as string | null;
    const preset = values['date_range_preset'] as string | null;

    // Si el padre no recibió start/end (clearAll antes de default) el
    // dropdown habría emitido `clearAllFilters`; aquí sólo reconstruimos.
    if (!start || !end) return;

    this.store.dispatch(
      InventoryActions.setDateRange({
        dateRange: {
          start_date: start,
          end_date: end,
          preset: (preset ?? undefined) as DateRangeFilter['preset'],
        },
      }),
    );
  }

  onClearAllFilters(): void {
    // El default (Este Mes) lo restablece el padre via `setDateRange`
    // para que NgRx mantenga una única fuente de verdad.
    this.store.dispatch(
      InventoryActions.setDateRange({
        dateRange: {
          start_date: getDefaultStartDate(),
          end_date: getDefaultEndDate(),
          preset: 'thisMonth',
        },
      }),
    );
  }

  private getThemeColors() {
    const style = getComputedStyle(document.documentElement);
    return {
      border: style.getPropertyValue('--color-border').trim() || '#e5e7eb',
      textSecondary:
        style.getPropertyValue('--color-text-secondary').trim() || '#6b7280' };
  }

  // ─── Movement Trend Chart (Line + Area) ───

  private updateMovementTrendChart(
    trends: MovementTrend[],
    granularity: string,
  ): void {

    const { border, textSecondary } = this.getThemeColors();
    const labels = trends.map((t) =>
      formatChartPeriod(t.period, granularity),
    );

    const colors = {
      in: '#22c55e',
      out: '#ef4444',
      adjustments: '#f59e0b',
      transfers: '#3b82f6' };

    this.movementTrendChartOptions.set({
      tooltip: {
        trigger: 'axis',
        formatter: (params: any) => {
          let html = `${params[0].name}<br/>`;
          for (const p of params) {
            html += `${p.marker} ${p.seriesName}: <b>${p.value}</b><br/>`;
          }
          return html;
        } },
      legend: {
        data: ['Entradas', 'Salidas', 'Ajustes', 'Transferencias'],
        selectedMode: true,
        bottom: 30,
        textStyle: { color: textSecondary, fontSize: 12 } },
      grid: { left: '3%', right: '4%', bottom: '20%', containLabel: true },
      xAxis: {
        type: 'category',
        data: labels,
        axisLine: { lineStyle: { color: border } },
        axisLabel: { color: textSecondary } },
      yAxis: {
        type: 'value',
        min: 0,
        splitNumber: 5,
        axisLine: { show: false },
        axisLabel: { color: textSecondary, formatter: (v: number) => compactCountAxis(v) },
        splitLine: { lineStyle: { color: border } } },
      series: [
        this.buildLineSeries(
          'Entradas',
          trends.map((t) => t.stock_in),
          colors.in,
        ),
        this.buildLineSeries(
          'Salidas',
          trends.map((t) => t.stock_out),
          colors.out,
        ),
        this.buildLineSeries(
          'Ajustes',
          trends.map((t) => t.adjustments),
          colors.adjustments,
        ),
        this.buildLineSeries(
          'Transferencias',
          trends.map((t) => t.transfers),
          colors.transfers,
        ),
      ] });
  }

private buildLineSeries(name: string, data: number[], color: string): any {
    return {
      name,
      type: 'line',
      smooth: true,
      symbol: 'circle',
      data,
      areaStyle: {
        color: {
          type: 'linear',
          x: 0,
          y: 0,
          x2: 0,
          y2: 1,
          colorStops: [
            { offset: 0, color: `${color}4D` },
            { offset: 1, color: `${color}0D` },
          ],
        },
      },
      lineStyle: { color, width: 2 },
      itemStyle: { color },
    };
  }

  // ─── Valuation by Location Rose Chart ───

  private updateValuationChart(valuations: InventoryValuation[]): void {

    const { textSecondary, border } = this.getThemeColors();
    const sorted = [...valuations]
      .sort((a, b) => b.total_value - a.total_value)
      .slice(0, 10);

    const locationColors = [
      '#3b82f6',
      '#8b5cf6',
      '#06b6d4',
      '#f59e0b',
      '#ec4899',
      '#10b981',
      '#f97316',
      '#6366f1',
      '#14b8a6',
      '#e11d48',
    ];

    this.valuationChartOptions.set({
      tooltip: {
        trigger: 'axis',
        formatter: (params: any) => {
          const p = params[0];
          return `${p.name}<br/>Valor: <b>${this.currencyService.format(p.value)}</b>`;
        },
      },
      legend: {
        data: ['Valor'],
        selectedMode: true,
        bottom: 30,
        left: 'center',
        itemWidth: 14,
        textStyle: { color: textSecondary },
      },
      grid: { left: '3%', right: '4%', bottom: '20%', top: '3%', containLabel: true },
      xAxis: {
        type: 'category',
        data: sorted.map((v) => v.location_name),
        axisLine: { lineStyle: { color: border } },
        axisLabel: { color: textSecondary, fontSize: 11, formatter: (val: string) => truncateLabel(val, 14) },
        axisTick: { show: false },
      },
      yAxis: {
        type: 'value',
        min: 0,
        axisLine: { show: false },
        axisLabel: { color: textSecondary, fontSize: 11, formatter: (v: number) => this.currencyService.formatChartAxis(v) },
        splitLine: { lineStyle: { color: border } },
      },
      series: [{
        name: 'Valor',
        type: 'bar',
        data: sorted.map((v, i) => ({
          value: v.total_value,
          itemStyle: { color: locationColors[i % locationColors.length] }
        })),
        barMaxWidth: 50,
      }],
    });
  }

  // ─── Quantity by Location Bar Chart ───

  private updateQuantityChart(valuations: InventoryValuation[]): void {

    const { textSecondary, border } = this.getThemeColors();
    const sorted = [...valuations]
      .sort((a, b) => b.total_quantity - a.total_quantity)
      .slice(0, 10);

    const locationColors = [
      '#3b82f6',
      '#8b5cf6',
      '#06b6d4',
      '#f59e0b',
      '#ec4899',
      '#10b981',
      '#f97316',
      '#6366f1',
      '#14b8a6',
      '#e11d48',
    ];

    this.quantityChartOptions.set({
      tooltip: {
        trigger: 'axis',
        formatter: (params: any) => {
          const p = params[0];
          return `${p.name}<br/>Cantidad: <b>${p.value.toLocaleString('es-CO')}</b> uds`;
        },
      },
      legend: {
        data: ['Cantidad'],
        selectedMode: true,
        bottom: 30,
        left: 'center',
        itemWidth: 14,
        textStyle: { color: textSecondary },
      },
      grid: { left: '3%', right: '4%', bottom: '20%', top: '3%', containLabel: true },
      xAxis: {
        type: 'category',
        data: sorted.map((v) => v.location_name),
        axisLine: { lineStyle: { color: border } },
        axisLabel: { color: textSecondary, fontSize: 11, formatter: (val: string) => truncateLabel(val, 14) },
        axisTick: { show: false },
      },
      yAxis: {
        type: 'value',
        min: 0,
        axisLine: { show: false },
        axisLabel: { color: textSecondary, fontSize: 11, formatter: (v: number) => compactCountAxis(v) },
        splitLine: { lineStyle: { color: border } },
      },
      series: [{
        name: 'Cantidad',
        type: 'bar',
        data: sorted.map((v, i) => ({
          value: v.total_quantity,
          itemStyle: { color: locationColors[i % locationColors.length] }
        })),
        barMaxWidth: 50,
      }],
    });
  }
}
