/**
 * QUI-1156 — whether adding a product in the POS asks for its schedule first.
 *
 * Only a service set as «Requiere reserva previa» (`requires_booking`) opens the
 * agenda. A station rental is scheduled too: it cannot be charged without its
 * booking (`findUnscheduledStationLine`). Any other service, including one that is
 * not bookable, goes straight to the cart and its order is created without a
 * reservation (the server refuses a booking for it: «no requiere reserva»).
 */
export interface PosScheduleFields {
  product_type?: string | null;
  requires_booking?: boolean | null;
  requires_station?: boolean | null;
}

export function posProductNeedsSchedule(product: PosScheduleFields | null | undefined): boolean {
  return product?.requires_booking === true || product?.requires_station === true;
}
