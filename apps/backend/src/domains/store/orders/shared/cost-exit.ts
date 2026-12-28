/**
 * QUI-1419 — por dónde salió lo que ahora vuelve. Dice qué asiento cargó su costo: el de
 * la reposición, el de la remisión o, si solo trae la línea, el de su venta o su cocina.
 */
export interface ExitRef {
  order_item_id?: number;
  /** La línea se fabricó para la venta: su costo entró con la orden de producción. */
  by_production?: boolean;
  dispatch_note_id?: number;
  decision_id?: number;
}

/** Parte de un costo devuelto que corresponde a una salida. */
export interface CostExit extends ExitRef {
  cost: number;
}

/** Suma `cost` a su salida. Una salida vacía es del pedido, sin saber la línea. `null`: salió sin asiento de costo, no hay nada que regresar. */
export function addReturnedCost(exits: CostExit[], exit: ExitRef | null, cost: number): void {
  if (!exit || !(cost > 0)) return;
  const same = exits.find(
    (row) =>
      row.order_item_id === exit.order_item_id &&
      row.dispatch_note_id === exit.dispatch_note_id &&
      row.decision_id === exit.decision_id,
  );
  if (same) same.cost += cost;
  else exits.push({ ...exit, cost });
}

/** Lo mismo con una parte por salida. */
export function addReturnedCosts(
  exits: CostExit[],
  refs: ReadonlyArray<ExitRef | null>,
  costs: readonly number[],
): void {
  refs.forEach((ref, index) => addReturnedCost(exits, ref, costs[index]));
}

/** Lo que las salidas suman, en pesos y centavos. */
export const returnedTotal = (exits: readonly CostExit[]): number =>
  Math.round(exits.reduce((sum, exit) => sum + exit.cost, 0) * 100) / 100;
