import { roundMoney2 } from '../../../taxes/utils/final-price.util';

/**
 * QUI-1333 — cancelar solo N de las Q unidades de una línea.
 *
 * La línea se reduce EN SITIO (mismo `order_items.id`), igual que el
 * `decrease` del editor de productos y que el split de exclusiones (QUI-655):
 *  - `total_price`, `discount_amount` y cada `order_item_taxes.tax_amount`
 *    son importes de LÍNEA: se quedan con la parte de las unidades restantes;
 *  - `unit_price`, `final_unit_price` y `tax_amount_item` son POR UNIDAD (o se
 *    resuelven × unidades cuando no hay filas de desglose) y no cambian;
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
  total_price: Decimalish;
  discount_amount?: Decimalish;
  stock_units_consumed?: number | null;
  weight?: Decimalish;
  refunded_qty?: number | null;
  order_item_taxes?: ReadonlyArray<{ id: number; tax_amount: Decimalish }> | null;
  order_item_options?: ReadonlyArray<{ scope: string | null }> | null;
}

/**
 * Motivo por el que la línea no admite cancelación parcial (null = la admite).
 * La cancelación de la línea entera sigue disponible en todos los casos.
 */
export function partialCancelBlockReason(
  line: PartialCancelLine,
  ctx: { preparedFired: boolean; ticketId: number | null },
): string | null {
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
}

/**
 * Reparto de la línea al cancelar `cancelUnits`. Lo que se queda se redondea
 * a centavos; lo cancelado es la diferencia, así nada se pierde ni se inventa
 * respecto del importe original.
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
    oldStockUnits != null ? Math.max(0, Math.round(oldStockUnits * keep)) : null;
  const releaseStockUnits =
    oldStockUnits != null ? Math.max(0, oldStockUnits - (newStockUnits ?? 0)) : cancelUnits;
  return {
    keepUnits,
    newTotalPrice: roundMoney2(num(line.total_price) * keep),
    newDiscount:
      line.discount_amount != null ? roundMoney2(num(line.discount_amount) * keep) : null,
    newStockUnits,
    releaseStockUnits,
    newTaxRows: (line.order_item_taxes ?? []).map((row) => ({
      id: row.id,
      tax_amount: roundMoney2(num(row.tax_amount) * keep),
    })),
  };
}
