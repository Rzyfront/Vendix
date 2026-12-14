import { CartState } from '../models/cart.model';

/**
 * QUI-1219 · Decide what `?customer=<id>` does to the POS cart.
 * - `apply`: empty cart (or items with no customer yet): select the customer.
 * - `skip-same`: the cart already has that customer: nothing to change.
 * - `blocked`: a linked order is open, or the cart has items for another
 *   customer: never swap the customer under an ongoing sale.
 */
export type CustomerParamAction = 'apply' | 'skip-same' | 'blocked';

export function resolveCustomerParamAction(
  state: Pick<CartState, 'items' | 'customer' | 'linkedOrderId'>,
  customerId: number,
): CustomerParamAction {
  if (state.linkedOrderId != null) return 'blocked';
  const currentId = state.customer?.id != null ? Number(state.customer.id) : null;
  if (currentId === customerId) return 'skip-same';
  if (state.items.length > 0 && currentId != null) return 'blocked';
  return 'apply';
}
