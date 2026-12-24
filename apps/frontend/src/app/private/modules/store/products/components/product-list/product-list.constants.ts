/**
 * QUI-729 — defaults unicos del listado de productos.
 *
 * Antes, el mismo default vivía escrito a mano en cuatro sitios:
 *   - `products.component.ts` (inicializacion de `currentFilters`).
 *   - `product-list.component.ts` (inicializacion de `filterValues`).
 *   - `product-list.component.ts emitQuery` (fallback si el dropdown esta vacio).
 *   - `product-list.component.ts clearFilters` (cuando "Limpiar todo" restaura).
 *
 * Cuatro copias permitian que la UI y la peticion se desincronizaran sin
 * que nadie lo notara: el dropdown mostraba "Productos" (default) mientras
 * la peticion salia sin `is_ingredient`, devolviendo 106. La constante
 * unica elimina la posibilidad de divergencia.
 */

/**
 * Estado inicial de `filterValues` en el dropdown del listado. Las pestañas
 * Venta · Insumos · Uso interno reemplazaron el filtro tri-estado
 * Productos / Insumos / Todos, así que el dropdown arranca vacío.
 */
export const PRODUCT_LIST_DEFAULT_FILTER_VALUES = {} as const;

/** Id de la pestaña "Todos": no filtra por naturaleza. */
export const ALL_NATURES_TAB = 'all' as const;

/**
 * Query inicial que el padre (ProductsComponent) usa para que la primera
 * peticion ya llegue filtrada (evita la carrera de QUI-729 contra
 * `afterNextRender(() => this.emitQuery())` del hijo). La pestaña por
 * defecto es Venta.
 */
export const PRODUCT_LIST_DEFAULT_QUERY = {
  usage_nature: 'sale',
} as const;

/**
 * QUI-1315 — filtros rápidos por categoría en la fila de la naturaleza.
 * Se muestran todas las categorías de la tienda (la fila tiene desplazamiento
 * horizontal) y un prefijo para distinguir su id del de las pestañas de
 * naturaleza en el mismo `app-scrollable-tabs`.
 */
export const CATEGORY_TAB_PREFIX = 'cat:';

/** Estado de la carga de las categorías principales. */
export type TopCategoriesStatus = 'loading' | 'ready' | 'error';
