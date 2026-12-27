import { Injectable, inject } from '@angular/core';
import { Actions, createEffect, ofType } from '@ngrx/effects';
import { Action, Store } from '@ngrx/store';
import { EMPTY, Observable, of } from 'rxjs';
import { filter, map, mergeMap, switchMap, catchError, tap, withLatestFrom } from 'rxjs/operators';
import { ReportsActions } from './reports.actions';
import {
  selectSelectedReport,
  selectDateRange,
  selectFiscalPeriodId,
  selectCurrentPage,
  selectItemsPerPage,
  selectReportMeta,
  selectReportData,
  selectTotalItems,
  selectDataFilters,
} from './reports.selectors';
import { ReportsDataService } from '../services/reports-data.service';
import { getReportById } from '../config/report-registry';
import { ReportDefinition } from '../interfaces/report.interface';
import { DateRangeFilter } from '../../analytics/interfaces/analytics.interface';
import { reportRange } from '../utils/report-period.util';
import { ReportDownloadService } from '../../../../../shared/services/report-download.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { toLocalDateString } from '../../../../../shared/utils/date.util';

/** Translate UI data filters once for both screen requests and complete exports. */
function reportExtraParams(dataFilters: Record<string, string | null>): Record<string, string> {
  const { order, ...rest } = dataFilters ?? {};
  const extraParams: Record<string, string> = {};
  for (const [key, value] of Object.entries(rest)) {
    if (value != null && value !== '' && !['page', 'limit', 'date_from', 'date_to'].includes(key)) {
      extraParams[key] = value;
    }
  }
  if (order === 'asc' || order === 'desc') {
    extraParams['sort_by'] = 'name';
    extraParams['sort_direction'] = order;
  }
  return extraParams;
}

@Injectable()
export class ReportsEffects {
  private actions$ = inject(Actions);
  private store = inject(Store);
  private reportsDataService = inject(ReportsDataService);
  private downloads = inject(ReportDownloadService);
  private toastService = inject(ToastService);

  selectReportAndLoad$ = createEffect(() =>
    this.actions$.pipe(
      ofType(ReportsActions.selectReport),
      withLatestFrom(this.store.select(selectDateRange)),
      // QUI-543: a report with its own long TTL (`cacheTtlMs`) keeps its pages
      // when the user comes back; "Actualizar" still clears it on demand.
      tap(([{ reportId }]) => {
        if (!getReportById(reportId)?.cacheTtlMs) {
          this.reportsDataService.clearCache(reportId);
        }
      }),
      map(([{ reportId }, dateRange]) => {
        // Rango por defecto sin tocar («Este mes»): un reporte que declara
        // `defaultRangeMonthsBack` arranca desde el mes anterior para no
        // mostrar «Sin datos» los primeros días del mes. El cambio de rango
        // ya dispara la carga (reloadOnFilterChange$).
        const monthsBack = getReportById(reportId)?.defaultRangeMonthsBack;
        if (monthsBack && dateRange?.preset === 'thisMonth') {
          const now = new Date();
          return ReportsActions.setDateRange({
            dateRange: {
              start_date: toLocalDateString(
                new Date(now.getFullYear(), now.getMonth() - monthsBack, 1),
              ),
              end_date: toLocalDateString(now),
              preset: 'custom',
            },
          });
        }
        return ReportsActions.loadReportData();
      }),
    ),
  );

  /** «Reintentar» tras un error de carga: sin caché, misma consulta. */
  retryLoad$ = createEffect(() =>
    this.actions$.pipe(
      ofType(ReportsActions.retryLoadReportData),
      withLatestFrom(this.store.select(selectSelectedReport)),
      tap(([, report]) => this.reportsDataService.clearCache(report?.id)),
      map(() => ReportsActions.loadReportData()),
    ),
  );

  reloadOnFilterChange$ = createEffect(() =>
    this.actions$.pipe(
      ofType(
        ReportsActions.setDateRange,
        ReportsActions.setFiscalPeriod,
        ReportsActions.setPage,
        ReportsActions.setItemsPerPage,
      ),
      withLatestFrom(this.store.select(selectSelectedReport)),
      // Un reporte con pantalla propia pide sus datos al cambiar sus filtros.
      filter(([, report]) => !report?.ownScreen),
      // QUI-543: a report with `cacheTtlMs` keeps its cache: paging or coming
      // back (the shell re-dispatches the range on entry) must not re-hit the
      // database. The cache key already carries range/page/limit, and
      // `fetchReportData` drops the report's entries when its range changes.
      tap(([, report]) => {
        if (!report?.cacheTtlMs) {
          this.reportsDataService.clearCache();
        }
      }),
      map(() => ReportsActions.loadReportData()),
    ),
  );

  reloadOnPageChange$ = createEffect(() =>
    this.actions$.pipe(
      ofType(ReportsActions.setPage),
      withLatestFrom(
        this.store.select(selectSelectedReport),
        this.store.select(selectReportMeta),
        this.store.select(selectReportData),
        this.store.select(selectTotalItems),
      ),
      mergeMap(([, report, reportMeta, reportData, totalItems]) => {
        const isServerPaginated =
          Boolean(report?.serverPagination) ||
          Boolean(reportMeta?.['pagination']) ||
          Number(reportMeta?.['totalPages']) > 1 ||
          (reportMeta?.['total'] != null && totalItems > (reportData?.length ?? 0));

        if (isServerPaginated) {
          return of(ReportsActions.loadReportData());
        }
        return EMPTY;
      }),
    ),
  );

