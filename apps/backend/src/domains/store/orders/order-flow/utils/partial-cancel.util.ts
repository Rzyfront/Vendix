import { repriceLineForQuantity } from '../../utils/line-quantity-reprice.util';

/**
 * QUI-1333 — cancelar solo N de las Q unidades de una línea.
 *
 * La línea se reduce EN SITIO (mismo `order_items.id`), igual que el
 * `decrease` del editor de productos y que el split de exclusiones (QUI-655):
 *  - `total_price`, `discount_amount`, cada `order_item_taxes.tax_amount` y
 *    `tax_amount_item` se recalculan con la MISMA fórmula del editor
 *    (`repriceLineForQuantity`): bajar 4→2 por «Cancelar» o por «Modificar
 *    orden» deja los mismos importes;
 *  - `unit_price` y `final_unit_price` son POR UNIDAD y no cambian;
 *  - las adiciones `per_unit` viven por unidad: bajan solas con la cantidad.
 *
 * Módulo puro (sin Prisma) para probar el reparto sin dobles.
 */

type Decimalish = { toString(): string } | number | string | null | undefined;

const num = (value: Decimalish): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
};

export interface PartialCancelLine {
  quantity: number;
  /** Precio por unidad (base pre-descuento). Sin él se cae al reparto proporcional. */
  unit_price?: Decimalish;
  price_unit_quantity?: number | null;
  total_price: Decimalish;
  discount_amount?: Decimalish;
  tax_rate?: Decimalish;
  tax_amount_item?: Decimalish;
  stock_units_consumed?: number | null;
  weight?: Decimalish;
  refunded_qty?: number | null;
  order_item_taxes?: ReadonlyArray<{
    id: number;
    tax_amount: Decimalish;
    tax_rate?: Decimalish;
  }> | null;
  order_item_options?: ReadonlyArray<{ scope: string | null }> | null;
}

/**
 * Mensaje del bloqueo por promoción/descuento (mismo texto en el frontend).
 */
export const PARTIAL_CANCEL_PROMO_BLOCK_MESSAGE =
  'Este ítem tiene una promoción o descuento; la cancelación parcial no está disponible';

/**
 * Descuentos de la orden que dependen de la cantidad (QUI-1333, decisión de
 * Rafael en r3): la parcial no vuelve a cotizar promociones ni cupones como
 * el editor, así que se bloquea si hay cualquiera de ellos.
 */
export interface PartialCancelOrderDiscounts {
  discount_amount?: Decimalish;
  coupon_id?: number | null;
  /** Filas de `order_promotions` (automáticas o manuales). */
  promotions_count?: number;
}

export function hasQuantityDependentDiscount(
  line: Pick<PartialCancelLine, 'discount_amount'>,
  order: PartialCancelOrderDiscounts | null | undefined,
): boolean {
  return (
    num(line.discount_amount) > 0 ||
    num(order?.discount_amount) > 0 ||
    order?.coupon_id != null ||
    (order?.promotions_count ?? 0) > 0
  );
}

/**
 * Motivo por el que la línea no admite cancelación parcial (null = la admite).
 * La cancelación de la línea entera sigue disponible en todos los casos.
 */
export function partialCancelBlockReason(
  line: PartialCancelLine,
  ctx: {
    preparedFired: boolean;
    ticketId: number | null;
    order?: PartialCancelOrderDiscounts | null;
  },
): string | null {
  if (hasQuantityDependentDiscount(line, ctx.order)) {
    return PARTIAL_CANCEL_PROMO_BLOCK_MESSAGE;
  }
  if (num(line.weight) > 0) {
    return 'Es un producto por peso: cancélalo completo y vuelve a agregarlo con el peso correcto';
  }
  if ((line.refunded_qty ?? 0) > 0) {
    return 'Ya tiene unidades reembolsadas: gestiona el resto desde Reembolso';
  }
  if (line.order_item_options?.some((o) => o.scope === 'per_line')) {
    return 'Tiene una adición cobrada por línea: cancélalo completo y vuelve a agregar las unidades que sí van';
  }
  if (ctx.preparedFired && ctx.ticketId == null) {
    return 'No se encontró la comanda de cocina de este plato: cancélalo completo';
  }
  return null;
}

export interface PartialCancelSplit {
  keepUnits: number;
  newTotalPrice: number;
  /** null = la línea no tenía descuento propio (no se escribe). */
  newDiscount: number | null;
  /** null = la línea no lleva `stock_units_consumed` (no se escribe). */
  newStockUnits: number | null;
  /** Unidades de stock cuya reserva se libera. */
  releaseStockUnits: number;
  newTaxRows: Array<{ id: number; tax_amount: number }>;
  /** `tax_amount_item` re-tasado como el editor; null = no se escribe. */
  newTaxAmountItem: number | null;
}

/**
 * Reparto de la línea al cancelar `cancelUnits`. El dinero sale de
 * `repriceLineForQuantity`, la misma función del editor de productos
 * (`decrease`): base = `unit_price × unidades restantes`, descuento propio
 * como monto absoluto con tope la nueva base, impuesto sobre la base neta y
 * `tax_amount_item` re-tasado.
 * `stock_units_consumed` no baja de 1 mientras quedan unidades vivas (igual
 * que el editor); se libera exactamente lo que deja de consumirse, y la
 * cancelación final de la línea se lleva el resto.
 */
export function splitLineForPartialCancel(
  line: PartialCancelLine,
  cancelUnits: number,
): PartialCancelSplit {
  const qty = Number(line.quantity);
  if (!Number.isInteger(cancelUnits) || cancelUnits < 1 || cancelUnits >= qty) {
    throw new Error(`Cancelación parcial inválida: ${cancelUnits} de ${qty}`);
  }
  const keepUnits = qty - cancelUnits;
  const keep = keepUnits / qty;

  const oldStockUnits =
    line.stock_units_consumed != null ? Number(line.stock_units_consumed) : null;
  const newStockUnits =
    oldStockUnits == null
      ? null
      : oldStockUnits <= 0
        ? oldStockUnits
        : Math.min(oldStockUnits, Math.max(1, Math.round(oldStockUnits * keep)));
  const releaseStockUnits =
    oldStockUnits != null ? Math.max(0, oldStockUnits - (newStockUnits ?? 0)) : cancelUnits;

  const repriced = repriceLineForQuantity(line, keepUnits, keep);
  return {
    keepUnits,
    newTotalPrice: repriced.newBase,
    newDiscount: repriced.newDiscount,
    newStockUnits,
    releaseStockUnits,
    newTaxRows: repriced.newTaxRows,
    newTaxAmountItem: repriced.newTaxItem,
  };
}
