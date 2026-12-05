import type { CartItem } from '../models/cart.model';
import { isGroupPackage, withVariantService } from '../../../../../shared/utils/service-rules.util';

/**
 * QUI-1164 — people of a per-person package line in the POS cart.
 *
 * The cart shows the group size (adults + children) as the line quantity and the
 * + / − add or remove one adult, the main type of person. The line itself stays one
 * unit for the server (a plan line is one booking, `quotePlanLine`), priced with the
 * quote of the whole group. Children are changed from the service schedule.
 */

/** Shown when − would leave the group without adults (the server needs at least one). */
export const PLAN_PAX_MIN_MESSAGE =
  'El grupo necesita al menos un adulto. Los niños se ajustan desde la agenda del servicio.';

/** Shown when the line cannot change its people from the cart. */
export const PLAN_PAX_LOCKED_MESSAGE =
  'Las personas de este servicio no se cambian desde el carrito. Ajústalas desde la agenda del servicio.';

/** True when the line is a scheduled package charged per person. */
export function isPerPersonPlanLine(item: CartItem | null | undefined): boolean {
  const booking = item?.booking;
  return !!booking && booking.pax_adults != null && booking.plan_price_mode === 'per_person';
}

/** People of a plan line: adults plus every other type (children). */
export function planLinePax(item: CartItem | null | undefined): number {
  const booking = item?.booking;
  return Math.max(0, Number(booking?.pax_adults ?? 0)) + Math.max(0, Number(booking?.pax_children ?? 0));
}

/** Lowest group size − can reach: one adult plus the other types, which − never removes. */
export function planLinePaxMin(item: CartItem | null | undefined): number {
  return Math.max(0, Number(item?.booking?.pax_children ?? 0)) + 1;
}

/**
 * Whether + / − may change the people of the line. Only a per-person package whose
 * booking is not saved yet, in a cart that is not an order in progress: a saved plan
 * booking keeps its people (rescheduling never changes them) and an order in progress
 * saves its schedules through `PUT /items`.
 */
export function canStepPlanLinePax(
  item: CartItem | null | undefined,
  linkedOrderId: number | null | undefined,
): boolean {
  if (!isPerPersonPlanLine(item) || linkedOrderId != null) return false;
  return !(Number(item?.booking?.booking_id ?? 0) > 0);
}

/** «1 persona» / «N personas». */
export function paxLabel(pax: number): string {
  return `${pax} ${pax === 1 ? 'persona' : 'personas'}`;
}

/**
 * QUI-1164 r1 (P1-1) — the schedule the cart scheduler keeps for a line, with the
 * people the line has now. + / − change the people of the line (`item.booking`) and
 * never that copy, so re-scheduling must start from the line: the scheduler opens
 * with the current adults and children and saves them back. Any other field of the
 * copy (provider, customer, time) stays as it was.
 */
export function withLinePax<T extends object>(
  scheduled: T | null | undefined,
  item: CartItem | null | undefined,
): T | null | undefined {
  const booking = item?.booking;
  if (!scheduled || booking?.pax_adults == null) return scheduled;
  return {
    ...scheduled,
    pax_adults: booking.pax_adults,
    pax_children: booking.pax_children ?? 0,
  };
}

/**
 * QUI-1164 r1 (P2-2) — a package charged per person that went to the cart without a
 * schedule (not set as «Requiere reserva previa»). Its price is the price of one
 * person and the line quantity is the number of people, so + / − already add or
 * remove one person: the cart says so. A variant priced another way (per hour) is
 * not a package; a scheduled line is handled by `isPerPersonPlanLine`.
 */
export function isPerPersonPackageQuantityLine(item: CartItem | null | undefined): boolean {
  if (!item || item.booking || item.itemType === 'custom') return false;
  const product = item.product;
  if (product?.product_type !== 'service' || product.plan_price_mode !== 'per_person') return false;
  const variant =
    item.variant_id != null
      ? product.product_variants?.find((candidate) => Number(candidate.id) === Number(item.variant_id))
      : undefined;
  return isGroupPackage(withVariantService(product, variant ?? null));
}
