import { Injectable, inject } from '@angular/core';
import { Actions, createEffect, ofType } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import { of } from 'rxjs';
import { map, mergeMap, catchError, withLatestFrom, tap } from 'rxjs/operators';
import { AnalyticsService } from '../../../services/analytics.service';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import * as CustomersActions from './customers-analytics.actions';
import { selectDateRange, selectGranularity } from './customers-analytics.selectors';
import { CustomersAnalyticsQueryDto } from '../../../interfaces/customers-analytics.interface';
import { DateRangeSyncService } from '../../../../shared/services/date-range-sync.service';
import { ReportDownloadService } from '../../../../../../../shared/services/report-download.service';

@Injectable()
export class CustomersAnalyticsEffects {
  private actions$ = inject(Actions);
  private store = inject(Store);
  private analyticsService = inject(AnalyticsService);
  private toastService = inject(ToastService);
  private dateRangeSync = inject(DateRangeSyncService);
  private downloads = inject(ReportDownloadService);

  loadSummary$ = createEffect(() =>
    this.actions$.pipe(
      ofType(CustomersActions.loadCustomersSummary),
      withLatestFrom(
        this.store.select(selectDateRange),
      ),
      mergeMap(([, dateRange]) => {
        const query: CustomersAnalyticsQueryDto = {
          date_range: dateRange,
        };
        return this.analyticsService.getCustomersSummary(query).pipe(
          map((response) =>
            CustomersActions.loadCustomersSummarySuccess({ summary: response.data }),
          ),
          catchError((error) =>
            of(CustomersActions.loadCustomersSummaryFailure({
              error: error.error?.message || error.message || 'Error al cargar el resumen de clientes',
            })),
          ),
        );
      }),
    ),
  );

  loadTrends$ = createEffect(() =>
    this.actions$.pipe(
      ofType(CustomersActions.loadCustomersTrends),
      withLatestFrom(
        this.store.select(selectDateRange),
        this.store.select(selectGranularity),
      ),
      mergeMap(([, dateRange, granularity]) => {
        const query: CustomersAnalyticsQueryDto = {
          date_range: dateRange,
          granularity: granularity as any,
        };
        return this.analyticsService.getCustomersTrends(query).pipe(
          map((response) =>
            CustomersActions.loadCustomersTrendsSuccess({ trends: response.data }),
          ),
          catchError((error) =>
            of(CustomersActions.loadCustomersTrendsFailure({
              error: error.error?.message || error.message || 'Error al cargar las tendencias de clientes',
            })),
          ),
        );
      }),
    ),
  );

  loadTopCustomers$ = createEffect(() =>
    this.actions$.pipe(
      ofType(CustomersActions.loadTopCustomers),
      withLatestFrom(
        this.store.select(selectDateRange),
      ),
      mergeMap(([, dateRange]) => {
        const query: CustomersAnalyticsQueryDto = {
          date_range: dateRange,
        };
        return this.analyticsService.getTopCustomers(query).pipe(
          map((response) =>
            CustomersActions.loadTopCustomersSuccess({ topCustomers: response.data }),
          ),
          catchError((error) =>
            of(CustomersActions.loadTopCustomersFailure({
              error: error.error?.message || error.message || 'Error al cargar los top clientes',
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
        ofType(CustomersActions.setDateRange),
        tap(({ dateRange }) => this.dateRangeSync.setDateRange(dateRange)),
      ),
    { dispatch: false },
  );

  filterChanged$ = createEffect(() =>
    this.actions$.pipe(
      ofType(
        CustomersActions.setDateRange,
        CustomersActions.setGranularity,
      ),
      mergeMap(() => [
        CustomersActions.loadCustomersSummary(),
        CustomersActions.loadCustomersTrends(),
        CustomersActions.loadTopCustomers(),
      ]),
    ),
  );

  exportReport$ = createEffect(() =>
    this.actions$.pipe(
      ofType(CustomersActions.exportCustomersReport),
      withLatestFrom(
        this.store.select(selectDateRange),
      ),
      mergeMap(([, dateRange]) => {
        const query: CustomersAnalyticsQueryDto = {
          date_range: dateRange,
        };
        return this.downloads
          .file(this.analyticsService.exportReport('customers', query), {
            base: 'clientes',
            range: dateRange,
          })
          .pipe(map(() => CustomersActions.exportCustomersReportSuccess()));
      }),
    ),
  );

  showError$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(
          CustomersActions.loadCustomersSummaryFailure,
          CustomersActions.loadCustomersTrendsFailure,
          CustomersActions.loadTopCustomersFailure,
        ),
        tap(({ error }) => this.toastService.error(error)),
      ),
    { dispatch: false },
  );
}
