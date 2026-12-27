/** Montos guardados de la orden que arma la confirmación de la venta. */
export interface SavedSaleTotals {
  grand_total?: unknown;
  subtotal?: unknown;
  tax_amount?: unknown;
  discount_amount?: unknown;
  shipping_cost?: unknown;
  tip_amount?: unknown;
}

/**
 * Montos con los que la confirmación suma el total, tal como quedaron
 * guardados. `{}` si la respuesta no los trae: sin ellos se usa el carrito,
 * que no conoce la propina.
 */
export function savedSaleTotals(
  order: (SavedSaleTotals & { subtotal_amount?: unknown }) | null | undefined,
): SavedSaleTotals {
  if (order?.grand_total == null) return {};
  return {
    grand_total: order.grand_total,
    subtotal: order.subtotal ?? order.subtotal_amount,
    tax_amount: order.tax_amount,
    discount_amount: order.discount_amount,
    shipping_cost: order.shipping_cost,
    tip_amount: order.tip_amount,
  };
}
