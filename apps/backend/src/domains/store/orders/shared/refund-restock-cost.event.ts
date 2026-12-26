/** QUI-1419 — un reembolso devolvió mercancía a la bodega: su costo deja de ser venta. */
export const REFUND_RESTOCK_COST_EVENT = 'refund.accounting.restocked';

export interface RefundRestockCostEvent {
  refund_id: number;
  order_id: number;
  order_number: string;
  organization_id: number;
  store_id: number;
  /** Costo con el que salió lo que volvió. */
  total_cost: number;
  user_id?: number;
}
