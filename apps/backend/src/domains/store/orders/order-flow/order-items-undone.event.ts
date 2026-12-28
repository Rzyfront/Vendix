/** QUI-1458 — «Deshacer» quitó líneas recién agregadas. Interno, tras el commit. */
export const ORDER_ITEMS_UNDONE_EVENT = 'order.items_undone';

export interface OrderItemsUndoneEvent {
  store_id: number;
  order_id: number;
  /** Todas estaban entregadas: su cancelación ya recotizó la cuenta y conservó el cupón. */
  repriced?: true;
}
