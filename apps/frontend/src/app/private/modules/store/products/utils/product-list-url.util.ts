import { Params } from '@angular/router';

import { ProductQueryDto, ProductState } from '../interfaces';
import {
  ALL_NATURES_TAB,
  PRODUCT_LIST_DEFAULT_QUERY,
} from '../components/product-list/product-list.constants';
import { USAGE_NATURE_ORDER } from './usage-nature.util';
import { isImportRunId } from '../../settings/imports/components/import-result-links/import-run-query';
import { initialPageSize } from '../../../../../shared/utils/panel-reading.util';

/**
 * QUI-1331 — la búsqueda, los filtros y la página de Productos viven en la URL,
 * para que sobrevivan a editar un producto, guardar, volver o recargar.
 */
export interface ProductListUrlState {
  search: string;
  filters: Partial<ProductQueryDto>;
  page: number;
  limit: number;
}

export const PRODUCT_LIST_DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;

const isPositiveInt = (value: string) => /^[1-9]\d{0,8}$/.test(value);

/**
 * Filtros que viajan en la URL y los valores que se aceptan. Lo demás (una URL
 * editada a mano) se ignora: nunca llega al backend. «Archivado» queda fuera a
 * propósito: es un producto eliminado y no se lista (QUI-1097).
 */
const FILTER_RULES = {
  state: (v: string) => v === ProductState.ACTIVE || v === ProductState.INACTIVE,
  category_id: isPositiveInt,
  brand_id: isPositiveInt,
  product_type: (v: string) => v === 'physical' || v === 'service',
  is_lodging: (v: string) => v === 'true' || v === 'false',
  usage_nature: (v: string) =>
    v === ALL_NATURES_TAB || (USAGE_NATURE_ORDER as string[]).includes(v),
  import_run: isImportRunId,
} as const;

type FilterKey = keyof typeof FILTER_RULES;
const FILTER_KEYS = Object.keys(FILTER_RULES) as FilterKey[];

/** Todas las claves de la URL que pertenecen al listado. */
const LIST_KEYS = ['search', ...FILTER_KEYS, 'page', 'limit'] as const;

function first(value: unknown): string {
  const single = Array.isArray(value) ? value[0] : value;
  return single === undefined || single === null ? '' : String(single);
}

/**
 * Cantidad por página de un enlace que no la trae: en la primera, la que
 * prefiere la persona (QUI-1395); en las demás, la de siempre, para que «página
 * 3» muestre lo mismo a quien lo abra.
 */
function impliedLimit(page: number): number {
  return page > 1 ? PRODUCT_LIST_DEFAULT_LIMIT : initialPageSize(PRODUCT_LIST_DEFAULT_LIMIT);
}

/** Estado → parámetros. Los valores por defecto se omiten (URL limpia). */
export function toProductListParams(
  state: ProductListUrlState,
): Record<string, string> {
  const params: Record<string, string> = {};
  if (state.search) params['search'] = state.search;

  for (const key of FILTER_KEYS) {
    let value = first(state.filters[key]);
    if (key === 'usage_nature') {
      // Sin naturaleza = pestaña «Todos»; Venta es la pestaña por defecto.
      value = value || ALL_NATURES_TAB;
      if (value === PRODUCT_LIST_DEFAULT_QUERY.usage_nature) continue;
    }
    if (value && FILTER_RULES[key](value)) params[key] = value;
  }

  if (state.page > 1) params['page'] = String(state.page);
  if (state.limit !== impliedLimit(state.page)) {
    params['limit'] = String(state.limit);
  }
  return params;
}

/** Parámetros → estado, descartando lo que no sea válido. */
export function readProductListParams(params: Params): ProductListUrlState {
  const filters: Record<string, string | number | boolean> = {
    ...PRODUCT_LIST_DEFAULT_QUERY,
  };
  for (const key of FILTER_KEYS) {
    const value = first(params[key]);
    if (!value || !FILTER_RULES[key](value)) continue;
    if (key === 'category_id' || key === 'brand_id') {
      filters[key] = Number(value);
    } else if (key === 'is_lodging') {
      filters[key] = value === 'true';
    } else if (value === ALL_NATURES_TAB) {
      delete filters[key];
    } else {
      filters[key] = value;
    }
  }

  const rawPage = first(params['page']);
  const page = isPositiveInt(rawPage) ? Number(rawPage) : 1;
  const limit = first(params['limit']);
  return {
    search: first(params['search']),
    filters: filters as Partial<ProductQueryDto>,
    page,
    limit:
      isPositiveInt(limit) && Number(limit) <= MAX_LIMIT
        ? Number(limit)
        : impliedLimit(page),
  };
}

/** `true` si dos estados se ven igual en la URL. */
export function sameProductListState(
  a: ProductListUrlState,
  b: ProductListUrlState,
): boolean {
  const pa = toProductListParams(a);
  const pb = toProductListParams(b);
  return LIST_KEYS.every((key) => pa[key] === pb[key]);
}

/**
 * Parámetros para actualizar la URL con `queryParamsHandling: 'merge'`: lo que
 * ya no aplica va en `null` (se quita) y los parámetros ajenos se respetan.
 */
export function toProductListMergeParams(state: ProductListUrlState): Params {
  const params = toProductListParams(state);
  return Object.fromEntries(LIST_KEYS.map((key) => [key, params[key] ?? null]));
}

/**
 * Lo que el listado le pasa a la pantalla de alta/edición para poder volver.
 * Los filtros van juntos en `fromFilters` porque esa pantalla ya usa
 * `product_type` e `is_combo` de la URL para prellenar el formulario.
 */
export function toProductListReturnParams(state: ProductListUrlState): Params {
  const { page: _page, ...filters } = toProductListParams(state);
  const fromFilters = new URLSearchParams(filters).toString();
  return { fromPage: state.page, ...(fromFilters && { fromFilters }) };
}

/** Parámetros del listado al volver; `undefined` si no se vino desde él. */
export function readProductListReturnParams(params: Params): Params | undefined {
  const fromPage = first(params['fromPage']);
  const fromFilters = first(params['fromFilters']);
  if (!fromPage && !fromFilters) return undefined;
  // La página va antes de normalizar: de ella depende la cantidad que se omite.
  const page = fromPage || 1;
  const filters = Object.fromEntries(new URLSearchParams(fromFilters));
  return {
    ...toProductListParams(readProductListParams({ ...filters, page })),
    page,
  };
}
