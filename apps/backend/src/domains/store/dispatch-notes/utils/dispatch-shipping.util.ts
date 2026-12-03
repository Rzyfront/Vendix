/**
 * QUI-1023 (decision 34B) — a remisión is a "shipment" (envío/domicilio) when
 * the goods travel to the customer, so a courier ("domiciliario") makes sense.
 *
 * Rule, from the fields that already exist in the model:
 * - Only `subtype = customer_delivery` (returns, transfers and purchase
 *   receipts never carry a courier).
 * - Born from an order: the order's `delivery_type` decides. `home_delivery`
 *   and `other` (shipping method assigned) are shipments; `pickup` (the
 *   customer picks it up in store), `dine_in` and `direct_delivery` are not.
 * - Without an order (manual remisión or from a sales order): it is a
 *   shipment when it has a delivery address snapshot (`customer_address`).
 *   Pickup remisiones persist `customer_address` as NULL.
 *
 * Mirrored in the frontend (`dispatch-shipping.util.ts`); keep both in sync.
 */
export const SHIPPING_ORDER_DELIVERY_TYPES: readonly string[] = [
  'home_delivery',
  'other',
];

export interface DispatchShippingInput {
  subtype?: string | null;
  customer_address?: unknown;
  order?: { delivery_type?: string | null } | null;
}

function hasAddress(address: unknown): boolean {
  if (address == null || typeof address !== 'object') return false;
  return Object.values(address as Record<string, unknown>).some(
    (value) =>
      value != null && (typeof value !== 'string' || value.trim().length > 0),
  );
}

export function isShippingDispatchNote(note: DispatchShippingInput): boolean {
  const subtype = note.subtype ?? 'customer_delivery';
  if (subtype !== 'customer_delivery') return false;

  const delivery_type = note.order?.delivery_type;
  if (delivery_type) {
    return SHIPPING_ORDER_DELIVERY_TYPES.includes(delivery_type);
  }
  return hasAddress(note.customer_address);
}
