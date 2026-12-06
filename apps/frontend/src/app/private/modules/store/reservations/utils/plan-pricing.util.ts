/**
 * Pure helpers for "Plan / paquete" services (QUI-1060). The backend is the
 * authority for price and seats; these only drive what the reservation modal shows.
 * Mirror of the backend `service-plan-pricing.util.ts` (no group-size tiers).
 */

export type PlanPriceMode = 'per_group' | 'per_person';

export type PlanPriceFailure = 'no_price' | 'below_min' | 'above_max' | 'no_pax';

export type PlanPriceSuccess = {
  ok: true;
  /** Total charged for the booking. */
  price: number;
  /** Price of one unit: per person (`per_person`) or per package (`per_group`). */
  unitPrice: number;
  source: 'departure_override' | 'base';
  priceMode: PlanPriceMode;
  totalPax: number;
};

export type PlanPriceResult = PlanPriceSuccess | { ok: false; reason: PlanPriceFailure };

export interface PlanPriceInput {
  adults: number;
  children: number;
  departureOverride?: number | null;
  basePrice?: number | string | null;
  priceMode?: PlanPriceMode | null;
  minPax?: number | null;
  maxPax?: number | null;
}

const MS_PER_DAY = 86_400_000;

/**
 * Return date of a plan: start + days - 1 (1 day => same date).
 * Pure UTC calendar arithmetic over 'YYYY-MM-DD'; no timezone shift.
 */
export function computePlanReturnDate(startDate: string, days: number): string {
  const [y, m, d] = startDate.split('-').map(Number);
  if (!y || !m || !d || !Number.isFinite(days) || days < 1) return startDate;
  const start = Date.UTC(y, m - 1, d);
  const end = new Date(start + (Math.floor(days) - 1) * MS_PER_DAY);
  const yyyy = String(end.getUTCFullYear()).padStart(4, '0');
  const mm = String(end.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(end.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Package price: the unit price is the departure override when set, else the service
 * base price (no group-size tiers). `per_person` charges unit x total pax, `per_group`
 * charges the unit once.
 */
export function resolvePlanPackagePrice(input: PlanPriceInput): PlanPriceResult {
  const adults = Number(input.adults) || 0;
  const children = Number(input.children) || 0;
  const totalPax = adults + children;
  if (adults < 1 || totalPax < 1) return { ok: false, reason: 'no_pax' };
  if (input.minPax != null && totalPax < input.minPax) return { ok: false, reason: 'below_min' };
  if (input.maxPax != null && totalPax > input.maxPax) return { ok: false, reason: 'above_max' };

  const priceMode: PlanPriceMode = input.priceMode === 'per_person' ? 'per_person' : 'per_group';
  const hasOverride = input.departureOverride != null && Number.isFinite(Number(input.departureOverride));
  if (hasOverride) {
    // r5 P3-3: an event priced at 0 (or less) has no price.
    if (Number(input.departureOverride) <= 0) return { ok: false, reason: 'no_price' };
  } else if (input.basePrice == null || String(input.basePrice).trim() === '') {
    // No base price at all: nothing to book (`Number(null)` would read as $0).
    return { ok: false, reason: 'no_price' };
  }
  const unitPrice = hasOverride ? Number(input.departureOverride) : Number(input.basePrice);
  // QUI-1160: an explicit $0 base is a «Sin costo» plan, booked at $0.
  if (!Number.isFinite(unitPrice) || unitPrice < 0) return { ok: false, reason: 'no_price' };

  return {
    ok: true,
    price: priceMode === 'per_person' ? unitPrice * totalPax : unitPrice,
    unitPrice,
    source: hasOverride ? 'departure_override' : 'base',
    priceMode,
    totalPax,
  };
}

/** Default money text for the summary: «$850.000» (es-CO, no decimals). */
export function defaultPlanMoney(value: number): string {
  return `$${Math.round(value).toLocaleString('es-CO', { maximumFractionDigits: 0 })}`;
}

const peopleLabel = (n: number): string => `${n} ${n === 1 ? 'persona' : 'personas'}`;

/**
 * One-line price explanation: «4 personas × $850.000 = $3.400.000» (per person) or
 * «Paquete para 4 personas: $850.000» (whole package).
 */
export function planPriceSummary(
  result: PlanPriceSuccess,
  formatMoney: (value: number) => string = defaultPlanMoney,
): string {
  if (result.priceMode === 'per_person') {
    return `${peopleLabel(result.totalPax)} × ${formatMoney(result.unitPrice)} = ${formatMoney(result.price)}`;
  }
  return `Paquete para ${peopleLabel(result.totalPax)}: ${formatMoney(result.price)}`;
}

/** User-facing message for a failed price resolution. */
export function planPriceFailureMessage(
  reason: PlanPriceFailure,
  total: number,
  minPax?: number | null,
  maxPax?: number | null,
): string {
  switch (reason) {
    case 'no_pax':
      return 'Indica al menos un adulto.';
    case 'below_min':
      return `El plan requiere mínimo ${minPax} personas.`;
    case 'above_max':
      return `El plan admite máximo ${maxPax} personas.`;
    default:
      return 'Este plan no tiene precio configurado.';
  }
}
