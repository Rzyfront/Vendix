import { industryAllowsKey } from '../../../../../shared/constants/module-industries';

/**
 * Booking actions of the agenda that belong to one industry only.
 *
 * «Check-in» (`PATCH /store/reservations/:id/check-in`) is a hospitality
 * action: a store without the `hospitality` industry never sees it, whatever
 * its other industries are. The backend applies the same rule with
 * `LodgingIndustryGuard` on that endpoint (`storeSupportsLodging`); keep both
 * on the `hospitality` industry if either one changes. Customer self check-in
 * from the online store («Ya llegué») is not an agenda action and is not
 * gated here. Every other booking action
 * (confirmar, cancelar, no asistió, reagendar, iniciar, completar) is part of
 * the booking lifecycle of any industry that reaches the agenda.
 */
export const CHECK_IN_INDUSTRY_KEY = 'hospitality_reservations';

/** `true` when the store industries allow the booking «Check-in». */
export function industryAllowsCheckIn(
  industries: readonly string[] | null | undefined,
): boolean {
  return industryAllowsKey(CHECK_IN_INDUSTRY_KEY, industries);
}
