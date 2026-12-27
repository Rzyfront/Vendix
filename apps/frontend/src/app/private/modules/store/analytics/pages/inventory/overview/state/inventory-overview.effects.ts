import { Injectable, inject } from '@angular/core';
import { Actions, createEffect, ofType } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import { of } from 'rxjs';
import { map, mergeMap, catchError, withLatestFrom, tap } from 'rxjs/operators';
import { AnalyticsService } from '../../../../services/analytics.service';
import { ToastService } from '../../../../../../../../shared/components/toast/toast.service';
import * as InventoryActions from './inventory-overview.actions';
import {
  selectDateRange,
  selectGranularity,
  selectLocationId,
} from './inventory-overview.selectors';
import { InventoryAnalyticsQueryDto } from '../../../../interfaces/inventory-analytics.interface';
import { DateRangeSyncService } from '../../../../../shared/services/date-range-sync.service';
import { ReportDownloadService } from '../../../../../../../../shared/services/report-download.service';

@Injectable()
export class InventoryOverviewEffects {
  private actions$ = inject(Actions);
  private store = inject(Store);
  private analyticsService = inject(AnalyticsService);
  private toastService = inject(ToastService);
  private dateRangeSync = inject(DateRangeSyncService);
  private downloads = inject(ReportDownloadService);

  loadSummary$ = createEffect(() =>
    this.actions$.pipe(
      ofType(InventoryActions.loadInventorySummary),
      withLatestFrom(
        this.store.select(selectLocationId),
      ),
      mergeMap(([, locationId]) => {
        const query: InventoryAnalyticsQueryDto = {
          ...(locationId && { location_id: locationId }),
        };
        return this.analyticsService.getInventorySummary(query).pipe(
          map((response) =>
            InventoryActions.loadInventorySummarySuccess({ summary: response.data }),
          ),
          catchError((error) =>
            of(InventoryActions.loadInventorySummaryFailure({
              error: error.error?.message || error.message || 'Error al cargar el resumen de inventario',
            })),
          ),
        );
      }),
    ),
  );

  loadMovementTrends$ = createEffect(() =>
    this.actions$.pipe(
      ofType(InventoryActions.loadMovementTrends),
      withLatestFrom(
        this.store.select(selectDateRange),
        this.store.select(selectGranularity),
        this.store.select(selectLocationId),
      ),
      mergeMap(([, dateRange, granularity, locationId]) => {
        const query: InventoryAnalyticsQueryDto = {
          date_range: dateRange,
          granularity: granularity as any,
          ...(locationId && { location_id: locationId }),
        };
        return this.analyticsService.getMovementTrends(query).pipe(
          map((response) =>
            InventoryActions.loadMovementTrendsSuccess({ trends: response.data }),
          ),
          catchError((error) =>
            of(InventoryActions.loadMovementTrendsFailure({
              error: error.error?.message || error.message || 'Error al cargar tendencias de movimientos',
            })),
          ),
        );
      }),
    ),
  );

  loadMovementSummary$ = createEffect(() =>
    this.actions$.pipe(
      ofType(InventoryActions.loadMovementSummary),
      withLatestFrom(
        this.store.select(selectDateRange),
        this.store.select(selectLocationId),
      ),
      mergeMap(([, dateRange, locationId]) => {
        const query: InventoryAnalyticsQueryDto = {
          date_range: dateRange,
          ...(locationId && { location_id: locationId }),
        };
        return this.analyticsService.getMovementSummary(query).pipe(
          map((response) =>
            InventoryActions.loadMovementSummarySuccess({ movementSummary: response.data }),
          ),
          catchError((error) =>
            of(InventoryActions.loadMovementSummaryFailure({
              error: error.error?.message || error.message || 'Error al cargar resumen de movimientos',
            })),
          ),
        );
      }),
    ),
  );

  loadValuations$ = createEffect(() =>
    this.actions$.pipe(
      ofType(InventoryActions.loadValuations),
      withLatestFrom(
        this.store.select(selectLocationId),
      ),
      mergeMap(([, locationId]) => {
        const query: InventoryAnalyticsQueryDto = {
          ...(locationId && { location_id: locationId }),
        };
        return this.analyticsService.getInventoryValuation(query).pipe(
          map((response) =>
            InventoryActions.loadValuationsSuccess({ valuations: response.data }),
          ),
          catchError((error) =>
            of(InventoryActions.loadValuationsFailure({
              error: error.error?.message || error.message || 'Error al cargar valorización',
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
        ofType(InventoryActions.setDateRange),
        tap(({ dateRange }) => this.dateRangeSync.setDateRange(dateRange)),
      ),
    { dispatch: false },
  );

  filterChanged$ = createEffect(() =>
    this.actions$.pipe(
      ofType(
        InventoryActions.setDateRange,
        InventoryActions.setGranularity,
        InventoryActions.setLocationId,
      ),
      mergeMap(() => [
        InventoryActions.loadInventorySummary(),
        InventoryActions.loadMovementTrends(),
        InventoryActions.loadMovementSummary(),
        InventoryActions.loadValuations(),
      ]),
    ),
  );

  exportReport$ = createEffect(() =>
    this.actions$.pipe(
      ofType(InventoryActions.exportInventoryReport),
      withLatestFrom(
        this.store.select(selectDateRange),
        this.store.select(selectLocationId),
      ),
      mergeMap(([, dateRange, locationId]) => {
        const query: InventoryAnalyticsQueryDto = {
          date_range: dateRange,
          ...(locationId && { location_id: locationId }),
        };
        return this.downloads
          .file(this.analyticsService.exportReport('inventory', query), {
            base: 'inventario',
          })
          .pipe(map(() => InventoryActions.exportInventoryReportSuccess()));
      }),
    ),
  );

  showError$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(
          InventoryActions.loadInventorySummaryFailure,
          InventoryActions.loadMovementTrendsFailure,
          InventoryActions.loadMovementSummaryFailure,
          InventoryActions.loadValuationsFailure,
        ),
        tap(({ error }) => this.toastService.error(error)),
      ),
    { dispatch: false },
  );
}
