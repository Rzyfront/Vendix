import { Injectable, inject } from '@angular/core';
import { Actions, createEffect, ofType } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import { of } from 'rxjs';
import { map, mergeMap, catchError, withLatestFrom, tap } from 'rxjs/operators';
import { AnalyticsService } from '../../../services/analytics.service';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import * as ProductsActions from './products-analytics.actions';
import {
  selectDateRange,
  selectGranularity,
  selectSearch,
  selectPage,
  selectLimit,
  selectSortBy,
  selectSortOrder,
} from './products-analytics.selectors';
import { ProductsAnalyticsQueryDto } from '../../../interfaces/products-analytics.interface';
import { DateRangeSyncService } from '../../../../shared/services/date-range-sync.service';
import { ReportDownloadService } from '../../../../../../../shared/services/report-download.service';

@Injectable()
export class ProductsAnalyticsEffects {
  private actions$ = inject(Actions);
  private store = inject(Store);
  private analyticsService = inject(AnalyticsService);
  private toastService = inject(ToastService);
  private dateRangeSync = inject(DateRangeSyncService);
  private downloads = inject(ReportDownloadService);

  loadSummary$ = createEffect(() =>
    this.actions$.pipe(
      ofType(ProductsActions.loadProductsSummary),
      withLatestFrom(this.store.select(selectDateRange)),
      mergeMap(([, dateRange]) => {
        const query: ProductsAnalyticsQueryDto = { date_range: dateRange };
        return this.analyticsService.getProductsSummary(query).pipe(
          map((response) =>
            ProductsActions.loadProductsSummarySuccess({ summary: response.data }),
          ),
          catchError((error) =>
            of(ProductsActions.loadProductsSummaryFailure({
              error: error.error?.message || error.message || 'Error al cargar el resumen de productos',
            })),
          ),
        );
      }),
    ),
  );

  loadTopSellers$ = createEffect(() =>
    this.actions$.pipe(
      ofType(ProductsActions.loadTopSellers),
      withLatestFrom(this.store.select(selectDateRange)),
      mergeMap(([action, dateRange]) => {
        const query: ProductsAnalyticsQueryDto = {
          date_range: dateRange,
          limit: action.limit || 10,
        };
        return this.analyticsService.getTopSellingProducts(query).pipe(
          map((response) =>
            ProductsActions.loadTopSellersSuccess({ topSellers: response.data }),
          ),
          catchError((error) =>
            of(ProductsActions.loadTopSellersFailure({
              error: error.error?.message || error.message || 'Error al cargar los más vendidos',
            })),
          ),
        );
      }),
    ),
  );

  loadTrends$ = createEffect(() =>
    this.actions$.pipe(
      ofType(ProductsActions.loadProductsTrends),
      withLatestFrom(
        this.store.select(selectDateRange),
        this.store.select(selectGranularity),
      ),
      mergeMap(([, dateRange, granularity]) => {
        const query: ProductsAnalyticsQueryDto = {
          date_range: dateRange,
          granularity,
        };
        return this.analyticsService.getProductsTrends(query).pipe(
          map((response) =>
            ProductsActions.loadProductsTrendsSuccess({ trends: response.data }),
          ),
          catchError((error) =>
            of(ProductsActions.loadProductsTrendsFailure({
              error: error.error?.message || error.message || 'Error al cargar tendencias de productos',
            })),
          ),
        );
      }),
    ),
  );

  loadTable$ = createEffect(() =>
    this.actions$.pipe(
      ofType(ProductsActions.loadProductsTable),
      withLatestFrom(
        this.store.select(selectDateRange),
        this.store.select(selectSearch),
        this.store.select(selectPage),
        this.store.select(selectLimit),
        this.store.select(selectSortBy),
        this.store.select(selectSortOrder),
      ),
      mergeMap(([, dateRange, search, page, limit, sortBy, sortOrder]) => {
        const query: ProductsAnalyticsQueryDto = {
          date_range: dateRange,
          ...(search && { search }),
          page,
          limit,
          sort_by: sortBy,
          sort_order: sortOrder,
        };
        return this.analyticsService.getProductsTable(query).pipe(
          map((response) =>
            ProductsActions.loadProductsTableSuccess({
              products: response.data,
              total: response.meta.total,
            }),
          ),
          catchError((error) =>
            of(ProductsActions.loadProductsTableFailure({
              error: error.error?.message || error.message || 'Error al cargar la tabla de productos',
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
        ofType(ProductsActions.setDateRange),
        tap(({ dateRange }) => this.dateRangeSync.setDateRange(dateRange)),
      ),
    { dispatch: false },
  );

  filterChanged$ = createEffect(() =>
    this.actions$.pipe(
      ofType(ProductsActions.setDateRange, ProductsActions.setGranularity),
      mergeMap((action) =>
        'reload' in action && action.reload === false
          ? []
          : [
              ProductsActions.loadProductsSummary(),
              ProductsActions.loadTopSellers({ limit: 10 }),
              ProductsActions.loadProductsTrends(),
              ProductsActions.loadProductsTable(),
            ],
      ),
    ),
  );

  searchChanged$ = createEffect(() =>
    this.actions$.pipe(
      ofType(ProductsActions.setSearch),
      mergeMap(() => [ProductsActions.loadProductsTable()]),
    ),
  );

  pageChanged$ = createEffect(() =>
    this.actions$.pipe(
      ofType(ProductsActions.setPage),
      mergeMap(() => [ProductsActions.loadProductsTable()]),
    ),
  );

  sortChanged$ = createEffect(() =>
    this.actions$.pipe(
      ofType(ProductsActions.setSort),
      mergeMap(() => [ProductsActions.loadProductsTable()]),
    ),
  );

  exportReport$ = createEffect(() =>
    this.actions$.pipe(
      ofType(ProductsActions.exportProductsReport),
      withLatestFrom(this.store.select(selectDateRange)),
      mergeMap(([, dateRange]) => {
        const query: ProductsAnalyticsQueryDto = { date_range: dateRange };
        return this.downloads
          .file(this.analyticsService.exportReport('products', query), {
            base: 'productos',
            range: dateRange,
          })
          .pipe(map(() => ProductsActions.exportProductsReportSuccess()));
      }),
    ),
  );

  showError$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(
          ProductsActions.loadProductsSummaryFailure,
          ProductsActions.loadTopSellersFailure,
          ProductsActions.loadProductsTrendsFailure,
          ProductsActions.loadProductsTableFailure,
        ),
        tap(({ error }) => this.toastService.error(error)),
      ),
    { dispatch: false },
  );
}
