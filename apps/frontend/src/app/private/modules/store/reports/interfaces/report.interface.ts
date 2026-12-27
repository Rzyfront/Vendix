export type ReportCategoryId =
  | 'overview'
  | 'sales'
  | 'inventory'
  | 'products'
  | 'customers'
  | 'purchases'
  | 'reviews'
  | 'financial'
  | 'accounting'
  | 'payroll'
  | 'payments'
  | 'dispatch'
  | 'hospitality';

export type ReportType = 'summary' | 'list' | 'nested';

export interface SummaryField {
  key: string;
  label: string;
  type: 'currency' | 'number' | 'text' | 'percentage';
  format?: string;
}

export interface SummaryLayoutConfig {
  sections?: { title: string; fields: SummaryField[] }[];
  fields: SummaryField[];
}

export interface ReportStatField {
  key: string;
  label: string;
  type: 'currency' | 'number' | 'text' | 'percentage' | 'date';
  icon: string;
  /**
   * Cómo se agrega la columna sobre las filas cuando el backend no envía el
   * stat. Por defecto `sum`; `weighted_avg` exige `weightKey` (QUI-697: un
   * promedio de promedios no se suma).
   */
  aggregate?: 'sum' | 'weighted_avg';
  /** Columna de peso para `weighted_avg` (p. ej. `total_reviews`). */
  weightKey?: string;
}

export interface ReportDefinition {
  id: string;
  category: ReportCategoryId;
  title: string;
  description: string;
  detailedDescription: string;
  icon: string; // Lucide icon name
  requiresDateRange: boolean;
  requiresFiscalPeriod: boolean;
  /**
   * Cómo usa el período este reporte. Sin declararlo, admite fecha y hora.
   * - `day`: cuenta por días completos; la hora se descarta.
   * - `mixed`: admite hora, pero alguna de sus cifras cuenta por día completo.
   * - `snapshot`: muestra el estado del momento; el período no cambia los datos.
   */
  periodMode?: 'day' | 'mixed' | 'snapshot';
  columns: ReportColumn[];
  exportFilename: string;
  dataEndpoint: string;
  /**
   * FT2: la ruta carga una pantalla propia que pide sus propios filtros (p. ej.
   * el libro auxiliar exige cuenta o tercero). El flujo genérico nunca pide
   * `dataEndpoint` para este reporte.
   */
  ownScreen?: boolean;
  exportEndpoint?: string;
  /** Endpoint del PDF del reporte (mismas filas y totales que la pantalla y el XLSX). */
  pdfEndpoint?: string;
  /**
   * Acción por fila que lleva a otra pantalla (p. ej. «Ver nómina»). El id
   * viaja en la URL, nunca se muestra al usuario.
   */
  rowAction?: ReportRowAction;
  /**
   * Meses hacia atrás desde el inicio del mes actual para el rango por
   * defecto. Con el rango sin tocar («Este mes»), evita «Sin datos» a
   * inicio de mes cuando lo útil ocurrió el mes anterior.
   */
  defaultRangeMonthsBack?: number;
  fullViewRoute?: string;
  route: string;
  type?: ReportType;
  keyMapping?: Record<string, string>;
  trackKey?: string;
  /** Toma las filas de data[rowsPath] cuando el endpoint devuelve un objeto. */
  rowsPath?: string;
  summaryLayout?: SummaryLayoutConfig;
  stats?: ReportStatField[];
  serverPagination?: boolean;
  dataFilters?: ReportDataFilter[];
  /**
   * Subconjunto (y orden) de `columns` para la tabla en pantalla. El XLSX lo
   * genera el backend con TODAS sus columnas; esto solo reduce el preview.
   * Si no se declara, la pantalla muestra todas las columnas.
   */
  previewColumns?: string[];
  /**
   * TTL de la caché de datos del reporte en ms. Para consultas pesadas
   * (p. ej. arqueo de caja). Si no se declara, aplica el TTL global (30 s).
   */
  cacheTtlMs?: number;
}

/** Total del footer del preview: una columna con `footer` y su valor del rango. */
export interface ReportFooterTotal {
  key: string;
  header: string;
  type: ReportColumn['type'];
  value: number;
}

export interface ReportAdaptedData {
  data: any[];
  meta?: Record<string, any>;
  isSummary?: boolean;
  summaryData?: Record<string, any>;
}

/**
 * Filtro extra declarado por un reporte y resuelto en cliente/servidor según
 * el caso. `key: 'order'` usa el preset alfabético compartido
 * (`buildAlphabeticalOrderFilter`); cualquier otra key con
 * `optionsSource: 'categories'` se pinta como select de categorías y
 * `optionsSource: 'plants'` como select de plantas de manufactura y
 * `optionsSource: 'staff'` como select de personal de la tienda (vendedor, cobrador).
 * `optionsSource: 'cash_registers' | 'cash_sessions'` (QUI-1288): cajas y sesiones de caja.
 */
export interface ReportDataFilter {
  key: string;
  label: string;
  placeholder?: string;
  optionsSource?: 'categories' | 'plants' | 'staff' | 'cash_registers' | 'cash_sessions';
}

export interface ReportRowAction {
  label: string;
  icon?: string;
  /** Ruta destino (sin id). */
  route: string;
  /** Clave de la fila con el id interno que se envía como query param. */
  idKey: string;
  /** Nombre del query param. */
  queryParam: string;
}

export interface ReportColumn {
  key: string;
  header: string;
  type: 'text' | 'number' | 'currency' | 'date' | 'date-only' | 'percentage';
  align?: 'left' | 'center' | 'right';
  footer?: 'sum' | 'average' | 'count';
  badge?: boolean;
  badgeConfig?: {
    type?: 'status' | 'custom';
    colorKey?: string;
    colorMap?: Record<string, string>;
    colorFn?: (value: any, item?: any) => string | null | undefined;
    size?: 'sm' | 'md' | 'lg';
  };
  transform?: (value: any, row?: any) => string;
}

export interface ReportCategory {
  id: ReportCategoryId;
  label: string;
  description: string;
  icon: string;
  color: string;
  panelUiKey?: string;
}
