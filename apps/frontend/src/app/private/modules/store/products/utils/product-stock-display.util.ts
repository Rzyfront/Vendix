/**
 * QUI-1459 — Existencias de un producto en el listado: lo disponible en la
 * tienda (el mismo total del detalle) en la unidad en que se guarda.
 *
 * Los que no llevan existencias propias lo dicen con palabras: un 0 ahí se
 * leería como «agotado».
 */
import { formatSaleAmount } from '../../pos/utils/line-units.util';
import { uomLabel } from '../../scheduled-orders/interfaces/scheduled-order.interface';

export interface ProductStockSource {
  product_type?: string | null;
  is_combo?: boolean | null;
  is_batch_produced?: boolean | null;
  has_active_recipe?: boolean | null;
  track_inventory?: boolean | null;
  total_stock_available?: number | null;
  /** Mínimo efectivo que resuelve el backend (producto o, si no, la tienda). */
  low_stock_threshold?: number | null;
  pricing_type?: string | null;
  stock_uom?: { code?: string | null } | null;
  /** Unidad en texto de productos anteriores al catálogo de unidades. */
  stock_unit?: string | null;
}

export interface ProductStockDisplay {
  label: string;
  /** Color del tema (claro y oscuro): ámbar en el mínimo, rojo en cero o menos. */
  style: Record<string, string>;
}

const MUTED = { color: 'var(--color-text-secondary)' };
const LOW = { color: 'var(--color-warning-700)', 'font-weight': '600' };
const OUT = { color: 'var(--color-error-700)', 'font-weight': '600' };
const NORMAL = { color: 'var(--color-text-primary)' };

export function resolveProductStockDisplay(
  product: ProductStockSource,
): ProductStockDisplay {
  if (product.product_type === 'service') return { label: '—', style: MUTED };
  if (product.is_combo) return { label: 'Según productos', style: MUTED };

  // El plato que se prepara al pedirlo gasta insumos; el que se produce por
  // lotes sí tiene existencias propias.
  const madeToOrder =
    !!product.has_active_recipe &&
    !product.is_batch_produced &&
    (product.product_type === 'prepared' || !product.track_inventory);
  if (madeToOrder) return { label: 'Según receta', style: MUTED };
  if (!product.track_inventory) return { label: 'Sin control', style: MUTED };

  if (product.total_stock_available == null) return { label: '—', style: MUTED };
  const quantity = Number(product.total_stock_available);
  const unit = stockUnit(product);
  const amount = formatSaleAmount(quantity);
  return {
    label: unit ? `${amount} ${unit}` : amount,
    style: stockStyle(quantity, product.low_stock_threshold),
  };
}

/** Un producto de peso sin unidad guardada no se rotula: «und» sería falso. */
function stockUnit(product: ProductStockSource): string {
  return (
    uomLabel(product.stock_uom?.code) ||
    uomLabel(product.stock_unit) ||
    (product.pricing_type === 'weight' ? '' : 'und')
  );
}

function stockStyle(
  quantity: number,
  threshold?: number | null,
): Record<string, string> {
  if (quantity <= 0) return OUT;
  if (quantity <= Number(threshold ?? 0)) return LOW;
  return NORMAL;
}
