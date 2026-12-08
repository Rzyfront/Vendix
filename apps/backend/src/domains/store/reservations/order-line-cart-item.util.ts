/** Stable link between a booking and the order line it was scheduled on (read by the POS). Dependency-free. */
export function orderLineCartItemId(orderItemId: number): string {
  return `cart-${orderItemId}`;
}

/** True for a `cart_item_id` built by `orderLineCartItemId` (the booking was scheduled on a sale line). */
export function isOrderLineCartItemId(cartItemId: string | null | undefined): boolean {
  return /^cart-\d+$/.test(cartItemId ?? '');
}
