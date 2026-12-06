import { createActionGroup, emptyProps, props } from '@ngrx/store';
import { ReportCategoryId } from '../interfaces/report.interface';
import { DateRangeFilter } from '../../analytics/interfaces/analytics.interface';

export const ReportsActions = createActionGroup({
  source: 'Reports',
  events: {
    // Category & selection
    'Set Category': props<{ category: ReportCategoryId | null }>(),
    'Select Report': props<{ reportId: string }>(),
    'Clear Report': emptyProps(),

    // Filters
    'Set Date Range': props<{ dateRange: DateRangeFilter }>(),
    'Set Fiscal Period': props<{ fiscalPeriodId: number | null }>(),
    // Filtros de datos del reporte (orden, categoría...): viajan como query
    // params extra en la recarga. `order` se traduce a sort_by/sort_direction.
    'Set Data Filters': props<{ filters: Record<string, string | null> }>(),

    // Pagination
    'Set Page': props<{ page: number }>(),
    'Set Items Per Page': props<{ itemsPerPage: number }>(),

    // Load report data
    'Load Report Data': emptyProps(),
    'Load Report Data Success': props<{ data: any[]; meta?: Record<string, any>; isSummary?: boolean; summaryData?: Record<string, any> }>(),
    'Load Report Data Failure': props<{ error: string; isForbidden?: boolean }>(),

    // Reintentar la carga tras un error (limpia la caché del reporte)
    'Retry Load Report Data': emptyProps(),

    // Export
    'Export Report Pdf': emptyProps(),
    'Export Report': emptyProps(),
    'Export Report Success': emptyProps(),
    'Export Report Failure': props<{ error: string }>(),
  },
});
