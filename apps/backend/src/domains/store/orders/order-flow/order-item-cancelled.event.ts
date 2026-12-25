/** D9 (QUI-1192): an order line was cancelled from the order (before or after delivery), emitted after commit. */
export const ORDER_ITEM_CANCELLED_EVENT = 'order.item_cancelled';

export interface OrderItemCancelledEvent {
  store_id: number;
  order_id: number;
  order_item_id: number;
  /** QUI-1333 — cancelación parcial: unidades canceladas (ausente = línea entera). */
  units_cancelled?: number;
}
