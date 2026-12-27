import { createReducer, on } from '@ngrx/store';
import { ReportsActions } from './reports.actions';
import { initialReportsState } from './reports.state';
import { initialPageSize } from '../../../../../shared/utils/panel-reading.util';
import { pageSizeChanged } from '../../../../../core/store/auth/auth.actions';

export const reportsReducer = createReducer(
  initialReportsState,

  on(ReportsActions.setCategory, (state, { category }) => ({
    ...state,
    selectedCategory: category,
  })),

  on(ReportsActions.selectReport, (state, { reportId }) => ({
    ...state,
    selectedReportId: reportId,
    reportData: null,
    reportMeta: null,
    error: null,
    isForbidden: false,
    isSummary: false,
    summaryData: null,
    currentPage: 1,
    // Restaura los filtros que ese reporte ya tenía (no se pierden al
    // navegar o recrear la vista).
    dataFilters: state.dataFiltersByReport[reportId] ?? {},
  })),

  on(ReportsActions.clearReport, (state) => ({
    ...state,
    selectedReportId: null,
    reportData: null,
    reportMeta: null,
    error: null,
    currentPage: 1,
    totalPages: 1,
    totalItems: 0,
  })),

  on(ReportsActions.setDateRange, (state, { dateRange }) => ({
    ...state,
    dateRange,
  })),

  on(ReportsActions.setFiscalPeriod, (state, { fiscalPeriodId }) => ({
    ...state,
    fiscalPeriodId,
  })),

  on(ReportsActions.setDataFilters, (state, { filters }) => ({
    ...state,
    dataFilters: filters,
    currentPage: 1,
    ...(state.selectedReportId
      ? {
          dataFiltersByReport: {
            ...state.dataFiltersByReport,
            [state.selectedReportId]: filters,
          },
        }
      : null),
  })),

  on(ReportsActions.loadReportData, (state) => ({
    ...state,
    loading: true,
    error: null,
  })),

  on(ReportsActions.loadReportDataSuccess, (state, { data, meta, isSummary, summaryData }) => {
    const metaPage = meta?.['page'] ?? meta?.['pagination']?.page;
    const metaTotalPages = meta?.['totalPages'] ?? meta?.['pagination']?.total_pages;
    const metaTotalItems = meta?.['total'] ?? meta?.['pagination']?.total;

    // If backend doesn't return pagination meta, calculate from data length
    const totalItems = metaTotalItems ?? (data ? data.length : 0);
    const totalPages = metaTotalPages ?? (data && data.length > 0 ? Math.max(1, Math.ceil(totalItems / initialPageSize(state.itemsPerPage))) : 1);

    return {
      ...state,
      reportData: data,
      reportMeta: meta || null,
      isSummary: isSummary ?? false,
      summaryData: summaryData ?? null,
      loading: false,
      currentPage: metaPage ?? state.currentPage,
      totalPages,
      totalItems,
    };
  }),

  on(ReportsActions.loadReportDataFailure, (state, { error, isForbidden }) => ({
    ...state,
    loading: false,
    error,
    isForbidden: isForbidden ?? false,
  })),

  on(ReportsActions.setPage, (state, { page }) => ({
    ...state,
    currentPage: page,
  })),

  // QUI-1395: con otra cantidad por página, la guardada ya no apunta a lo mismo.
  on(pageSizeChanged, (state) => ({ ...state, currentPage: 1 })),

  on(ReportsActions.setItemsPerPage, (state, { itemsPerPage }) => ({
    ...state,
    itemsPerPage,
    currentPage: 1,
  })),

  on(ReportsActions.exportReport, (state) => ({
    ...state,
    exporting: true,
  })),

  on(ReportsActions.exportReportPdf, (state) => ({
    ...state,
    exporting: true,
  })),

  on(ReportsActions.exportReportSuccess, (state) => ({
    ...state,
    exporting: false,
  })),

  // Un export fallido avisa con su toast; NO es un error de carga: guardarlo en
  // `error` pintaría el banner «Reintentar» sobre datos que sí cargaron.
  on(ReportsActions.exportReportFailure, (state) => ({
    ...state,
    exporting: false,
  })),
);
