import { industryAllowsKey } from '../../../../../shared/constants/module-industries';

/**
 * Booking actions of the agenda that depend on the store industries.
 *
 * Registering the customer's arrival (`PATCH /store/reservations/:id/check-in`)
 * serves two industries, with its own name in each:
 * - `hospitality`: «Check-in» (hotel concept), only shown with hospitality.
 * - `service`: «Registrar llegada», which feeds the attention queue
 *   («Cola de atención»: «En sala», «Llamar a la silla»).
 * A store with neither industry never sees it, and the backend rejects it with
 * 403 `BOOKING_ARRIVAL_INDUSTRY_001` from `ReservationsService.checkIn` /
 * `markArriving` (agenda, Consultas and Vexi), built on
 * `storeSupportsBookingArrival` (`service` or `hospitality`); keep both sides on
 * the same industries if either changes. Customer self check-in from the
 * online store («Ya llegué») is not an agenda action and is not gated here.
 * Every other booking action (confirmar, cancelar, no asistió, reagendar,
 * iniciar, completar) is part of the booking lifecycle of any industry that
 * reaches the agenda.
 */
export const CHECK_IN_INDUSTRY_KEY = 'hospitality_reservations';
/**
 * Module key whose rule is the `service` industry (agenda of services). Backend
 * mirror: `storeSupportsServiceStations` (`['service']`); if this key's rule
 * changes, keep `storeSupportsBookingArrival` aligned.
 */
export const SERVICE_ARRIVAL_INDUSTRY_KEY = 'orders_reservations';

/** `true` when the store industries name the arrival «Check-in» (hospitality). */
export function industryAllowsCheckIn(
  industries: readonly string[] | null | undefined,
): boolean {
  return industryAllowsKey(CHECK_IN_INDUSTRY_KEY, industries);
}

/** `true` when the store may register a booking arrival (service or hospitality). */
export function industryAllowsArrival(
  industries: readonly string[] | null | undefined,
): boolean {
  return (
    industryAllowsCheckIn(industries) ||
    industryAllowsKey(SERVICE_ARRIVAL_INDUSTRY_KEY, industries)
  );
}

/** `true` when the store runs the attention queue («Llamar a la silla»): the `service` industry. */
export function industryAllowsQueueCall(
  industries: readonly string[] | null | undefined,
): boolean {
  return industryAllowsKey(SERVICE_ARRIVAL_INDUSTRY_KEY, industries);
}

/** Button label of the arrival action: hotel «Check-in» or service «Registrar llegada». */
export function arrivalActionLabel(
  industries: readonly string[] | null | undefined,
): string {
  return industryAllowsCheckIn(industries) ? 'Check-in' : 'Registrar llegada';
}
