/**
 * A station "charges to book online" when it requires a deposit or a payment to book (A12/A17).
 * Such a booking goes through the hold plus payment page, never through the cart: the cart
 * would sell the slot without collecting that money. One rule, two shapes, so the checkout
 * guard and the availability the storefront reads cannot drift apart.
 */
export const STATION_CHARGES_ONLINE_WHERE = {
  OR: [{ deposit_policy: 'required' as const }, { booking_prepay_mode: { not: 'none' as const } }],
};

export function stationChargesOnline(station: {
  deposit_policy?: string | null;
  booking_prepay_mode?: string | null;
}): boolean {
  if (station.deposit_policy === 'required') return true;
  return station.booking_prepay_mode != null && station.booking_prepay_mode !== 'none';
}

/**
 * QUI-1413: the station's own booking service, when nothing is asked to book it. Online it is booked right away
 * and paid at the store: the checkout would ask for a payment method and could charge it in full.
 */
export function stationPaysAtStore(
  station: { is_bookable?: boolean | null; booking_product_id?: number | null; deposit_policy?: string | null; booking_prepay_mode?: string | null },
  productId: number,
): boolean {
  return station.is_bookable === true && station.booking_product_id === productId && !stationChargesOnline(station);
}
