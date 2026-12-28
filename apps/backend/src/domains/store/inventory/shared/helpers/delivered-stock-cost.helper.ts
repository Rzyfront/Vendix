/**
 * QUI-1458 — cost of the units a single-line delivery took out, kept in the
 * payload of its `item_delivered` event until the sale posts it. Internal: the
 * order timeline never returns it.
 */
export const DELIVERED_STOCK_COST_KEY = 'stock_cost';
/** La entrega lo guarda; cancelar unas unidades de la línea lo resta (en negativo). */
export const DELIVERED_STOCK_COST_EVENTS = ['item_delivered', 'item_cancelled'] as const;

/** Costo que sigue siendo de la venta, según el historial de sus líneas. */
export function deliveredStockCostOf(events: ReadonlyArray<{ payload: unknown }>): number {
  return events.reduce(
    (sum, event) =>
      sum + Number((event.payload as Record<string, unknown> | null)?.[DELIVERED_STOCK_COST_KEY] ?? 0),
    0,
  );
}
