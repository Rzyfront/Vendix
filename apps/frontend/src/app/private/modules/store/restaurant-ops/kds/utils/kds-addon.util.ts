/**
 * QUI-1000 — reglas de presentación de las adiciones en el KDS (modal de
 * verificación y detalle del ticket). Funciones puras para que los dos
 * modales no diverjan y se puedan probar sin TestBed.
 */

/**
 * Cantidad servida ya convertida a la unidad del rendimiento de la receta,
 * tal como la manda el backend en el ticket (`addon.served_in_yield_unit`).
 */
export interface KdsServedInYieldUnit {
  quantity: number | string;
  unit: string;
}

/**
 * Cantidad de una adición como la lee el cocinero: «×0.5 kg», «×250 g», «×2».
 * Devuelve `null` (no se muestra nada) solo cuando es 1 unidad sin unidad de
 * medida: «+ Vela ×1» no aporta nada. Las fraccionarias (0.5 kg) y las de 1 con
 * unidad (1 kg) SÍ se muestran — ocultarlas hacía que el cocinero no supiera
 * cuánto servir.
 */
export function formatAddonQuantity(
  quantity: number | string | null | undefined,
  uom: string | null | undefined,
): string | null {
  // QUI-1000 R4 (P2-4): sin cantidad válida no se muestra nada. `Number(null)`
  // y `Number('')` dan 0 y antes salía «×0 g».
  if (quantity == null || (typeof quantity === 'string' && quantity.trim() === '')) return null;
  const qty = Number(quantity);
  if (!Number.isFinite(qty)) return null;
  const unit = (uom ?? '').trim();
  if (!unit && qty === 1) return null;
  // Hasta 4 decimales (escala de la columna) y sin ceros de cola.
  const rounded = Math.round(qty * 10000) / 10000;
  return unit ? `×${rounded} ${unit}` : `×${rounded}`;
}

/**
 * Alias de unidades escritos a mano en la app (`'unidad'` en el rendimiento de
 * las recetas, `'unit'` en el catálogo y en las adiciones, `'gr'`, `'lt'`…).
 * Mismo mapa que el backend (`canonicalUomCode` en `addon-consumption.ts`).
 */
const UOM_ALIASES: Readonly<Record<string, string>> = {
  unit: 'unit', units: 'unit', unidad: 'unit', unidades: 'unit', und: 'unit', unds: 'unit',
  un: 'unit', ud: 'unit', uds: 'unit', u: 'unit',
  g: 'g', gr: 'g', grs: 'g', gramo: 'g', gramos: 'g', mg: 'mg',
  kg: 'kg', kgs: 'kg', kilo: 'kg', kilos: 'kg', kilogramo: 'kg', kilogramos: 'kg',
  ml: 'ml', mililitro: 'ml', mililitros: 'ml', cc: 'ml',
  l: 'L', lt: 'L', lts: 'L', litro: 'L', litros: 'L',
};

/** Código canónico de una unidad (`'Unidad'` → `'unit'`); desconocidas, tal cual. */
export function canonicalUomCode(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  return UOM_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}

/** Misma unidad una vez resueltos los alias (`'unit'` ≡ `'unidad'`). */
export function sameUomCode(a: string | null | undefined, b: string | null | undefined): boolean {
  return canonicalUomCode(a).toLowerCase() === canonicalUomCode(b).toLowerCase();
}

/** Resultado de escalar la receta de una adición a lo que se sirve. */
export type AddonRecipeScale =
  /** Multiplicar cada insumo de la receta completa por `factor`. */
  | { kind: 'scaled'; factor: number }
  /** Sin rendimiento o cantidad válidos: se muestra la receta tal cual. */
  | { kind: 'raw' }
  /**
   * La adición y el rendimiento están en unidades distintas que no se pueden
   * convertir (p. ej. «porción» vs «g», o catálogo no disponible): se muestra
   * la receta completa con advertencia, nunca una escala inventada.
   */
  | { kind: 'unit_mismatch'; addonUom: string; yieldUnit: string };

/**
 * Factor para pasar la receta (definida por su rendimiento) a la cantidad
 * servida de la adición: `servido / rendimiento`, con ambos en la misma
 * unidad. Si `addonUom` y `yieldUnit` difieren se usa la cantidad que el
 * backend ya convirtió a la unidad del rendimiento (`converted`); si no viene,
 * o viene en otra unidad que la receta cargada, `unit_mismatch`.
 *
 * El KDS NO convierte con el catálogo de UoM: `GET /store/uom` exige
 * `inventory:read`, que el rol kitchen no tiene (QUI-1000 R2).
 *
 * Ej.: Ganache 250 g sobre receta de 1000 g → factor 0.25.
 *      Ganache 250 g (= 0.25 kg) sobre receta de 1 kg → factor 0.25.
 */
export function addonRecipeScale(
  served: number | string | null | undefined,
  addonUom: string | null | undefined,
  yieldQuantity: number | string | null | undefined,
  yieldUnit: string | null | undefined,
  converted: KdsServedInYieldUnit | null | undefined,
): AddonRecipeScale {
  const yieldQty = Number(yieldQuantity ?? 0);
  let servedQty = Number(served ?? 0);
  if (!Number.isFinite(yieldQty) || yieldQty <= 0) return { kind: 'raw' };
  if (!Number.isFinite(servedQty) || servedQty <= 0) return { kind: 'raw' };

  const from = (addonUom ?? '').trim();
  const to = (yieldUnit ?? '').trim();
  // Sin unidad en alguno de los dos lados se asume la misma (contrato previo:
  // la adición se captura en la unidad mínima del rendimiento).
  // `'unit'` y `'unidad'` son la misma unidad (QUI-1000 R4, P2-3).
  if (from && to && !sameUomCode(from, to)) {
    const convertedQty = Number(converted?.quantity);
    const sameTarget = !!converted?.unit && sameUomCode(converted.unit, to);
    if (!sameTarget || !Number.isFinite(convertedQty) || convertedQty <= 0) {
      return { kind: 'unit_mismatch', addonUom: from, yieldUnit: to };
    }
    servedQty = convertedQty;
  }
  return { kind: 'scaled', factor: servedQty / yieldQty };
}

/** Insumo de la receta completa × factor, a 2 decimales y sin ceros de cola. */
export function scaleRecipeComponentQty(
  componentQuantity: number | string | null | undefined,
  scale: AddonRecipeScale,
): number {
  const base = Number(componentQuantity ?? 0);
  if (!Number.isFinite(base)) return 0;
  if (scale.kind !== 'scaled') return base;
  return Math.round(base * scale.factor * 100) / 100;
}
