/**
 * QUI-1090 — pure rules behind the service configuration blocks (duration, per-hour
 * price, package days and group-size pricing). The page and the package section read
 * them so every number on screen comes from one definition.
 */

import {
  derivePlanDurationDays,
  isDayLongDuration,
  shouldDerivePlanDays,
} from '../../../../../shared/utils/service-rules.util';

export type ServiceDurationUnit = 'minute' | 'hour' | 'day';
export type ServicePricingType = 'per_hour' | 'per_session' | 'package' | 'subscription';

const UNIT_MINUTES: Record<ServiceDurationUnit, number> = { minute: 1, hour: 60, day: 1440 };

const toFiniteNumber = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

/** Rounds to 2 decimals (money). */
export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** Amount typed in its unit to minutes; null when there is no positive duration. */
export function serviceDurationMinutes(amount: unknown, unit: unknown): number | null {
  const value = toFiniteNumber(amount);
  if (value == null || value <= 0) return null;
  const factor = UNIT_MINUTES[unit as ServiceDurationUnit] ?? 1;
  return Math.round(value * factor);
}

/** Hours billed by a per-hour service (minutes / 60); null without duration. */
export function serviceHours(minutes: number | null): number | null {
  if (!minutes || minutes <= 0) return null;
  return minutes / 60;
}

/**
 * A service whose duration is in days (unit «day» or at least 1440 minutes) is booked by
 * date in free booking; same rule as the backend (`shared/utils/service-rules.util.ts`).
 */
export function isDayLongService(minutes: number | null, unit: unknown): boolean {
  return isDayLongDuration({
    service_duration_minutes: minutes,
    service_duration_unit: typeof unit === 'string' ? unit : null,
  });
}

/** Total charged by a per-hour service: price per hour × hours. */
export function perHourTotal(pricePerHour: unknown, hours: number | null): number | null {
  const price = toFiniteNumber(pricePerHour);
  if (price == null || !hours) return null;
  return round2(price * hours);
}

/** Price per hour that yields the typed total: total ÷ hours. */
export function perHourPriceFromTotal(total: unknown, hours: number | null): number | null {
  const value = toFiniteNumber(total);
  if (value == null || !hours) return null;
  return round2(value / hours);
}

/**
 * QUI-1090 (P1-3) — package days derived from the service duration, the backend rule
 * (`derivePlanDurationDays`): `ceil(minutes / 1440)` only when the duration is in days.
 * A 60- or 90-minute package is NOT a 1-day plan: null, its stored days stay in charge.
 */
export function packageDaysFromMinutes(minutes: number | null, unit?: unknown): number | null {
  return derivePlanDurationDays({
    service_pricing_type: 'package',
    service_duration_minutes: minutes,
    service_duration_unit: typeof unit === 'string' ? unit : null,
  });
}

/** Duration and pricing type of a service, as shown in the form. */
export interface ServiceDurationSnapshot {
  minutes: number | null;
  unit: string;
  pricingType: string | null;
}

/**
 * QUI-1090 (P1-3) — package days the form must write, or null to keep the stored ones.
 * While creating (`saved` = undefined) they follow the duration; while editing only
 * when the duration or the pricing type changed (null `saved` = still loading). Same
 * rule as the backend `normalizePlanDurationDays`: renaming a plan keeps its days.
 */
export function packageDaysToApply(
  current: ServiceDurationSnapshot,
  saved: ServiceDurationSnapshot | null | undefined,
): number | null {
  if (saved === null) return null;
  // QUI-1090 (r2-P1-A): same shared rule as the backend and Vex (NULL unit = 'minute').
  const asFields = (s: ServiceDurationSnapshot) => ({
    service_duration_minutes: s.minutes,
    service_duration_unit: s.unit,
    service_pricing_type: s.pricingType,
  });
  if (!shouldDerivePlanDays(asFields(current), saved ? asFields(saved) : undefined)) {
    return null;
  }
  return packageDaysFromMinutes(current.minutes, current.unit);
}

