/**
 * Venta cruzada antes de pagar (QUI-1138): «¿Se te olvidó algo?».
 *
 * Lógica pura del paso: normaliza la configuración guardada en
 * `settings.ecommerce.checkout.cross_sell` y decide qué productos sugerir a
 * partir del carrito. El componente solo pide los candidatos al catálogo
 * público y pinta el resultado.
 */

export const DEFAULT_CROSS_SELL_TITLE = '¿Se te olvidó algo?';
export const DEFAULT_CROSS_SELL_MAX_ITEMS = 6;
export const MAX_CROSS_SELL_ITEMS = 12;

export interface CrossSellConfig {
  title: string;
  product_ids: number[];
  category_ids: number[];
  max_items: number;
}

/** Campos del producto del catálogo público que usa la regla. */
export interface CrossSellCandidate {
  id: number;
  categories?: { id: number }[] | null;
  is_available?: boolean;
  is_available_now?: boolean;
  track_inventory?: boolean;
  product_type?: string | null;
  requires_booking?: boolean;
  is_plan?: boolean;
  variant_count?: number;
  sale_unit_count?: number;
  variants?: { is_available?: boolean }[];
}

function toIdList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const ids = value
    .map((v) => Number(v))
    .filter((v) => Number.isInteger(v) && v > 0);
  return Array.from(new Set(ids));
}

/**
 * Configuración efectiva del paso, o `null` cuando el paso no aplica: apagado
 * (opt-in, `enabled === true`), ausente o sin productos ni categorías.
 */
export function normalizeCrossSellConfig(raw: unknown): CrossSellConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const source = raw as Record<string, unknown>;
  if (source['enabled'] !== true) return null;

  const product_ids = toIdList(source['product_ids']);
  const category_ids = toIdList(source['category_ids']);
  if (product_ids.length === 0 && category_ids.length === 0) return null;

  const title =
    typeof source['title'] === 'string' && source['title'].trim()
      ? source['title'].trim()
      : DEFAULT_CROSS_SELL_TITLE;

  const rawMax = Number(source['max_items']);
  const max_items =
    Number.isInteger(rawMax) && rawMax >= 1
      ? Math.min(rawMax, MAX_CROSS_SELL_ITEMS)
      : DEFAULT_CROSS_SELL_MAX_ITEMS;

  return { title, product_ids, category_ids, max_items };
}

/**
 * True cuando el producto no se puede comprar ahora: agotado, fuera del
 * horario de la carta o con todas sus variantes agotadas. Mismo criterio que
 * `ProductCardComponent.isUnavailable`.
 */
export function isCrossSellUnavailable(product: CrossSellCandidate): boolean {
  if (product.is_available_now === false) return true;
  if (product.product_type === 'service') return false;
  if (product.track_inventory === false) return false;
  const variants = product.variants;
  if (variants && variants.length > 0) {
    return variants.every((v) => v.is_available === false);
  }
  return product.is_available === false;
}

/**
 * Un servicio con reserva o un plan necesitan elegir fecha y hora en su
 * propio flujo: no se pueden sumar con un toque desde el checkout.
 */
export function isCrossSellBookable(product: CrossSellCandidate): boolean {
  if (product.is_plan === true) return true;
  return product.product_type === 'service' && product.requires_booking === true;
}

/** El producto tiene variantes o presentaciones: abre su selector antes de agregarse. */
export function crossSellNeedsSelector(product: CrossSellCandidate): boolean {
  return (product.variant_count ?? 0) > 0 || (product.sale_unit_count ?? 0) > 1;
}

export interface CrossSellSelectionInput<T extends CrossSellCandidate> {
  config: CrossSellConfig;
  /** Productos configurados uno a uno, en cualquier orden. */
  explicit_products: T[];
  /** Productos de las categorías configuradas. */
  category_products: T[];
  /** Productos que ya están en el carrito. */
  cart_product_ids: number[];
  /** Categorías de los productos del carrito. */
  cart_category_ids: number[];
}

/**
 * Productos a sugerir, en orden: primero los elegidos uno a uno (en el orden
 * configurado) y luego los de las categorías. Reglas:
 *  - nunca un producto que ya está en el carrito;
 *  - nunca uno agotado, fuera de horario o que exige reserva;
 *  - si el carrito ya lleva algo de una categoría configurada, esa categoría
 *    no se vuelve a ofrecer (aplica a lo que llega por categoría);
 *  - como máximo `max_items`. Lista vacía ⇒ el paso se salta.
 */
export function selectCrossSellSuggestions<T extends CrossSellCandidate>(
  input: CrossSellSelectionInput<T>,
): T[] {
  const { config } = input;
  const inCart = new Set(input.cart_product_ids);
  const cartCategories = new Set(input.cart_category_ids);
  const configuredCategories = new Set(config.category_ids);
  const pendingCategories = new Set(
    config.category_ids.filter((id) => !cartCategories.has(id)),
  );

  const seen = new Set<number>();
  const result: T[] = [];

  const accept = (product: T): void => {
    if (result.length >= config.max_items) return;
    if (seen.has(product.id) || inCart.has(product.id)) return;
    if (isCrossSellUnavailable(product) || isCrossSellBookable(product)) return;
    seen.add(product.id);
    result.push(product);
  };

  const explicitOrder = new Map(config.product_ids.map((id, i) => [id, i]));
  [...input.explicit_products]
    .filter((p) => explicitOrder.has(p.id))
    .sort((a, b) => explicitOrder.get(a.id)! - explicitOrder.get(b.id)!)
    .forEach(accept);

  for (const product of input.category_products) {
    const productCategories = (product.categories ?? [])
      .map((c) => c.id)
      .filter((id) => configuredCategories.has(id));
    // Solo cuenta si alguna de sus categorías configuradas sigue pendiente.
    if (!productCategories.some((id) => pendingCategories.has(id))) continue;
    accept(product);
  }

  return result;
}
