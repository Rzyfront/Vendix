import { differsByAtLeastCents } from '@money-kernel/money-compare';
import type { CartState } from '../models/cart.model';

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

/**
 * `true` si el carrito de una orden guardada tiene cambios sin guardar y su
 * total ya no es el de la orden (sin envío ni propina, que el carrito no suma):
 * cobrarla así dejaría una diferencia que el cajero no ve.
 */
export function unsavedTotalDiffers(
  cart: Pick<CartState, 'hasUnsavedChanges' | 'summary'>,
  order: SavedSaleTotals | null | undefined,
): boolean {
  if (!cart.hasUnsavedChanges || order?.grand_total == null) return false;
  const saved =
    Number(order.grand_total) - Number(order.shipping_cost ?? 0) - Number(order.tip_amount ?? 0);
  return Number.isFinite(saved) && differsByAtLeastCents(saved, cart.summary.total, 2);
}
