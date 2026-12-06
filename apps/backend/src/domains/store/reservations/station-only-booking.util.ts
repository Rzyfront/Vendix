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
 * Rafael (6-dic, option B): the agenda only schedules, and every new booking needs a service
 * (now or future). A station without a service is opened from Stations or the POS (walk-in).
 */
export const BOOKING_SERVICE_REQUIRED =
  'Para agendar una reserva elige un servicio. Para usar una estación sin servicio, ábrela desde Estaciones o el POS.';
