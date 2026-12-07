/**
 * QUI-1007 — Costo de un producto por la unidad en que se maneja.
 *
 * `cost_price` se persiste por unidad de INVENTARIO: la recepción de compras y
 * el costo promedio lo escriben así (`costing.service.ts`) y así lo leen la
 * valoración y el costo de ventas. Un insumo que se cuenta en gramos guarda el
 * costo de un gramo, por eso se rotula con la unidad de stock.
 *
 * Un producto publicado por N unidades de stock (`price_unit_quantity`: el cable
 * en mm que se vende por metro) muestra el costo por su unidad principal, igual
 * que el editor (`costPerPrincipal`), para que costo y precio hablen de la misma
 * unidad.
 *
 * Quién lo ve: el backend quita `cost_price` de la respuesta a quien no debe ver
 * dinero (rol cocina, ADR-10: `products.service.ts` → `stripCocinaMoney`). La UI
 * no repite esa regla de roles: muestra el costo solo si la respuesta lo trae.
 */
import { costPerPrincipal } from './sale-unit-form.util';

/** Unidad mínima de conteo: "$ 500 / unit" es ruido, va sin unidad. */
const COUNT_BASE_UOM_CODE = 'unit';

export interface UnitCostSource {
  cost_price?: number | string | null;
  price_unit_quantity?: number | null;
  stock_uom?: { code?: string | null } | null;
  sale_uoms?: ReadonlyArray<{
    code?: string | null;
    is_principal?: boolean;
  }> | null;
}

export interface UnitCost {
  /** Costo por `unit` (por pieza cuando `unit` es null). */
  amount: number;
  /** Código de la unidad (g, kg, ml…); null cuando se cuenta por pieza. */
  unit: string | null;
}

/** La respuesta trae el costo: el backend lo omite a quien no debe verlo. */
export function carriesCost(product: object | null | undefined): boolean {
  return (
    !!product && Object.prototype.hasOwnProperty.call(product, 'cost_price')
  );
}

/** Costo registrado por la unidad del producto; null si no hay costo. */
export function resolveUnitCost(
  product: UnitCostSource | null | undefined,
): UnitCost | null {
  if (!product) return null;
  const perStockUnit = Number(product.cost_price);
  if (!Number.isFinite(perStockUnit) || perStockUnit <= 0) return null;

  const scale = Number(product.price_unit_quantity ?? 1);
  if (Number.isFinite(scale) && scale > 1) {
    const principal = product.sale_uoms?.find((u) => u.is_principal)?.code;
    if (principal) {
      return {
        amount: costPerPrincipal(perStockUnit, scale),
        unit: unitLabel(principal),
      };
    }
  }
  return { amount: perStockUnit, unit: unitLabel(product.stock_uom?.code) };
}

/**
 * "$ 3,50 / g". Un costo fraccionario conserva sus centavos (el de un gramo
 * suele serlo); uno entero usa los decimales de la moneda de la tienda.
 */
export function formatUnitCost(
  cost: UnitCost,
  format: (amount: number, decimals?: number) => string,
): string {
  const decimals = Number.isInteger(cost.amount) ? undefined : 2;
  const money = format(cost.amount, decimals);
  return cost.unit ? `${money} / ${cost.unit}` : money;
}

/**
 * Costo de una presentación de compra que trae `capacity` unidades de stock
 * (1 kg = 1000 g). Null cuando no hay presentación mayor que la de stock.
 */
export function costPerPurchaseUnit(
  costPerStockUnit: number,
  capacity: number,
): number | null {
  if (!Number.isFinite(capacity) || capacity <= 1) return null;
  return Math.round(costPerStockUnit * capacity * 100) / 100;
}

function unitLabel(code: string | null | undefined): string | null {
  const trimmed = (code ?? '').trim();
  return trimmed && trimmed !== COUNT_BASE_UOM_CODE ? trimmed : null;
}
