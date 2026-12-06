/**
 * QUI-1167 — booking of a station used for its space only (no service).
 *
 * `bookings.product_id` is null only for a booking made on a station marked `service_optional`.
 * Such a booking is always a station booking: every lifecycle step that asks
 * "does this booking hold a station?" must answer yes, so its allocation is confirmed,
 * released and cancelled like any other station booking.
 */
export function isStationOnlyBooking(booking: { product_id?: number | null }): boolean {
  // Only an explicit null (what the database returns); an unselected field is not a decision.
  return booking.product_id === null;
}

/** Message for the steps a booking without a service does not support yet (reschedule, provider change). */
export const STATION_ONLY_BOOKING_UNSUPPORTED =
  'Esta reserva es solo de la estación (sin servicio): para cambiar la fecha, la hora o el responsable, cancélala y crea otra.';

/**
 * Rafael's rule (6-dic): a future booking always needs a scheduling service. Without one, the
 * staff only starts using the station right now (like opening a restaurant table), so a booking
 * without a service must start today, at most this many minutes from now.
 */
export const STATION_ONLY_START_TOLERANCE_MINUTES = 15;

/** Message for a booking without a service that does not start right now. */
export const STATION_ONLY_FUTURE_BOOKING =
  'Para agendar una reserva a futuro elige un servicio. Sin servicio solo puedes usar la estación desde ahora.';

/**
 * Whether a booking without a service starts now: today in the store and its start no later than
 * the tolerance from the store's current time (`HH:mm`). Times are compared as minutes of the day.
 */
export function stationOnlyStartsNow(
  booking: { date: string; start_time: string },
  storeToday: string,
  storeNowHHmm: string,
): boolean {
  if (booking.date.slice(0, 10) !== storeToday) return false;
  const minutes = (value: string) => {
    const [h = '0', m = '0'] = value.split(':');
    return Number(h) * 60 + Number(m);
  };
  return minutes(booking.start_time) <= minutes(storeNowHHmm) + STATION_ONLY_START_TOLERANCE_MINUTES;
}
