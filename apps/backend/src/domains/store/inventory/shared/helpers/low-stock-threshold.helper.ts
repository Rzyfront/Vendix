import type { StoreSettings } from '../../../settings/interfaces/store-settings.interface';

export const DEFAULT_LOW_STOCK_THRESHOLD = 10;

type SettingsLike = Pick<StoreSettings, 'inventory'> | null | undefined;

export interface ProductLowStockThresholdSource {
  reorder_point?: number | string | null;
  min_stock_level?: number | string | null;
}

export interface StockLevelLowStockThresholdSource {
  reorder_point?: number | string | null;
}

export function resolveConfiguredLowStockThreshold(
  settings: SettingsLike,
): number {
  const configured = toFiniteNumber(settings?.inventory?.low_stock_threshold);

  return configured !== null && configured >= 0
    ? configured
    : DEFAULT_LOW_STOCK_THRESHOLD;
}

export function resolveProductLowStockThreshold(
  settings: SettingsLike,
  source?: ProductLowStockThresholdSource | null,
): number {
  return (
    toPositiveNumber(source?.reorder_point) ??
    toPositiveNumber(source?.min_stock_level) ??
    resolveConfiguredLowStockThreshold(settings)
  );
}

/**
 * Umbral de stock bajo de una fila `stock_levels` junto con su producto.
 *
 * Fuente única para la notificación de stock bajo y el listado de alertas de
 * la tienda (QUI-861): reorder_point de la fila → reorder_point del producto →
 * stock mínimo del producto → umbral de la tienda → 10. Si la fila trae
 * `reorder_point` en null/undefined se usa el del producto; luego solo cuentan
 * los valores mayores que cero.
 */
export function resolveStockLevelRowLowStockThreshold(
  settings: SettingsLike,
  stockLevel?: StockLevelLowStockThresholdSource | null,
  product?: ProductLowStockThresholdSource | null,
): number {
  return resolveProductLowStockThreshold(settings, {
    reorder_point: stockLevel?.reorder_point ?? product?.reorder_point,
    min_stock_level: product?.min_stock_level,
  });
}

function toPositiveNumber(value: unknown): number | null {
  const parsed = toFiniteNumber(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function toFiniteNumber(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
