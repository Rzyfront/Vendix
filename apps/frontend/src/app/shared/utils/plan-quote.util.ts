/**
 * Plan / group-package quote contract shared by the POS scheduler and the online store.
 * The server is the only source of the price: the client sends people + date (+ event)
 * and renders what comes back. `POST /store/service-plans/:productId/quote` (admin) and
 * `POST /ecommerce/catalog/plans/:id/quote` (public) share this body and response.
 */
import { isMultiDayPlan, isPlanProduct, type ServiceRuleFields, type ServiceRuleVariantFields } from './service-rules.util';

export type PlanQuotePriceMode = 'per_group' | 'per_person';

export interface PlanQuoteBody {
  date?: string;
  departure_id?: number;
  pax_adults: number;
  pax_children?: number;
  /** Chosen variant: its price is the plan's unit price (same as the shelf). */
  product_variant_id?: number;
}

export interface PlanQuote {
  /** Package total for the group before added taxes (the order line base). */
  price: number;
  /**
   * `price` with the product taxes: what every order charges for the plan. Both quotes
   * (public and `POST /store/service-plans/:id/quote`) return it. Show it as is; never
   * add the taxes again on top of it. The POS cart keeps `price` as the line base and
   * applies the taxes itself (`pos-cart.service.ts`), so it must not use this field.
   */
  final_price?: number;
  unit_price: number;
  price_mode: PlanQuotePriceMode;
  total_pax: number;
  /** r5 P3-1: false = whole-group package without group limits or events (no «paquete para N»). */
  group_sized?: boolean;
  return_date: string | null;
  label: string;
}

/** Product fields the plan decision reads (catalog, cart, service page or admin shapes). */
export interface BookedPlanProductFields extends ServiceRuleFields {
  /** Server flag: `isPlanProduct` evaluated on the product. */
  is_plan?: boolean | null;
}

/**
 * True when the product, sold with the chosen variant, is a plan: the same decision the
 * server takes (`isPlanSale`). Prefers the server flag `is_plan` (catalog, service page)
 * for the product part; falls back to the shared `isPlanProduct`. A variant that overrides
 * the pricing type to anything other than `package` (e.g. per hour) is not a plan.
 */
export function isBookedPlan(
  product: BookedPlanProductFields | null | undefined,
  variant?: ServiceRuleVariantFields | null,
): boolean {
  if (!product) return false;
  const planProduct = typeof product.is_plan === 'boolean' ? product.is_plan : isPlanProduct(product);
  if (!planProduct) return false;
  const variantType = variant?.service_pricing_type ?? null;
  return variantType == null || variantType === 'package';
}

/**
 * Multi-day plan (return date, nights, no time) for this product and variant. The server
 * decides the days with the PRODUCT duration (`isMultiDayPlan(product)`) and only needs
 * the sale to be a plan with the variant, so the client does the same.
 */
export function isMultiDayBookedPlan(
  product: BookedPlanProductFields | null | undefined,
  variant?: ServiceRuleVariantFields | null,
): boolean {
  return !!product && isBookedPlan(product, variant) && isMultiDayPlan(product);
}

/** Normalizes the plan min/max people (`null` max = no upper bound; min is at least 1). */
export function planPaxLimits(
  minPax: number | null | undefined,
  maxPax: number | null | undefined,
): { min: number; max: number | null } {
  const min = Number(minPax);
  const max = Number(maxPax);
  return {
    min: Number.isFinite(min) && min >= 1 ? Math.floor(min) : 1,
    max: Number.isFinite(max) && max >= 1 ? Math.floor(max) : null,
  };
}

/** Counts a numeric input as a non-negative integer (empty/invalid -> 0). */
export function toPaxCount(value: unknown): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Client-side hint only (the server validates again): returns the message to show under
 * the people inputs, or null when the group fits the plan.
 */
export function planPaxError(
  adults: number,
  children: number,
  minPax: number | null | undefined,
  maxPax: number | null | undefined,
): string | null {
  const { min, max } = planPaxLimits(minPax, maxPax);
  const total = toPaxCount(adults) + toPaxCount(children);
  if (toPaxCount(adults) < 1) return 'Debe haber al menos 1 adulto.';
  if (total < min) return `El plan requiere mínimo ${min} ${min === 1 ? 'persona' : 'personas'}.`;
  if (max !== null && total > max) return `El plan admite máximo ${max} ${max === 1 ? 'persona' : 'personas'}.`;
  return null;
}

/** «de 2 a 10 personas» / «mínimo 2 personas» / «hasta 10 personas» / «1 persona». */
export function planPaxRangeText(
  minPax: number | null | undefined,
  maxPax: number | null | undefined,
): string {
  const { min, max } = planPaxLimits(minPax, maxPax);
  if (max !== null && max === min) return `${min} ${min === 1 ? 'persona' : 'personas'}`;
  if (max !== null) return min > 1 ? `de ${min} a ${max} personas` : `hasta ${max} personas`;
  return min > 1 ? `mínimo ${min} personas` : '';
}

/**
 * Order-line name of a package, same text as the server (S6):
 * «Plan (4 personas × $850.000)» per person, «Plan (paquete para 4 personas)» whole group.
 */
export function planLineName(
  productName: string,
  resolution: { priceMode: PlanQuotePriceMode; totalPax: number; unitPrice: number; groupSized?: boolean },
  formatMoney: (value: number) => string,
): string {
  const { priceMode, totalPax, unitPrice } = resolution;
  const people = `${totalPax} ${totalPax === 1 ? 'persona' : 'personas'}`;
  if (priceMode === 'per_person') return `${productName} (${people} × ${formatMoney(unitPrice)})`;
  // r5 P3-1: a common package by the hour (no group limits, no events) keeps its own name.
  if (resolution.groupSized === false) return productName;
  return `${productName} (paquete para ${people})`;
}

/**
 * People and event of a stored booking selection (`pending_bookings`), as the checkout and
 * the hold send them. Only the fields that carry data, so a regular service is untouched.
 */
export function planBookingFields(source: Record<string, unknown> | null | undefined): {
  pax_adults?: number;
  pax_children?: number;
  departure_id?: number;
} {
  const out: { pax_adults?: number; pax_children?: number; departure_id?: number } = {};
  const adults = Number(source?.['pax_adults']);
  if (source?.['pax_adults'] != null && Number.isFinite(adults) && adults >= 0) out.pax_adults = adults;
  const children = Number(source?.['pax_children']);
  if (source?.['pax_children'] != null && Number.isFinite(children) && children >= 0) {
    out.pax_children = children;
  }
  const departure = Number(source?.['departure_id']);
  if (Number.isFinite(departure) && departure > 0) out.departure_id = departure;
  return out;
}

/**
 * PR #1510 r5 P1-2: a plan line of the checkout can be paid only with the people (and the
 * event, when the plan only sells events) chosen in `/book`. Without them the generic slot
 * picker would book it with the plan minimum at a price the customer never saw.
 */
export function planNeedsBookingStep(
  product: (BookedPlanProductFields & { plan_departure_mode?: string | null }) | null | undefined,
  variant: ServiceRuleVariantFields | null | undefined,
  booking: { pax_adults?: number | null; departure_id?: number | null } | null | undefined,
): boolean {
  if (!isBookedPlan(product, variant)) return false;
  if (booking?.pax_adults == null) return true;
  return product?.plan_departure_mode === 'fixed' && booking.departure_id == null;
}
