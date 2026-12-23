import { Injectable, inject } from '@angular/core';
import { Actions, createEffect, ofType } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import { of } from 'rxjs';
import { map, mergeMap, catchError, withLatestFrom, tap } from 'rxjs/operators';
import { AnalyticsService } from '../../../services/analytics.service';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import * as ProfitabilityActions from './profitability-analytics.actions';
import {
  selectProfitabilityDateRange,
  selectProfitabilityGranularity,
} from './profitability-analytics.selectors';
import { ProductsAnalyticsQueryDto } from '../../../interfaces/products-analytics.interface';
import { DateRangeSyncService } from '../../../../shared/services/date-range-sync.service';
import { ReportDownloadService } from '../../../../../../../shared/services/report-download.service';

@Injectable()
export class ProfitabilityAnalyticsEffects {
  private actions$ = inject(Actions);
  private store = inject(Store);
  private analyticsService = inject(AnalyticsService);
  private toastService = inject(ToastService);
  private dateRangeSync = inject(DateRangeSyncService);
  private downloads = inject(ReportDownloadService);

  loadProfitability$ = createEffect(() =>
    this.actions$.pipe(
      ofType(ProfitabilityActions.loadProfitability),
      withLatestFrom(this.store.select(selectProfitabilityDateRange)),
      mergeMap(([, dateRange]) => {
        const query: ProductsAnalyticsQueryDto = { date_range: dateRange };
        return this.analyticsService.getProductProfitability(query).pipe(
          map((response) =>
            ProfitabilityActions.loadProfitabilitySuccess({
              products: response.data.products,
              summary: response.data.summary,
            }),
          ),
          catchError((error) =>
            of(
              ProfitabilityActions.loadProfitabilityFailure({
                error:
                  error.error?.message ||
                  error.message ||
                  'Error al cargar rentabilidad de productos',
              }),
            ),
          ),
        );
      }),
    ),
  );

  /** El período elegido aquí sigue puesto en las demás vistas del módulo. */
  shareRange$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(ProfitabilityActions.setProfitabilityDateRange),
        tap(({ dateRange }) => this.dateRangeSync.setDateRange(dateRange)),
      ),
    { dispatch: false },
  );

  filterChanged$ = createEffect(() =>
    this.actions$.pipe(
      ofType(
        ProfitabilityActions.setProfitabilityDateRange,
        ProfitabilityActions.setProfitabilityGranularity,
      ),
      mergeMap(() => [ProfitabilityActions.loadProfitability()]),
    ),
  );

  exportReport$ = createEffect(() =>
    this.actions$.pipe(
      ofType(ProfitabilityActions.exportProfitabilityReport),
      withLatestFrom(this.store.select(selectProfitabilityDateRange)),
      mergeMap(([, dateRange]) => {
        const query: ProductsAnalyticsQueryDto = { date_range: dateRange };
        return this.downloads
          .file(this.analyticsService.exportReport('products/profitability', query), {
            base: 'rentabilidad_productos',
            range: dateRange,
          })
          .pipe(map(() => ProfitabilityActions.exportProfitabilityReportSuccess()));
      }),
    ),
  );

  showError$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(
          ProfitabilityActions.loadProfitabilityFailure,
        ),
        tap(({ error }) => this.toastService.error(error)),
      ),
    { dispatch: false },
  );
}
