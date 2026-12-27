import { Injectable, inject } from '@angular/core';
import { Actions, createEffect, ofType } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import { of } from 'rxjs';
import { map, mergeMap, catchError, withLatestFrom, tap } from 'rxjs/operators';
import { AnalyticsService } from '../../../services/analytics.service';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import * as AbandonedCartsActions from './abandoned-carts-analytics.actions';
import { selectDateRange, selectGranularity } from './abandoned-carts-analytics.selectors';
import { AbandonedCartsAnalyticsQueryDto } from '../../../interfaces/abandoned-carts-analytics.interface';
import { DateRangeSyncService } from '../../../../shared/services/date-range-sync.service';
import { ReportDownloadService } from '../../../../../../../shared/services/report-download.service';

@Injectable()
export class AbandonedCartsAnalyticsEffects {
  private actions$ = inject(Actions);
  private store = inject(Store);
  private analyticsService = inject(AnalyticsService);
  private toastService = inject(ToastService);
  private dateRangeSync = inject(DateRangeSyncService);
  private downloads = inject(ReportDownloadService);

  loadSummary$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AbandonedCartsActions.loadAbandonedCartsSummary),
      withLatestFrom(
        this.store.select(selectDateRange),
      ),
      mergeMap(([, dateRange]) => {
        const query: AbandonedCartsAnalyticsQueryDto = {
          date_range: dateRange,
        };
        return this.analyticsService.getAbandonedCartsSummary(query).pipe(
          map((response) =>
            AbandonedCartsActions.loadAbandonedCartsSummarySuccess({ summary: response.data }),
          ),
          catchError((error) =>
            of(AbandonedCartsActions.loadAbandonedCartsSummaryFailure({
              error: error.error?.message || error.message || 'Error al cargar el resumen de carritos abandonados',
            })),
          ),
        );
      }),
    ),
  );

  loadTrends$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AbandonedCartsActions.loadAbandonedCartsTrends),
      withLatestFrom(
        this.store.select(selectDateRange),
        this.store.select(selectGranularity),
      ),
      mergeMap(([, dateRange, granularity]) => {
        const query: AbandonedCartsAnalyticsQueryDto = {
          date_range: dateRange,
          granularity: granularity as any,
        };
        return this.analyticsService.getAbandonedCartsTrends(query).pipe(
          map((response) =>
            AbandonedCartsActions.loadAbandonedCartsTrendsSuccess({ trends: response.data }),
          ),
          catchError((error) =>
            of(AbandonedCartsActions.loadAbandonedCartsTrendsFailure({
              error: error.error?.message || error.message || 'Error al cargar las tendencias de carritos abandonados',
            })),
          ),
        );
      }),
    ),
  );

  loadByReason$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AbandonedCartsActions.loadAbandonedCartsByReason),
      withLatestFrom(
        this.store.select(selectDateRange),
      ),
      mergeMap(([, dateRange]) => {
        const query: AbandonedCartsAnalyticsQueryDto = {
          date_range: dateRange,
        };
        return this.analyticsService.getAbandonedCartsByReason(query).pipe(
          map((response) =>
            AbandonedCartsActions.loadAbandonedCartsByReasonSuccess({ byReason: response.data }),
          ),
          catchError((error) =>
            of(AbandonedCartsActions.loadAbandonedCartsByReasonFailure({
              error: error.error?.message || error.message || 'Error al cargar razones de abandono',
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
        ofType(AbandonedCartsActions.setDateRange),
        tap(({ dateRange }) => this.dateRangeSync.setDateRange(dateRange)),
      ),
    { dispatch: false },
  );

  filterChanged$ = createEffect(() =>
    this.actions$.pipe(
      ofType(
        AbandonedCartsActions.setDateRange,
        AbandonedCartsActions.setGranularity,
      ),
      mergeMap(() => [
        AbandonedCartsActions.loadAbandonedCartsSummary(),
        AbandonedCartsActions.loadAbandonedCartsTrends(),
        AbandonedCartsActions.loadAbandonedCartsByReason(),
      ]),
    ),
  );

  exportReport$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AbandonedCartsActions.exportAbandonedCartsReport),
      withLatestFrom(
        this.store.select(selectDateRange),
      ),
      mergeMap(([, dateRange]) => {
        const query: AbandonedCartsAnalyticsQueryDto = {
          date_range: dateRange,
        };
        return this.downloads
          .file(this.analyticsService.exportReport('customers/abandoned-carts', query), {
            base: 'carritos_abandonados',
            range: dateRange,
          })
          .pipe(map(() => AbandonedCartsActions.exportAbandonedCartsReportSuccess()));
      }),
    ),
  );

  showError$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(
          AbandonedCartsActions.loadAbandonedCartsSummaryFailure,
          AbandonedCartsActions.loadAbandonedCartsTrendsFailure,
          AbandonedCartsActions.loadAbandonedCartsByReasonFailure,
        ),
        tap(({ error }) => this.toastService.error(error)),
      ),
    { dispatch: false },
  );
}
