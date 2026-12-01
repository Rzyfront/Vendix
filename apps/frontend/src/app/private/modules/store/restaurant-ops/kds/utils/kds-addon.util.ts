/**
 * QUI-1000 — reglas de presentación de las adiciones en el KDS (modal de
 * verificación y detalle del ticket). Funciones puras para que los dos
 * modales no diverjan y se puedan probar sin TestBed.
 */

/** Entrada mínima del catálogo de UoM (`GET /store/uom`) que usa la conversión. */
export interface KdsUomFactor {
  code: string;
  dimension: string;
  factor_to_base: number | string;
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
  const qty = Number(quantity);
  if (!Number.isFinite(qty)) return null;
  const unit = (uom ?? '').trim();
  if (!unit && qty === 1) return null;
  // Hasta 4 decimales (escala de la columna) y sin ceros de cola.
  const rounded = Math.round(qty * 10000) / 10000;
  return unit ? `×${rounded} ${unit}` : `×${rounded}`;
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

function findUnit(
  catalog: readonly KdsUomFactor[] | null | undefined,
  code: string,
): KdsUomFactor | undefined {
  if (!catalog?.length) return undefined;
  return (
    catalog.find((u) => u.code === code) ??
    catalog.find((u) => u.code.toLowerCase() === code.toLowerCase())
  );
}

/**
 * Factor para pasar la receta (definida por su rendimiento) a la cantidad
 * servida de la adición: `servido / rendimiento`, con ambos en la misma
 * unidad. Si `addonUom` y `yieldUnit` difieren se convierte con el catálogo
 * de UoM (`factor_to_base`, misma dimensión); si no se puede, `unit_mismatch`.
 *
 * Ej.: Ganache 250 g sobre receta de 1000 g → factor 0.25.
 *      Ganache 250 g sobre receta de 1 kg → 250 g = 0.25 kg → factor 0.25.
 */
export function addonRecipeScale(
  served: number | string | null | undefined,
  addonUom: string | null | undefined,
  yieldQuantity: number | string | null | undefined,
  yieldUnit: string | null | undefined,
  catalog: readonly KdsUomFactor[] | null | undefined,
): AddonRecipeScale {
  const yieldQty = Number(yieldQuantity ?? 0);
  let servedQty = Number(served ?? 0);
  if (!Number.isFinite(yieldQty) || yieldQty <= 0) return { kind: 'raw' };
  if (!Number.isFinite(servedQty) || servedQty <= 0) return { kind: 'raw' };

  const from = (addonUom ?? '').trim();
  const to = (yieldUnit ?? '').trim();
  // Sin unidad en alguno de los dos lados se asume la misma (contrato previo:
  // la adición se captura en la unidad mínima del rendimiento).
  if (from && to && from.toLowerCase() !== to.toLowerCase()) {
    const fromUnit = findUnit(catalog, from);
    const toUnit = findUnit(catalog, to);
    const fromFactor = Number(fromUnit?.factor_to_base);
    const toFactor = Number(toUnit?.factor_to_base);
    if (
      !fromUnit ||
      !toUnit ||
      fromUnit.dimension !== toUnit.dimension ||
      !Number.isFinite(fromFactor) ||
      !Number.isFinite(toFactor) ||
      fromFactor <= 0 ||
      toFactor <= 0
    ) {
      return { kind: 'unit_mismatch', addonUom: from, yieldUnit: to };
    }
    servedQty = (servedQty * fromFactor) / toFactor;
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
