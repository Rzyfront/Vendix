import { Injectable, inject } from '@angular/core';
import { Actions, createEffect, ofType } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import { of } from 'rxjs';
import { map, mergeMap, catchError, withLatestFrom, tap } from 'rxjs/operators';
import { AnalyticsService } from '../../../services/analytics.service';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import * as AcquisitionActions from './customer-acquisition.actions';
import {
  AcquisitionChannelView,
  AcquisitionSummaryView,
} from './customer-acquisition.actions';
import { selectDateRange, selectGranularity } from './customer-acquisition.selectors';
import {
  CustomersAnalyticsQueryDto,
  CustomersByChannel,
} from '../../../interfaces/customers-analytics.interface';
import { acquisitionChannelLabel } from '../../../utils/acquisition-channel.util';
import { DateRangeSyncService } from '../../../../shared/services/date-range-sync.service';

type ApiError = { error?: { message?: string }; message?: string };

function errorMessage(error: ApiError, fallback: string): string {
  return error?.error?.message || error?.message || fallback;
}

/** Filas del endpoint → filas de la vista (con rótulo legible). */
function toChannelViews(data: CustomersByChannel): AcquisitionChannelView[] {
  return (data.channels ?? []).map((row) => ({
    channel: row.channel,
    label: acquisitionChannelLabel(row.channel),
    customers: Number(row.customers) || 0,
    customers_percentage: Number(row.customers_percentage) || 0,
    orders: Number(row.orders) || 0,
    orders_percentage: Number(row.orders_percentage) || 0,
    revenue: Number(row.revenue) || 0,
    revenue_percentage: Number(row.revenue_percentage) || 0,
  }));
}

/** Tarjetas: todas leen el MISMO payload que la dona, así reconcilian. */
function toSummaryView(data: CustomersByChannel): AcquisitionSummaryView {
  const summary = data.summary;
  const flows = summary?.flows;
  const growth = flows?.new_customers_growth;
  const dominant = summary?.dominant_channel ?? null;
  return {
    newCustomers: Number(flows?.new_customers ?? summary?.total_new_customers) || 0,
    totalCustomersAtClose:
      Number(summary?.balances?.total_customers ?? summary?.total_customers) || 0,
    newCustomersGrowth: growth === null || growth === undefined ? null : Number(growth),
    acquiredCustomers: Number(flows?.acquired_customers) || 0,
    linkedWithoutPurchase: Number(flows?.linked_without_purchase) || 0,
    dominantChannel: dominant,
    dominantChannelLabel: dominant ? acquisitionChannelLabel(dominant) : null,
  };
}

@Injectable()
export class CustomerAcquisitionEffects {
  private actions$ = inject(Actions);
  private store = inject(Store);
  private analyticsService = inject(AnalyticsService);
  private toastService = inject(ToastService);
  private dateRangeSync = inject(DateRangeSyncService);

  loadTrends$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AcquisitionActions.loadAcquisitionTrends),
      withLatestFrom(
        this.store.select(selectDateRange),
        this.store.select(selectGranularity),
      ),
      mergeMap(([, dateRange, granularity]) => {
        const query: CustomersAnalyticsQueryDto = {
          date_range: dateRange,
          granularity: granularity as CustomersAnalyticsQueryDto['granularity'],
        };
        return this.analyticsService.getCustomersTrends(query).pipe(
          map((response) =>
            AcquisitionActions.loadAcquisitionTrendsSuccess({ trends: response.data }),
          ),
          catchError((error: ApiError) =>
            of(AcquisitionActions.loadAcquisitionTrendsFailure({
              error: errorMessage(error, 'Error al cargar las tendencias de adquisición'),
            })),
          ),
        );
      }),
    ),
  );

  /**
   * QUI-627 — canales y tarjetas desde `GET /store/analytics/customers/channels`.
   * Canal = canal de la primera venta consumada (aproximación; no existe un
   * campo de origen del cliente).
   */
  loadChannels$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AcquisitionActions.loadAcquisitionChannels),
      withLatestFrom(this.store.select(selectDateRange)),
      mergeMap(([, dateRange]) => {
        const query: CustomersAnalyticsQueryDto = { date_range: dateRange };
        return this.analyticsService.getCustomersChannels(query).pipe(
          map((response) =>
            AcquisitionActions.loadAcquisitionChannelsSuccess({
              channels: toChannelViews(response.data),
              summary: toSummaryView(response.data),
              note: response.data.acquisition_basis?.note ?? '',
            }),
          ),
          catchError((error: ApiError) =>
            of(AcquisitionActions.loadAcquisitionChannelsFailure({
              error: errorMessage(error, 'Error al cargar los canales de adquisición'),
            })),
          ),
        );
      }),
    ),
  );

  /** El período elegido aquí sigue puesto en las demás vistas del módulo. */
  shareRange$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(AcquisitionActions.setDateRange),
        tap(({ dateRange }) => this.dateRangeSync.setDateRange(dateRange)),
      ),
    { dispatch: false },
  );

  filterChanged$ = createEffect(() =>
    this.actions$.pipe(
      ofType(
        AcquisitionActions.setDateRange,
        AcquisitionActions.setGranularity,
      ),
      mergeMap(() => [
        AcquisitionActions.loadAcquisitionTrends(),
        AcquisitionActions.loadAcquisitionChannels(),
      ]),
    ),
  );

  showError$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(
          AcquisitionActions.loadAcquisitionTrendsFailure,
          AcquisitionActions.loadAcquisitionChannelsFailure,
        ),
        tap(({ error }) => this.toastService.error(error)),
      ),
    { dispatch: false },
  );
}
