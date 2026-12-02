/**
 * Plan / group-package quote contract shared by the POS scheduler and the online store.
 * The server is the only source of the price: the client sends people + date (+ event)
 * and renders what comes back. `POST /store/service-plans/:productId/quote` (admin) and
 * `POST /ecommerce/catalog/plans/:id/quote` (public) share this body and response.
 */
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
  return_date: string | null;
  label: string;
}

/**
 * True when the product is sold as a plan: a group package that is booked. Prefers the
 * server flag `is_plan` (catalog, service page); falls back to the product fields.
 */
export function isBookedPlan(
  product:
    | {
        is_plan?: boolean | null;
        requires_booking?: boolean | null;
        service_pricing_type?: string | null;
        requires_station?: boolean | null;
        rental_pricing_mode?: string | null;
      }
    | null
    | undefined,
): boolean {
  if (!product) return false;
  if (typeof product.is_plan === 'boolean') return product.is_plan;
  // Same rule as the server (`isPlanProduct`): a station priced by its own rate is not a plan.
  if (product.requires_station === true && product.rental_pricing_mode === 'station_rate') return false;
  return product.service_pricing_type === 'package' && product.requires_booking === true;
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
  resolution: { priceMode: PlanQuotePriceMode; totalPax: number; unitPrice: number },
  formatMoney: (value: number) => string,
): string {
  const { priceMode, totalPax, unitPrice } = resolution;
  const people = `${totalPax} ${totalPax === 1 ? 'persona' : 'personas'}`;
  return priceMode === 'per_person'
    ? `${productName} (${people} × ${formatMoney(unitPrice)})`
    : `${productName} (paquete para ${people})`;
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
