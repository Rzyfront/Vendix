/**
 * Dónde se produce cada producto: `kitchen` = Cocina,
 * `plant` = Planta. Espejo de `production-site.util.ts` del backend.
 */
export type ProductionSite = 'kitchen' | 'plant';

type Industries = readonly string[] | null | undefined;

const has = (industries: Industries, industry: string) =>
  (industries ?? []).includes(industry);

/**
 * La tienda manda a producción las líneas producibles (selector Del stock / A
 * producción en el POS): restaurante (Cocina) y manufactura (Planta). Espeja la
 * compuerta de `resolveLineDestinations` del backend.
 */
export function usesProductionDestinations(industries: Industries): boolean {
  return has(industries, 'restaurant') || has(industries, 'manufacturing');
}

/** El formulario muestra "Dónde se produce": con manufactura y producto por lote. */
export function productionSiteVisible(industries: Industries, isBatchProduced: boolean): boolean {
  return has(industries, 'manufacturing') && isBatchProduced === true;
}

/** Solo cocina: restaurante sin manufactura, no hay órdenes con fórmula. */
export function kitchenOnlyProduction(industries: Industries): boolean {
  return has(industries, 'restaurant') && !has(industries, 'manufacturing');
}

/** Restaurante + manufactura: la industria no decide, el producto debe decirlo. */
export function productionSiteRequired(industries: Industries, isBatchProduced: boolean): boolean {
  return productionSiteVisible(industries, isBatchProduced) && has(industries, 'restaurant');
}

/** Aviso "Elige dónde se produce": obligatorio y vacío (también productos existentes). */
export function productionSiteMissing(
  industries: Industries,
  isBatchProduced: boolean,
  site: string | null | undefined,
): boolean {
  return productionSiteRequired(industries, isBatchProduced) && !site;
}

/** Opciones del selector: Cocina solo existe si la tienda es restaurante. */
export function productionSiteOptions(
  industries: Industries,
): Array<{ value: ProductionSite; label: string }> {
  return [
    ...(has(industries, 'restaurant')
      ? [{ value: 'kitchen' as const, label: 'Cocina' }]
      : []),
    { value: 'plant' as const, label: 'Planta' },
  ];
}

/**
 * QUI-1001 — qué API y pantalla de producción sirven a la tienda.
 *
 * Producción (`store/production-orders/*`, `/admin/manufacturing/orders`)
 * es de restaurante y su guard de industria (`restaurant_ops_production`) es de
 * enforcement duro: una tienda solo manufactura recibe 403. Planta tiene su
 * propia API (`store/manufacturing/orders/*`, guard `manufacturing_orders`) y
 * sus propias pantallas, sobre las mismas filas de `production_orders` y el
 * mismo stream de eventos.
 *  - `restaurant`: la tienda tiene restaurante (también restaurante + manufactura:
 *    su stream pasa el guard y lleva los eventos de cocina y de planta).
 *  - `manufacturing`: solo manufactura → Planta.
 *  - `null`: ninguna de las dos → no hay producción que abrir.
 */
export type ProductionScope = 'restaurant' | 'manufacturing';

export function productionScopeFor(industries: Industries): ProductionScope | null {
  if (has(industries, 'restaurant')) return 'restaurant';
  if (has(industries, 'manufacturing')) return 'manufacturing';
  return null;
}

/** Ruta del detalle de una orden de producción según el scope de la tienda. */
export function productionOrderDetailRoute(
  scope: ProductionScope | null,
  id: number,
): [string, number] | null {
  if (scope === 'restaurant') return ['/admin/manufacturing/kitchen/orders', id];
  if (scope === 'manufacturing') return ['/admin/manufacturing/orders', id];
  return null;
}