  loadReportData$ = createEffect(() =>
    this.actions$.pipe(
      ofType(ReportsActions.loadReportData),
      withLatestFrom(
        this.store.select(selectSelectedReport),
        this.store.select(selectDateRange),
        this.store.select(selectFiscalPeriodId),
        this.store.select(selectCurrentPage),
        this.store.select(selectItemsPerPage),
        this.store.select(selectDataFilters),
      ),
      switchMap(([, report, dateRange, fiscalPeriodId, currentPage, itemsPerPage, dataFilters]) => {
        if (!report) {
          // No report selected yet — shell may have set date range before child
          // dispatched selectReport. Silently skip, selectReportAndLoad$ will retry.
          return EMPTY;
        }
        if (report.ownScreen) {
          // FT2: su pantalla pide sus propios filtros; aquí solo se suelta el
          // «cargando», sin pedir datos ni inventar filas.
          return of(ReportsActions.loadReportDataSuccess({ data: [], meta: {}, isSummary: false }));
        }

        const extraParams = reportExtraParams(dataFilters);

        return this.reportsDataService
          .fetchReportData(report.dataEndpoint, report, {
            dateRange: reportRange(report, dateRange),
            fiscalPeriodId: report.requiresFiscalPeriod ? fiscalPeriodId : undefined,
            page: currentPage,
            limit: itemsPerPage,
            extraParams,
          })
          .pipe(
            map((adapted) => ReportsActions.loadReportDataSuccess({
              data: adapted.data,
              meta: adapted.meta,
              isSummary: adapted.isSummary,
              summaryData: adapted.summaryData,
            })),
            catchError((error) => {
              const isForbidden = error.status === 403;
              return of(
                ReportsActions.loadReportDataFailure({
                  error: isForbidden
                    ? 'Sin permisos para ver este reporte'
                    : (error.error?.message || error.message || 'Error al cargar el reporte'),
                  isForbidden,
                }),
              );
            }),
          );
      }),
    ),
  );

  exportReport$ = createEffect(() =>
    this.actions$.pipe(
      ofType(ReportsActions.exportReport),
      withLatestFrom(
        this.store.select(selectSelectedReport),
        this.store.select(selectDateRange),
        this.store.select(selectFiscalPeriodId),
        this.store.select(selectDataFilters),
      ),
      switchMap(([, report, dateRange, fiscalPeriodId, dataFilters]) => {
        // Export is a single, authoritative flow: the backend generates the XLSX
        // (full dataset, store-TZ dates, correct aggregation). The UI only offers
        // the button when the report declares an `exportEndpoint`, so a missing
        // endpoint here is a programming error, not a user-facing path.
        if (!report || !report.exportEndpoint) {
          return of(ReportsActions.exportReportFailure({ error: 'Este reporte no admite exportación' }));
        }

        return this.downloadReport(report, report.exportEndpoint, dateRange, fiscalPeriodId, dataFilters);
      }),
    ),
  );

  exportReportPdf$ = createEffect(() =>
    this.actions$.pipe(
      ofType(ReportsActions.exportReportPdf),
      withLatestFrom(
        this.store.select(selectSelectedReport),
        this.store.select(selectDateRange),
        this.store.select(selectFiscalPeriodId),
        this.store.select(selectDataFilters),
      ),
      switchMap(([, report, dateRange, fiscalPeriodId, dataFilters]) => {
        if (!report || !report.pdfEndpoint) {
          return of(ReportsActions.exportReportFailure({ error: 'Este reporte no admite exportación a PDF' }));
        }

        return this.downloadReport(report, report.pdfEndpoint, dateRange, fiscalPeriodId, dataFilters, 'pdf');
      }),
    ),
  );

  showError$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(ReportsActions.loadReportDataFailure, ReportsActions.exportReportFailure),
        tap((action) => {
          if (!('isForbidden' in action && action.isForbidden)) {
            this.toastService.error(action.error);
          }
        }),
      ),
    { dispatch: false },
  );

  /**
   * Descarga con los mismos parámetros que la pantalla. El resultado lo avisa el
   * servicio de descargas; aquí solo se suelta el «descargando».
   */
  private downloadReport(
    report: ReportDefinition,
    endpoint: string,
    dateRange: DateRangeFilter,
    fiscalPeriodId: number | null,
    dataFilters: Record<string, string | null>,
    extension: 'xlsx' | 'pdf' = 'xlsx',
  ): Observable<Action> {
    if (report.requiresFiscalPeriod && !fiscalPeriodId) {
      return of(
        ReportsActions.exportReportFailure({
          error: 'Elige un período fiscal para descargar el reporte.',
        }),
      );
    }
    const range = reportRange(report, dateRange);
    const extraParams = reportExtraParams(dataFilters);
    if (report.requiresFiscalPeriod && fiscalPeriodId) {
      extraParams['fiscal_period_id'] = String(fiscalPeriodId);
    }
    return this.downloads
      .file(this.reportsDataService.exportFromBackend(endpoint, range, extraParams), {
        base: report.exportFilename,
        range: report.periodMode === 'snapshot' ? undefined : range,
        extension,
      })
      .pipe(map(() => ReportsActions.exportReportSuccess()));
  }
}
