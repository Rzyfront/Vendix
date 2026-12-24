import {
  Component,
  OnInit,
  OnDestroy,
  inject,
  signal,
  DestroyRef,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { Store } from '@ngrx/store';
import { Observable, combineLatest } from 'rxjs';
import { toSignal , takeUntilDestroyed} from '@angular/core/rxjs-interop';

import { CardComponent } from '../../../../../../shared/components/card/card.component';
import { StatsComponent } from '../../../../../../shared/components/stats/stats.component';
import { ChartComponent } from '../../../../../../shared/components/chart/chart.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import {
  OptionsDropdownComponent } from '../../../../../../shared/components/options-dropdown/options-dropdown.component';
import {
  FilterConfig,
  FilterValues,
} from '../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import {
  CurrencyPipe,
  CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { DateRangeFilter } from '../../interfaces/analytics.interface';
import {
  ProductsSummary,
  TopSellingProduct,
  ProductTrend } from '../../interfaces/products-analytics.interface';

import * as ProductsActions from './state/products-analytics.actions';
import * as ProductsSelectors from './state/products-analytics.selectors';

import { EChartsOption } from 'echarts';
import { getDefaultStartDate, getDefaultEndDate, formatChartPeriod } from '../../../../../../shared/utils/date.util';
import { AnalyticsCardComponent } from '../../components/analytics-card/analytics-card.component';
import { getViewsByCategory, AnalyticsView } from '../../config/analytics-registry';
import { comparisonLabelFor } from '../../utils/comparison-label.util';
import { truncateLabel, compactCountAxis } from '../../../../../../shared/utils/chart-labels.util';
import { DateRangeSyncService } from '../../../shared/services/date-range-sync.service';
import { ExportButtonComponent } from '../../components/export-button/export-button.component';

@Component({
  selector: 'vendix-product-performance',
  standalone: true,
  imports: [
    ExportButtonComponent,
    CommonModule,
    RouterLink,
    CardComponent,
    StatsComponent,
    ChartComponent,
    IconComponent,
    CurrencyPipe,
    AnalyticsCardComponent,
    OptionsDropdownComponent,
  ],
  templateUrl: './product-performance.component.html',
  styleUrls: ['./product-performance.component.scss'] })
export class ProductPerformanceComponent implements OnInit, OnDestroy {
  private readonly dateRangeSync = inject(DateRangeSyncService);
  private destroyRef = inject(DestroyRef);
  private store = inject(Store);
  private currencyService = inject(CurrencyFormatService);
  private readonly route = inject(ActivatedRoute);
// Observables from store
  summary$: Observable<ProductsSummary | null> = this.store.select(
    ProductsSelectors.selectSummary,
  );
  topSellers$: Observable<TopSellingProduct[]> = this.store.select(
    ProductsSelectors.selectTopSellers,
  );
  trends$: Observable<ProductTrend[]> = this.store.select(
    ProductsSelectors.selectTrends,
  );
  loading$: Observable<boolean> = this.store.select(
    ProductsSelectors.selectLoading,
  );
  loadingTopSellers$: Observable<boolean> = this.store.select(
    ProductsSelectors.selectLoadingTopSellers,
  );
  loadingTrends$: Observable<boolean> = this.store.select(
    ProductsSelectors.selectLoadingTrends,
  );
  exporting$: Observable<boolean> = this.store.select(
    ProductsSelectors.selectExporting,
  );
  dateRange$: Observable<DateRangeFilter> = this.store.select(
    ProductsSelectors.selectDateRange,
  );
  granularity$: Observable<string> = this.store.select(
    ProductsSelectors.selectGranularity,
  );

  readonly summary = toSignal(this.summary$, { initialValue: null });
  readonly loading = toSignal(this.loading$, { initialValue: false });
  readonly loadingTopSellers = toSignal(this.loadingTopSellers$, { initialValue: false });
  readonly loadingTrends = toSignal(this.loadingTrends$, { initialValue: false });
  readonly exporting = toSignal(this.exporting$, { initialValue: false });

  // Chart options
  topSellersChartOptions= signal<EChartsOption>({});
  unitsTrendChartOptions= signal<EChartsOption>({});
  dateRange = signal<DateRangeFilter>({
    start_date: getDefaultStartDate(),
    end_date: getDefaultEndDate(),
    preset: 'thisMonth'});

  readonly productsViews: AnalyticsView[] = getViewsByCategory('products');

