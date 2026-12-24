/**
 * QUI-1292 — «Activar filtros rápidos» (barra de categorías bajo el navbar).
 *
 * Lee `ecommerce.catalog.enable_quick_filters` de la respuesta de
 * `GET /ecommerce/catalog/config/public`. Opt-in: solo un `true` explícito la
 * enciende; ausente o cualquier otro valor deja la tienda como estaba.
 */
export function quickFiltersEnabled(config: unknown): boolean {
  if (!config || typeof config !== 'object') return false;
  const catalog = (
    config as { ecommerce?: { catalog?: { enable_quick_filters?: unknown } } }
  ).ecommerce?.catalog;
  return catalog?.enable_quick_filters === true;
}

/**
 * Categoría que la persona está viendo en la vista de productos, o `null`.
 * Usa los mismos parámetros que entiende el catálogo (`category_ids`,
 * `category`, `category_id`); con varias categorías elegidas no marca ninguna.
 */
export function activeQuickFilterCategoryId(url: string): string | null {
  const [path_and_query] = url.split('#');
  const [path, query = ''] = path_and_query.split('?');
  if ((path.replace(/\/+$/, '') || '/') !== '/catalog') return null;

  const params = new URLSearchParams(query);
  const raw =
    params.get('category_ids') ||
    params.get('category') ||
    params.get('category_id');
  if (!raw) return null;

  const ids = raw
    .split(',')
    .map((id) => id.trim())
    .filter((id) => /^\d+$/.test(id));
  return ids.length === 1 ? String(Number(ids[0])) : null;
}
