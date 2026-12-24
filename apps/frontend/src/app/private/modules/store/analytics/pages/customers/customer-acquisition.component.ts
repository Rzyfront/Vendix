import { Component, OnInit, OnDestroy, inject, computed, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute } from '@angular/router';
import { Store } from '@ngrx/store';
import { toSignal } from '@angular/core/rxjs-interop';

import { CardComponent } from '../../../../../../shared/components/card/card.component';
import { StatsComponent } from '../../../../../../shared/components/stats/stats.component';
import { ChartComponent } from '../../../../../../shared/components/chart/chart.component';
import { OptionsDropdownComponent } from '../../../../../../shared/components/options-dropdown/options-dropdown.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import {
  FilterConfig,
  FilterValues } from '../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { AnalyticsCardComponent } from '../../components/analytics-card/analytics-card.component';

import { DateRangeFilter } from '../../interfaces/analytics.interface';

import * as AcquisitionActions from './state/customer-acquisition.actions';
import * as AcquisitionSelectors from './state/customer-acquisition.selectors';

import { EChartsOption } from 'echarts';
import { getDefaultStartDate, getDefaultEndDate, formatChartPeriod } from '../../../../../../shared/utils/date.util';
import { getViewsByCategory, AnalyticsView } from '../../config/analytics-registry';
import { comparisonLabelFor } from '../../utils/comparison-label.util';
import { NO_PURCHASE_CHANNEL } from '../../utils/acquisition-channel.util';
import { AnalyticsService } from '../../services/analytics.service';
import { ReportDownloadService } from '../../../../../../shared/services/report-download.service';
import { DateRangeSyncService } from '../../../shared/services/date-range-sync.service';
import { ExportButtonComponent } from '../../components/export-button/export-button.component';

/** Colores del tema leídos una vez por render de gráfica (un solo acento). */
function themeColors() {
  const style = getComputedStyle(document.documentElement);
  return {
    primary: style.getPropertyValue('--color-primary').trim() || '#3b82f6',
    border: style.getPropertyValue('--color-border').trim() || '#e5e7eb',
    textPrimary: style.getPropertyValue('--color-text-primary').trim() || '#111827',
    textSecondary: style.getPropertyValue('--color-text-secondary').trim() || '#6b7280',
    muted: '#9ca3af',
  };
}

@Component({
  selector: 'vendix-customer-acquisition',
  standalone: true,
  imports: [
    ExportButtonComponent,
    CommonModule,
    CardComponent,
    StatsComponent,
    ChartComponent,
    OptionsDropdownComponent,
    IconComponent,
    AnalyticsCardComponent,
  ],
  templateUrl: './customer-acquisition.component.html',
  styleUrls: ['./customer-acquisition.component.scss'],
})
export class CustomerAcquisitionComponent implements OnInit, OnDestroy {
  private readonly dateRangeSync = inject(DateRangeSyncService);
  private readonly downloads = inject(ReportDownloadService);
  readonly exporting = signal(false);
  private store = inject(Store);
  private readonly route = inject(ActivatedRoute);
  private readonly analyticsService = inject(AnalyticsService);
  private currencyService = inject(CurrencyFormatService);

  readonly summary = toSignal(this.store.select(AcquisitionSelectors.selectSummary), {
    initialValue: null,
  });
  readonly trends = toSignal(this.store.select(AcquisitionSelectors.selectTrends), {
    initialValue: [],
  });
  readonly channels = toSignal(this.store.select(AcquisitionSelectors.selectChannels), {
    initialValue: [],
  });
  readonly channelsNote = toSignal(
    this.store.select(AcquisitionSelectors.selectChannelsNote),
    { initialValue: '' },
  );
  readonly loadingTrends = toSignal(
    this.store.select(AcquisitionSelectors.selectLoadingTrends),
    { initialValue: false },
  );
  readonly loadingChannels = toSignal(
    this.store.select(AcquisitionSelectors.selectLoadingChannels),
    { initialValue: false },
  );
  readonly dateRange = toSignal(this.store.select(AcquisitionSelectors.selectDateRange), {
    initialValue: { start_date: '', end_date: '', preset: 'thisMonth' as const },
  });
  readonly granularity = toSignal(this.store.select(AcquisitionSelectors.selectGranularity), {
    initialValue: 'day',
  });

