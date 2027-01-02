import { SelectorOption } from '../selector/selector.component';

/**
 * Filter type determines how the filter is rendered and behaves
 *
 * `'date-range'` proyecta `<vendix-date-range-filter>` (preset + rango) dentro
 * del dropdown. A diferencia del resto, NO ocupa una sola key en
 * `FilterValues`: se descompone en tres (`start`, `end`, `preset`) para que el
 * contrato `Record<string, string | string[] | null>` siga siendo plano y el
 * padre no tenga que decodificar JSON embebido en un string.
 */
export type FilterType =
  | 'select'
  | 'multi-select'
  | 'date'
  | 'date-range'
  /** Texto libre corto; se aplica al dejar de escribir. */
  | 'text'
  /** Número de 0 en adelante (p. ej. un valor en dinero). */
  | 'amount';

/**
 * Optional checkbox rendered under a filter control, inside the same
 * `filter-section`. Se usa para opciones que NO acotan el resultado sino que
 * cambian cómo se recuerda el filtro (p. ej. "fijar este período").
 *
 * Escribe su propia key en `FilterValues`: `'true'` cuando está marcado y
 * `null` cuando no. No cuenta como filtro activo (no acota datos).
 */
export interface FilterCheckboxConfig {
  /** Key del checkbox en `FilterValues` (valor `'true'` | `null`) */
  key: string;
  /** Texto visible junto al checkbox */
  label: string;
  /** Si true, el checkbox se deshabilita */
  disabled?: boolean;
}

/**
 * Pin compacto renderizado en el `dropdown-header`, junto al botón "Limpiar".
 * Misma semántica que `FilterCheckboxConfig`: escribe su propia key en
 * `FilterValues` (`'true'` | `null`) y NO cuenta como filtro activo.
 */
export interface HeaderPinConfig {
  /** Key del pin en `FilterValues` (valor `'true'` | `null`) */
  key: string;
  /** Texto visible junto al pin (p. ej. "Fijar") */
  label: string;
  /** Si true, el pin se deshabilita */
  disabled?: boolean;
}

/**
 * Configuration for a single filter in the dropdown
 */
export interface FilterConfig {
  /** Unique key for the filter (e.g., 'state', 'category_id') */
  key: string;
  /** Display label for the filter */
  label: string;
  /** Type of filter control */
  type: FilterType;
  /** Available options for the filter (not required for date type) */
  options?: SelectorOption[];
  /** Placeholder text when no value is selected */
  placeholder?: string;
  /** Whether the filter is disabled */
  disabled?: boolean;
  /** Help text shown below the filter */
  helpText?: string;
  /** Default value to restore when filters are cleared (instead of null) */
  defaultValue?: string | string[];
  /**
   * `false`: no suma al contador de filtros activos. Para controles que cambian
   * cómo se ve el resultado y no lo acotan (p. ej. la vista Mes/Día de la
   * Agenda en celular). Default: cuenta.
   */
  countsAsActive?: boolean;

  /**
   * Sólo `type: 'select'`: lista con búsqueda. Sin definir, un panel
   * `adaptive` la activa cuando hay muchas opciones; los demás no.
   */
  searchable?: boolean;

  /**
   * Checkbox opcional debajo del control principal, dentro del mismo bloque
   * del filtro. Ver `FilterCheckboxConfig`.
   */
  checkbox?: FilterCheckboxConfig;

  // --- Sólo para `type: 'date-range'` ---------------------------------------

  /** Key de `FilterValues` para la fecha inicial. Default: `${key}_start`. */
  startKey?: string;
  /** Key de `FilterValues` para la fecha final. Default: `${key}_end`. */
  endKey?: string;
  /** Key de `FilterValues` para el preset elegido. Default: `${key}_preset`. */
  presetKey?: string;
  /** Muestra el selector de presets (Hoy, Este Mes...). Default: `true`. */
  showPresets?: boolean;
  /**
   * Fin de «Esta semana / Este mes / Este año»: `'toDate'` (hoy, default de
   * reportes) o `'fullPeriod'` (cierre del periodo, para agendas con futuro).
   */
  presetRange?: 'toDate' | 'fullPeriod';
  /** Zona horaria de la tienda para calcular «Hoy», «Este mes»... */
  timezone?: string | null;
  /** Sin fechas aplicadas, el selector queda vacío en vez de «Este Mes». */
  emptyWhenUnset?: boolean;
  /**
   * Con `calendar` y `emptyWhenUnset`, el rango acepta sólo «Desde» o sólo
   * «Hasta». `true` donde la consulta necesita los dos extremos.
   */
  requireBothEnds?: boolean;
  /** Calendario de rango (dos meses, atajos) en vez de período + fechas. */
  calendar?: boolean;
  /** Con `calendar`: elegir también hora inicial y final. */
  withTime?: boolean;
  /**
   * Con `calendar` y `withTime`: atajo «24H» (últimas 24 horas). La pantalla
   * debe guardar el preset `last24h` y recalcularlo en cada consulta.
   */
  last24h?: boolean;
  /** Con `calendar`: aclaración visible dentro del calendario. */
  calendarNote?: string;
}

/** Filtro activo que el panel `adaptive` muestra y deja quitar por separado. */
export interface ActiveFilterChip {
  key: string;
  label: string;
  value: string;
  /** `false`: siempre tiene valor (p. ej. el período de un reporte). */
  removable: boolean;
}

/**
 * Action button configuration for the dropdown
 */
export interface DropdownAction {
  /** Display label for the action */
  label: string;
  /** Icon name (Lucide icon) */
  icon: string;
  /** Action identifier emitted when clicked */
  action: string;
  /** Visual variant of the action button */
  variant?: 'primary' | 'outline' | 'destructive';
  /** Whether the action is disabled */
  disabled?: boolean;
}

/**
 * Type for filter values - maps filter keys to their values
 * Single-select filters have string | null values
 * Multi-select filters have string[] values
 */
export type FilterValues = Record<string, string | string[] | null>;
