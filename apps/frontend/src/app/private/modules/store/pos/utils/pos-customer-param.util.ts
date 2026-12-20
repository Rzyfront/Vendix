import type { Observable, Subscription } from 'rxjs';
import type { NavigationExtras, ParamMap } from '@angular/router';
import { CartState } from '../models/cart.model';

/**
 * QUI-1219 · Decide what `?customer=<id>` does to the POS cart.
 * - `apply`: empty cart: select the customer.
 * - `skip-same`: the cart already has that customer: nothing to change.
 * - `blocked`: a linked order is open, or the cart already has items (for
 *   another customer or for an anonymous counter sale recovered from
 *   localStorage): never move an ongoing sale to the profile's customer
 *   (r5 H1).
 */
export type CustomerParamAction = 'apply' | 'skip-same' | 'blocked';

export function resolveCustomerParamAction(
  state: Pick<CartState, 'items' | 'customer' | 'linkedOrderId'>,
  customerId: number,
): CustomerParamAction {
  if (state.linkedOrderId != null) return 'blocked';
  const currentId = state.customer?.id != null ? Number(state.customer.id) : null;
  if (currentId === customerId) return 'skip-same';
  if (state.items.length > 0) return 'blocked';
  return 'apply';
}

/**
 * QUI-1219 · the customer id carried by `?customer=`, or `null` when it is
 * missing/invalid or when the POS opens an order or a quotation to edit
 * (they bring their own customer).
 */
export function readCustomerParam(params: ParamMap): number | null {
  const customerId = Number(params.get('customer'));
  if (!Number.isInteger(customerId) || customerId <= 0) return null;
  if (params.has('editOrder') || params.has('editQuotation')) return null;
  return customerId;
}

/**
 * Drops only `?customer=`: `merge` keeps `mode=quotation` (and any other
 * param), so `checkQuotationMode` never sees the quotation mode reset.
 */
export const CLEAR_CUSTOMER_PARAM_EXTRAS: NavigationExtras = {
  queryParams: { customer: null },
  queryParamsHandling: 'merge',
  replaceUrl: true,
};

export const CUSTOMER_PARAM_NOT_FOUND_MESSAGE = 'No se encontró el cliente en esta tienda.';
export const CUSTOMER_PARAM_ERROR_MESSAGE = 'No se pudo cargar el cliente; reintenta.';

/** Same shape as `PosCustomerService.lookupCustomerById` (404 vs other errors). */
export type CustomerParamLookup<C> =
  | { status: 'found'; customer: C }
  | { status: 'not_found' }
  | { status: 'error' };

export const CUSTOMER_PARAM_BLOCKED_MESSAGE =
  'Hay una venta en curso; termínala o límpiala para atender a este cliente.';

export interface CustomerParamDeps<C> {
  /** The cart as it is NOW (read again when the customer arrives). */
  getCartState: () => Pick<CartState, 'items' | 'customer' | 'linkedOrderId'>;
  fetchCustomer: (customerId: number) => Observable<CustomerParamLookup<C>>;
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
  return deps.fetchCustomer(customerId).subscribe((lookup) => {
    if (!settle(resolveCustomerParamAction(deps.getCartState(), customerId))) return;
    if (lookup.status === 'found') deps.selectCustomer(lookup.customer);
    else if (lookup.status === 'not_found') deps.warn(CUSTOMER_PARAM_NOT_FOUND_MESSAGE);
    else deps.warn(CUSTOMER_PARAM_ERROR_MESSAGE);
    deps.clearParam();
  });
}
