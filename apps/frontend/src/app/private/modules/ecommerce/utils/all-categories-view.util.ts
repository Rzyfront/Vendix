import { Params } from '@angular/router';

/**
 * QUI-1335 — Vista «Ver todo» de la sección Categorías del inicio: la página de
 * productos con todas las categorías arriba. Vive en la URL para que «atrás»
 * vuelva a ella y para que los demás enlaces a productos sigan igual.
 */
export const ALL_CATEGORIES_QUERY_PARAMS = { view: 'categories' } as const;

/** Parámetros con los que la persona ya está buscando, filtrando o paginando. */
const NARROWING_PARAMS = [
  'search',
  'category',
  'category_id',
  'category_ids',
  'categories',
  'brand',
  'brand_id',
  'brand_ids',
  'brands',
  'min_price',
  'max_price',
] as const;

/** Solo la primera página, sin búsqueda ni filtros, muestra las categorías arriba. */
export function isAllCategoriesView(params: Params): boolean {
  return (
    params['view'] === ALL_CATEGORIES_QUERY_PARAMS.view &&
    !(Number(params['page']) > 1) &&
    NARROWING_PARAMS.every((key) => !params[key])
  );
}
