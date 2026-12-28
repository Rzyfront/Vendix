import type { CostExit } from './cost-exit';

/** QUI-1419 — un reembolso devolvió mercancía a la bodega: su costo deja de ser venta. */
export const REFUND_RESTOCK_COST_EVENT = 'refund.accounting.restocked';
/** QUI-1419 — «Reversar entrega» con reingreso: mismo costo, sin reembolso de por medio. */
export const ORDER_ITEM_RESTOCK_COST_EVENT = 'order_item.accounting.restocked';

interface RestockCostEvent {
  order_id: number;
  order_number: string;
  organization_id: number;
  store_id: number;
  /** Costo con el que salió lo que volvió. */
  total_cost: number;
  /** De qué salidas es ese costo: solo vuelve el que su salida cargó. */
  cost_exits?: CostExit[];
  /** Cuándo volvió: el asiento va ese día aunque se contabilice después. */
  restocked_at: Date;
  user_id?: number;
}

export interface RefundRestockCostEvent extends RestockCostEvent {
  refund_id: number;
}

export interface OrderItemRestockCostEvent extends RestockCostEvent {
  order_item_id: number;
  /** QUI-1440 — `order_events.id` de una cancelación por unidades: un asiento por cancelación. */
  cancel_event_id?: number;
}