  /**
   * Configuración de filtros del dropdown unificado. Sólo 'date-range' — la
   * granularidad del chart se infiere del preset, no es un parámetro que el
   * operador cambie aquí.
   */
  filterConfigs: FilterConfig[] = [
    {
      key: 'date_range',
      label: 'Período',
      type: 'date-range', calendar: true, withTime: true },
  ];

  filterValues: FilterValues = {
    date_range_start: getDefaultStartDate(),
    date_range_end: getDefaultEndDate(),
    date_range_preset: 'thisMonth',
  };

  ngOnInit(): void {
    this.currencyService.loadCurrency();

    const urlRange = this.dateRangeSync.initialRange(this.route.snapshot.queryParamMap);
    if (urlRange) {
      this.dateRange.set(urlRange);
      this.filterValues = {
        date_range_start: urlRange.start_date,
        date_range_end: urlRange.end_date,
        date_range_preset: urlRange.preset || null,
      };
      this.store.dispatch(ProductsActions.setDateRange({ dateRange: urlRange }));
    }

    // Cambiar el rango ya recarga todo; sin rango elegido se carga aquí.
    if (!urlRange) {
      this.store.dispatch(ProductsActions.loadProductsSummary());
      this.store.dispatch(ProductsActions.loadTopSellers({ limit: 10 }));
      this.store.dispatch(ProductsActions.loadProductsTrends());
    }

    // Hidrata el dropdown desde el store (NgRx puede traer un rango nuevo tras
    // una navegación o un deep-link). Sólo aplicamos cambios si las keys del
    // rango divergen — evita un loop filter→store→filter.
    this.dateRange$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((dateRange) => {
        this.dateRange.set(dateRange);
        const start = this.filterValues['date_range_start'];
        const end = this.filterValues['date_range_end'];
        if (start !== dateRange.start_date || end !== dateRange.end_date) {
          this.filterValues = {
            ...this.filterValues,
            date_range_start: dateRange.start_date || null,
            date_range_end: dateRange.end_date || null,
            date_range_preset: dateRange.preset || null,
          };
        }
      });

    // Subscribe to trends to build chart
    combineLatest([this.trends$, this.granularity$])
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(([trends, granularity]) => {
        this.updateTrendsChart(trends, granularity);
      });

    // Subscribe to top sellers to build chart
    this.topSellers$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((topSellers) => {
      this.updateTopSellersChart(topSellers);
    });
  }

  ngOnDestroy(): void {

this.store.dispatch(ProductsActions.clearProductsAnalyticsState());
  }

  exportReport(): void {
    this.store.dispatch(ProductsActions.exportProductsReport());
  }

  onFiltersDropdownChange(values: FilterValues): void {
    const dateFrom = values['date_range_start'] as string;
    const dateTo = values['date_range_end'] as string;
    const preset = values['date_range_preset'] as string;

    if (!dateFrom || !dateTo) return;
    const start = this.filterValues['date_range_start'];
    const end = this.filterValues['date_range_end'];
    if (start === dateFrom && end === dateTo) return;

    this.filterValues = values;
    this.store.dispatch(
      ProductsActions.setDateRange({
        dateRange: {
          start_date: dateFrom,
          end_date: dateTo,
          preset: (preset || 'custom') as DateRangeFilter['preset'] } }),
    );
  }

  onFiltersDropdownClearAll(): void {
    const reset = getDefaultStartDate();
    const end = getDefaultEndDate();
    this.filterValues = {
      date_range_start: reset,
      date_range_end: end,
      date_range_preset: 'thisMonth',
    };
    this.store.dispatch(
      ProductsActions.setDateRange({
        dateRange: {
          start_date: reset,
          end_date: end,
          preset: 'thisMonth' } }),
    );
  }

  getGrowthText(growth?: number): string {
    if (growth === undefined || growth === null) return '';
    const sign = growth >= 0 ? '+' : '';
    // QUI-609: derive the comparison label from the active preset (was the
    // hardcoded "vs período anterior" — defect C9 in the ticket catalog).
    return `${sign}${growth.toFixed(1)}% vs ${comparisonLabelFor(this.dateRange().preset)}`;
  }