  /** Canal dominante: canal de la primera compra con más clientes adquiridos. */
  readonly dominantChannelText = computed(
    () => this.summary()?.dominantChannelLabel ?? 'Sin compras',
  );

  /** % de nuevos vs período anterior; sin base no se inventa un 0 %. */
  readonly growthValue = computed(() => {
    const growth = this.summary()?.newCustomersGrowth;
    if (growth === null || growth === undefined) return '—';
    const sign = growth > 0 ? '+' : '';
    return `${sign}${growth.toFixed(1)}%`;
  });

  readonly growthText = computed(() => {
    const growth = this.summary()?.newCustomersGrowth;
    if (growth === null || growth === undefined) return 'Sin base de comparación';
    return `Nuevos vs ${comparisonLabelFor(this.dateRange().preset)}`;
  });

  readonly hasChannels = computed(() => this.channels().length > 0);

  /** Barras «Nuevos por período» + línea «Acumulado» en eje secundario. */
  readonly trendsChartOptions = computed<EChartsOption>(() => {
    const trends = this.trends();
    const granularity = this.granularity();
    if (!trends.length) return {};

    const colors = themeColors();
    const labels = trends.map((t) => formatChartPeriod(t.period, granularity));

    return {
      color: [colors.primary, colors.textPrimary],
      tooltip: {
        trigger: 'axis',
        confine: true,
        backgroundColor: 'rgba(255,255,255,0.98)',
        borderColor: colors.border,
        borderWidth: 1,
        textStyle: { color: colors.textSecondary, fontSize: 12 },
      },
      legend: {
        top: 0,
        textStyle: { color: colors.textSecondary, fontSize: 12 },
        data: ['Nuevos por período', 'Acumulado'],
      },
      dataZoom: [
        {
          type: 'inside',
          start: 0,
          end: 100,
          zoomOnMouseWheel: true,
          moveOnMouseMove: true,
        },
      ],
      grid: { left: '3%', right: '4%', top: 40, bottom: '12%', containLabel: true },
      xAxis: {
        type: 'category',
        data: labels,
        axisLine: { lineStyle: { color: colors.border } },
        axisLabel: { color: colors.textSecondary, fontSize: 11 },
      },
      yAxis: [
        {
          type: 'value',
          name: 'Nuevos',
          minInterval: 1,
          nameTextStyle: { color: colors.textSecondary, fontSize: 11 },
          axisLine: { show: false },
          axisLabel: { color: colors.textSecondary, fontSize: 11 },
          splitLine: { lineStyle: { color: colors.border, type: 'dashed' } },
        },
        {
          type: 'value',
          name: 'Acumulado',
          minInterval: 1,
          nameTextStyle: { color: colors.textSecondary, fontSize: 11 },
          axisLine: { show: false },
          axisLabel: { color: colors.textSecondary, fontSize: 11 },
          splitLine: { show: false },
        },
      ],
      series: [
        {
          name: 'Nuevos por período',
          type: 'bar',
          yAxisIndex: 0,
          data: trends.map((t) => t.new_customers),
          itemStyle: { color: colors.primary, borderRadius: [4, 4, 0, 0] },
          barMaxWidth: 32,
        },
        {
          name: 'Acumulado',
          type: 'line',
          yAxisIndex: 1,
          data: trends.map((t) => t.cumulative_customers),
          smooth: false,
          symbol: 'circle',
          symbolSize: 5,
          showSymbol: false,
          lineStyle: { color: colors.textPrimary, width: 2 },
          itemStyle: { color: colors.textPrimary },
        },
      ],
    };
  });