/** One-line explanation of what each pricing type does to the charged price. */
export function pricingTypeEffect(type: unknown): string {
  switch (type) {
    case 'per_hour':
      return 'Se cobra el precio por hora multiplicado por las horas que dura el servicio.';
    case 'per_session':
      return 'Se cobra el precio base una vez por sesión, sin importar la duración.';
    case 'package':
      return 'Se vende como paquete: el precio cambia según el tamaño del grupo y puede tener eventos e itinerario.';
    case 'subscription':
      return 'Se cobra el precio base en cada periodo de la suscripción.';
    default:
      return 'Elige cómo se cobra el servicio.';
  }
}

export interface GroupTier {
  min_pax: number | null;
  max_pax: number | null;
  price: number | null;
}

/** Price per person of a tier: tier price ÷ its maximum group size. */
export function tierPricePerPerson(tier: GroupTier): number | null {
  const price = toFiniteNumber(tier.price);
  const max = toFiniteNumber(tier.max_pax);
  if (price == null || max == null || max < 1) return null;
  return round2(price / max);
}

export type GroupPreviewRow =
  | { pax: number; status: 'ok'; total: number; perPerson: number; source: 'tier' | 'base' }
  | { pax: number; status: 'below_min' | 'above_max' | 'no_tier' };

/**
 * Totals a group of each size pays. Mirrors the backend plan pricing: the group must fit
 * the plan minimum/maximum and a tier; without any tier the service base price applies.
 */
export function groupPricePreview(args: {
  tiers: readonly GroupTier[];
  basePrice: unknown;
  minPax: unknown;
  maxPax: unknown;
  sizes?: readonly number[];
}): GroupPreviewRow[] {
  const minPax = toFiniteNumber(args.minPax);
  const planMax = toFiniteNumber(args.maxPax);
  const validTiers = args.tiers.filter(
    (t) => toFiniteNumber(t.min_pax) != null && toFiniteNumber(t.max_pax) != null && toFiniteNumber(t.price) != null,
  );
  const tiersMax = validTiers.reduce((acc, t) => Math.max(acc, Number(t.max_pax)), 0);
  const largest = planMax ?? (tiersMax > 0 ? tiersMax : null);
  const sizes = args.sizes ?? [1, 2, 4, ...(largest != null ? [largest] : [])];
  // Sizes above the plan maximum are not sold: the preview stops at the maximum.
  const unique = [...new Set(sizes.filter((n) => Number.isInteger(n) && n >= 1 && (planMax == null || n <= planMax)))].sort(
    (a, b) => a - b,
  );
  const base = toFiniteNumber(args.basePrice);

  return unique.map((pax): GroupPreviewRow => {
    if (minPax != null && pax < minPax) return { pax, status: 'below_min' };
    if (planMax != null && pax > planMax) return { pax, status: 'above_max' };
    if (validTiers.length === 0) {
      // QUI-1090 (r2-P3-1): same rule as the backend, a base of 0 sells nothing.
      if (base == null || base <= 0) return { pax, status: 'no_tier' };
      return { pax, status: 'ok', total: round2(base), perPerson: round2(base / pax), source: 'base' };
    }
    const tier = validTiers.find((t) => pax >= Number(t.min_pax) && pax <= Number(t.max_pax));
    if (!tier) return { pax, status: 'no_tier' };
    const total = round2(Number(tier.price));
    return { pax, status: 'ok', total, perPerson: round2(total / pax), source: 'tier' };
  });
}

/**
 * The form already says «Paquete» but the saved service does not: tiers, events and
 * itinerary would be rejected by the backend (SERVICE_PLAN_001) until it is saved.
 */
export function isPackageUnsaved(formType: unknown, savedType: unknown): boolean {
  return formType === 'package' && savedType !== 'package';
}