  private updateTrendsChart(trends: ProductTrend[], granularity: string): void {

    const style = getComputedStyle(document.documentElement);
    const purpleColor = '#8b5cf6';
    const borderColor =
      style.getPropertyValue('--color-border').trim() || '#e5e7eb';
    const textSecondary =
      style.getPropertyValue('--color-text-secondary').trim() || '#6b7280';

    const labels = trends.map((t) =>
      formatChartPeriod(t.period, granularity),
    );
    const units = trends.map((t) => t.units_sold);
    const colors = ['#3b82f6', '#22c55e', '#f59e0b', '#ef4444', '#8b5cf6', '#06b6d4'];

    this.unitsTrendChartOptions.set({
      tooltip: {
        trigger: 'axis',
        formatter: (params: any) => {
          const data = params[0];
          const trend = trends[data.dataIndex];
          return `${data.name}<br/>Unidades: ${data.value}<br/>Ingresos: ${this.currencyService.format(trend.revenue)}`;
        },
      },
      legend: {
        data: ['Unidades'],
        selectedMode: true,
        bottom: 30,
        left: 'center',
        itemWidth: 14,
        textStyle: { color: textSecondary },
      },
      grid: {
        left: '3%',
        right: '4%',
        bottom: '20%',
        top: '3%',
        containLabel: true,
      },
      xAxis: {
        type: 'category',
        data: labels,
        axisLine: { lineStyle: { color: borderColor } },
        axisLabel: { color: textSecondary },
        axisTick: { show: false },
      },
      yAxis: {
        type: 'value',
        min: 0,
        axisLine: { show: false },
        axisLabel: { color: textSecondary, formatter: (v: number) => compactCountAxis(v) },
        splitLine: { lineStyle: { color: borderColor } },
      },
      series: [{
        name: 'Unidades',
        type: 'bar' as const,
        data: units.map((u, i) => ({
          value: u,
          itemStyle: { color: colors[i % colors.length] }
        })),
        barMaxWidth: 50,
      }],
    });
  }

  private updateTopSellersChart(topSellers: TopSellingProduct[]): void {
    const style = getComputedStyle(document.documentElement);
    const primaryColor = style.getPropertyValue('--color-primary').trim() || '#3b82f6';
    const borderColor = style.getPropertyValue('--color-border').trim() || '#e5e7eb';
    const textSecondary = style.getPropertyValue('--color-text-secondary').trim() || '#6b7280';

    if (!topSellers || topSellers.length === 0) {
      this.topSellersChartOptions.set({
        graphic: [{ type: 'text', left: 'center', top: 'middle', style: { text: 'Sin datos disponibles', fill: '#9ca3af', fontSize: 14 } }],
      });
      return;
    }

    // Top 5 by units (defensa: re-ordenamos por units_sold por si el backend cambia)
    const sorted = [...topSellers].sort((a, b) => b.units_sold - a.units_sold);
    const top5 = sorted.slice(0, 5);
    const names = top5.map((p) => p.product_name);
    const units = top5.map((p) => p.units_sold);

this.topSellersChartOptions.set({
      tooltip: {
        trigger: 'axis',
        formatter: (params: any) => {
          const data = params[0];
          const product = top5[data.dataIndex];
          return `<strong>${product.product_name}</strong><br/>Unidades: ${data.value}<br/>Ingresos: ${this.currencyService.format(product.revenue)}`;
        },
      },
      legend: {
        data: ['Top 5 Productos'],
        selectedMode: true,
        bottom: 30,
        left: 'center',
        itemWidth: 14,
        itemHeight: 14,
        textStyle: { color: textSecondary },
      },
      grid: {
        left: '3%',
        right: '4%',
        bottom: '20%',
        top: '3%',
        containLabel: true,
      },
      xAxis: {
        type: 'category',
        data: names,
        axisLine: { lineStyle: { color: borderColor } },
        axisLabel: { color: textSecondary, fontSize: 10, formatter: (val: string) => truncateLabel(val, 14) },
        axisTick: { show: false },
      },
      yAxis: {
        type: 'value',
        min: 0,
        axisLine: { show: false },
        axisLabel: { color: textSecondary, formatter: (v: number) => compactCountAxis(v) },
        splitLine: { lineStyle: { color: borderColor } },
      },
      series: [{
        name: 'Top 5 Productos',
        type: 'bar' as const,
        data: units.map((u, i) => ({ value: u, itemStyle: { color: ['#3b82f6', '#22c55e', '#f59e0b', '#ef4444', '#8b5cf6', '#06b6d4'][i % 6] } })),
        barMaxWidth: 40,
      }],
    });
  }
}
