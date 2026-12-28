/** Por qué una línea no se puede despachar por existencias (QUI-557). */
export type DispatchShortageReason =
  | 'no_stock'
  | 'reserved_by_others'
  | 'variant_required'
  | 'location_unresolved';

export interface DispatchStockFacts {
  requested: number;
  /** Disponible en la bodega más lo apartado para ESTA orden. */
  available: number;
  on_hand: number;
  reserved_total: number;
  reserved_for_order: number;
  /** La línea no trae variante. */
  is_base_line: boolean;
  /** Disponible en las variantes del producto, en la misma bodega. */
  variants_available: number;
  allow_oversell: boolean;
}

/**
 * Regla única de existencias de la remisión: la usan el despacho real
 * (`validateDispatchItemsStock`) y la vista previa masiva (`findStockBlockers`),
 * así que lo que promete la vista previa es lo que pasa al guardar.
 *
 * `null` = se puede despachar. `oversold` = no alcanza, pero la tienda permite
 * vender sin existencias.
 */
export function dispatchShortage(
  facts: DispatchStockFacts,
): Exclude<DispatchShortageReason, 'location_unresolved'> | 'oversold' | null {
  if (facts.available >= facts.requested) return null;
  // Una variante no es despachable como producto base: se corrige la línea.
  if (
    facts.is_base_line &&
    facts.on_hand <= 0 &&
    facts.variants_available > 0
  ) {
    return 'variant_required';
  }
  if (facts.allow_oversell) return 'oversold';
  // Hay unidades físicas y lo único que lo impide son reservas ajenas.
  const reserved_by_others = Math.max(
    0,
    facts.reserved_total - facts.reserved_for_order,
  );
  return reserved_by_others > 0 &&
    facts.on_hand - facts.reserved_for_order >= facts.requested
    ? 'reserved_by_others'
    : 'no_stock';
}

export function describeDispatchShortage(
  reason: DispatchShortageReason,
  line: { product_name: string; requested: number; available: number },
): string {
  const { product_name, requested } = line;
  const available = Math.max(0, line.available);
  switch (reason) {
    case 'variant_required':
      return `«${product_name}» se maneja por variante y la orden no dice cuál`;
    case 'location_unresolved':
      return `«${product_name}» no tiene bodega de despacho: configura la bodega principal de la tienda`;
    case 'reserved_by_others':
      return `«${product_name}» está apartado para otras órdenes: hay ${available} libres y se necesitan ${requested}`;
    default:
      return `No alcanzan las existencias de «${product_name}»: hay ${available} y se necesitan ${requested}`;
  }
}
