/**
 * The POS stores the schedule of a service line as `[BOOKING:{...}]` inside
 * `order_items.notes` (frontend `pos-payment.service`). It is internal data: the
 * receipt prints only the text a person wrote, and editing the note keeps the
 * schedule (QUI-1152).
 */
const BOOKING_MARKER = /\[BOOKING:\{.*?\}\]/g;

/** Text a person wrote in the note, without the schedule marker; undefined when there is none. */
export function stripBookingMarker(notes: string | null | undefined): string | undefined {
  const text = (notes ?? '').replace(BOOKING_MARKER, '').trim();
  return text || undefined;
}

/** Schedule markers saved in the note, in order (empty without one). */
export function bookingMarkersOf(notes: string | null | undefined): string[] {
  return (notes ?? '').match(BOOKING_MARKER) ?? [];
}
