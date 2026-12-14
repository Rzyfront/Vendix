import type { Observable, Subscription } from 'rxjs';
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

export const CUSTOMER_PARAM_BLOCKED_MESSAGE =
  'Hay una venta en curso; termínala o límpiala para atender a este cliente.';

export interface CustomerParamDeps<C> {
  /** The cart as it is NOW (read again when the customer arrives). */
  getCartState: () => Pick<CartState, 'items' | 'customer' | 'linkedOrderId'>;
  fetchCustomer: (customerId: number) => Observable<C | null>;
  selectCustomer: (customer: C) => void;
  warn: (message: string) => void;
  clearParam: () => void;
}

/**
 * QUI-1219 · runs `?customer=<id>`: decides with the current cart, loads the
 * customer and decides AGAIN when it arrives, because the saved cart is
 * recovered from localStorage in an effect that may run in between (r2 H3).
 * The param is always dropped so a reload never re-applies it.
 */
export function applyCustomerParam<C>(
  customerId: number,
  deps: CustomerParamDeps<C>,
): Subscription | null {
  const settle = (action: CustomerParamAction): boolean => {
    if (action === 'apply') return true;
    if (action === 'blocked') deps.warn(CUSTOMER_PARAM_BLOCKED_MESSAGE);
    deps.clearParam();
    return false;
  };
  if (!settle(resolveCustomerParamAction(deps.getCartState(), customerId))) return null;
  return deps.fetchCustomer(customerId).subscribe((customer) => {
    if (!settle(resolveCustomerParamAction(deps.getCartState(), customerId))) return;
    if (customer) deps.selectCustomer(customer);
    else deps.warn('No se encontró el cliente en esta tienda.');
    deps.clearParam();
  });
}
