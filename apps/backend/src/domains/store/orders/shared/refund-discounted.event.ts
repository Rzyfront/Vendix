/** QUI-1397 — una devolución que dejó deuda quedó después como descuento: el pedido vale menos. */
export const REFUND_DISCOUNTED_EVENT = 'refund.discounted';

export interface RefundDiscountedEvent {
  refund_id: number;
  order_id: number;
  store_id: number;
  organization_id: number;
}
