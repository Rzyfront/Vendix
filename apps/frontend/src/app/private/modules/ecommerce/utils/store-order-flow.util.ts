import { Data } from '@angular/router';

/**
 * QUI-1309 — route data that turns on the online store order flow in the
 * shared product page: the large button adds to the order and goes back to
 * the list, the small one pays. Only the online store (STORE_ECOMMERCE)
 * detail routes set it; the product page, landing, service and booking apps
 * reuse the same page and keep «Comprar ahora» as the main button.
 */
export const ORDER_FLOW_ROUTE_DATA: Data = { orderFlow: true };

/** True when the route data turns on the online store order flow. */
export function isOrderFlowRoute(data: Data | null | undefined): boolean {
  return data?.['orderFlow'] === true;
}