  /** Dona por canal de la primera compra; «Sin compra» en gris neutro. */
  readonly channelsChartOptions = computed<EChartsOption>(() => {
    const channels = this.channels();
    if (!channels.length) return {};

    const colors = themeColors();
    let shade = 0;
    const data = channels.map((row) => {
      const isNoPurchase = row.channel === NO_PURCHASE_CHANNEL;
      const opacity = isNoPurchase ? 1 : Math.max(1 - shade++ * 0.18, 0.35);
      return {
        name: row.label,
        value: row.customers,
        itemStyle: {
          color: isNoPurchase ? colors.muted : colors.primary,
          opacity,
          borderColor: '#ffffff',
          borderWidth: 2,
        },
      };
    });

    return {
      tooltip: {
        trigger: 'item',
        confine: true,
        backgroundColor: 'rgba(255,255,255,0.98)',
        borderColor: colors.border,
        borderWidth: 1,
        textStyle: { color: colors.textSecondary, fontSize: 12 },
        formatter: (params: unknown) => {
          const index = (params as { dataIndex: number }).dataIndex;
          const row = channels[index];
          if (!row) return '';
          return `
            <div style="padding:6px">
              <strong style="font-size:13px">${row.label}</strong>
              <div style="margin-top:6px">Clientes: <strong>${row.customers}</strong> (${row.customers_percentage}%)</div>
              <div>Órdenes: <strong>${row.orders}</strong> (${row.orders_percentage}%)</div>
              <div>Ingreso: <strong>${this.currencyService.format(row.revenue, 0)}</strong> (${row.revenue_percentage}%)</div>
            </div>
          `;
        },
      },
      legend: {
        bottom: 0,
        textStyle: { color: colors.textSecondary, fontSize: 12 },
      },
      series: [
        {
          name: 'Canal de la primera compra',
          type: 'pie',
          radius: ['45%', '70%'],
          center: ['50%', '45%'],
          avoidLabelOverlap: true,
          label: { show: false },
          labelLine: { show: false },
          data,
        },
      ],
    };
  });

  filterConfigs: FilterConfig[] = [
    {
      key: 'date_range',
      label: 'Período',
      type: 'date-range', calendar: true, withTime: true },
    {
      key: 'granularity',
      label: 'Granularidad',
      type: 'select',
      options: [
        { value: 'hour', label: 'Por Hora' },
        { value: 'day', label: 'Por Día' },
        { value: 'week', label: 'Por Semana' },
        { value: 'month', label: 'Por Mes' },
        { value: 'year', label: 'Por Año' },
      ],
      placeholder: 'Seleccionar',
      defaultValue: 'day' },
  ];

  /**
   * Signal-derived projection of the NgRx state into the 3 date-range keys
   * plus the `granularity` select. Computed for reactivity under zoneless.
   */
  readonly filterValues = computed<FilterValues>(() => {
    const range = this.dateRange();
    const granularity = this.granularity();
    return {
      date_range_start: range.start_date || null,
      date_range_end: range.end_date || null,
      date_range_preset: range.preset || null,
      granularity: granularity || 'day',
    };
  });

  readonly customersViews: AnalyticsView[] = getViewsByCategory('customers');

  ngOnInit(): void {
    const initialRange = this.dateRangeSync.initialRange(this.route.snapshot.queryParamMap);
    if (initialRange) {
      // Cambiar el rango ya recarga todas las secciones.
      this.store.dispatch(AcquisitionActions.setDateRange({ dateRange: initialRange }));
    } else {
      this.store.dispatch(AcquisitionActions.loadAcquisitionTrends());
      this.store.dispatch(AcquisitionActions.loadAcquisitionChannels());
    }
  }

  ngOnDestroy(): void {
    this.store.dispatch(AcquisitionActions.clearCustomerAcquisitionState());
  }

  onFilterChange(values: FilterValues): void {
    const dateFrom = values['date_range_start'] as string;
    const dateTo = values['date_range_end'] as string;
    const preset = values['date_range_preset'] as string;
    const granularity = values['granularity'] as string;

    const currentRange = this.filterValues();
    if (
      dateFrom &&
      dateTo &&
      (dateFrom !== currentRange['date_range_start'] ||
        dateTo !== currentRange['date_range_end'])
    ) {
      this.store.dispatch(
        AcquisitionActions.setDateRange({
          dateRange: {
            start_date: dateFrom,
            end_date: dateTo,
            preset: (preset || 'custom') as DateRangeFilter['preset'] } }),
      );
    }

    if (granularity !== currentRange['granularity']) {
      this.store.dispatch(
        AcquisitionActions.setGranularity({ granularity: granularity || 'day' }),
      );
    }
  }

  onClearAllFilters(): void {
    this.store.dispatch(
      AcquisitionActions.setDateRange({
        dateRange: {
          start_date: getDefaultStartDate(),
          end_date: getDefaultEndDate(),
          preset: 'thisMonth' } }),
    );
    this.store.dispatch(
      AcquisitionActions.setGranularity({ granularity: 'day' }),
    );
  }

  exportReport(): void {
    this.downloads.download(
      this.analyticsService.exportReport('customers/channels', { date_range: this.dateRange() }),
      { base: 'adquisicion_clientes', range: this.dateRange() },
      this.exporting,
    );
  }
}
