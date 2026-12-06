import { DispatchNote } from '../interfaces/dispatch-note.interface';

/**
 * QUI-1023 (decision 34B) — the courier ("domiciliario") only applies to
 * shipment remisiones (envío/domicilio). Mirror of the backend rule in
 * `apps/backend/src/domains/store/dispatch-notes/utils/dispatch-shipping.util.ts`;
 * keep both in sync.
 *
 * - Only `subtype = customer_delivery`.
 * - Born from an order: `order.delivery_type` decides (`home_delivery` and
 *   `other` are shipments; `pickup`, `dine_in`, `direct_delivery` are not).
 * - Without an order: a shipment when it has a delivery address snapshot.
 */
const SHIPPING_ORDER_DELIVERY_TYPES: readonly string[] = ['home_delivery', 'other'];

/** Shared hint: with a route, the route driver wins on the ticket (#1572) and in reports. */
export const ROUTE_DRIVER_PREVAILS_HINT =
  'Va en ruta: el tiquete y los reportes muestran al conductor de la ruta.';

function hasAddress(address: unknown): boolean {
  if (address == null || typeof address !== 'object') return false;
  return Object.values(address as Record<string, unknown>).some(
    (value) => value != null && (typeof value !== 'string' || value.trim().length > 0),
  );
}

export function isShippingDispatchNote(
  note: Pick<DispatchNote, 'subtype' | 'customer_address' | 'order'>,
): boolean {
  const subtype = note.subtype ?? 'customer_delivery';
  if (subtype !== 'customer_delivery') return false;

  const deliveryType = note.order?.delivery_type;
  if (deliveryType) return SHIPPING_ORDER_DELIVERY_TYPES.includes(deliveryType);
  return hasAddress(note.customer_address);
}
