import { addReturnedCost, returnedTotal, type CostExit, type ExitRef } from '../../shared/cost-exit';

/**
 * QUI-1419 — costo de cada reembolso de una línea de platos. Cada uno asienta su parte: la de
 * los insumos que movió, vuelvan a la bodega o se desechen. Módulo puro.
 */

/** Lo que un reembolso movió de la línea, según su auditoría. */
export interface DishRefundPart {
  refund_item_id: number;
  destination: 'reuse' | 'waste';
  refunded_qty: number;
  /** Unidades de la línea que ya habían vuelto con esta parte incluida. */
  cumulative_refunded_qty: number;
  /** Lo que volvió de una reposición, y cuánto costaban en la venta esas mismas unidades. */
  replaced_exits?: CostExit[];
  replaced_sale_cost?: number;
  /** Lo que ya se envió a Contabilidad. Falta en los reembolsos anteriores a este dato. */
  booked_cost?: number;
}

interface ConsumedLeaf {
  quantity_change: number;
  total_cost: unknown;
}

const cents = (value: number): number => Math.round(value * 100) / 100;

/** Unidades de un insumo que mueve la parte que va de `before` a `after` platos. */
export function leafUnits(consumed: number, before: number, after: number, sold: number): number {
  return Math.max(
    0,
    Math.round((consumed * after) / sold) - Math.round((consumed * before) / sold),
  );
}

/**
 * Costo de cada parte, en el orden en que se movieron. Se redondea lo acumulado, no cada
 * parte: la última cierra y entre todas suman exacto lo que costó la línea.
 */
export function dishPartCosts(
  consumed: readonly ConsumedLeaf[],
  sold: number,
  parts: readonly DishRefundPart[],
): number[] {
  let moved = 0;
  let booked = 0;
  return parts.map((part) => {
    const after = part.cumulative_refunded_qty;
    const before = Math.max(0, after - part.refunded_qty);
    for (const leaf of consumed) {
      const units = Math.abs(leaf.quantity_change);
      if (units === 0) continue;
      moved +=
        (Math.abs(Number(leaf.total_cost ?? 0)) * leafUnits(units, before, after, sold)) / units;
    }
    moved += returnedTotal(part.replaced_exits ?? []) - (part.replaced_sale_cost ?? 0);
    const cost = part.booked_cost ?? Math.max(0, cents(moved - booked));
    booked += cost;
    return cost;
  });
}

/** De qué salidas es el costo de una parte que vuelve: lo repuesto, de su reposición. */
export function dishPartExits(
  cost: number,
  sale_exit: ExitRef | null,
  replaced_exits: readonly CostExit[] = [],
): CostExit[] {
  const exits: CostExit[] = [];
  addReturnedCost(exits, sale_exit, cents(cost - returnedTotal(replaced_exits)));
  return [...exits, ...replaced_exits];
}
