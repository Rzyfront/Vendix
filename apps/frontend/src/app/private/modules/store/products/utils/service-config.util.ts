/**
 * QUI-1090 — pure rules behind the service configuration blocks (duration, per-hour
 * price, package days and group-size pricing). The page and the package section read
 * them so every number on screen comes from one definition.
 */

import { isDayLongDuration, packageDurationUnit } from '../../../../../shared/utils/service-rules.util';
import type { PlanPriceMode } from '../services/service-plans.service';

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
 * QUI-1122: stored minutes shown in their saved unit, with the same rule the unit picker
 * uses (`convertDurationAmount`): the unit is kept when the minutes can be written with up
 * to 2 decimals that are exactly the same minutes (90 min in hours -> 1.5, 720 min in
 * days -> 0.5). Otherwise (or without a duration) it falls back to minutes, so the stored
 * duration never changes just by showing it.
 */
export function durationInUnit(
  minutes: number | null | undefined,
  unit: unknown,
): { amount: number | null; unit: ServiceDurationUnit } {
  if (!minutes || minutes <= 0) return { amount: null, unit: 'minute' };
  const target: ServiceDurationUnit = unit === 'hour' || unit === 'day' ? unit : 'minute';
  const factor = UNIT_MINUTES[target];
  const amount = Math.round((minutes / factor) * 100) / 100;
  if (Math.abs(amount * factor - minutes) < 1e-6) return { amount, unit: target };
  return { amount: minutes, unit: 'minute' };
}

/**
 * Converts the visible duration number when the unit changes (S10): 3 h -> 180 min,
 * 2 days -> 48 h, 90 min -> 1.5 h, when the value is exact in the new unit (up to 2
 * decimals that round-trip to the same minutes). Otherwise the typed number is kept in the
 * unit the user picked (1 min -> «Horas» = 1 h): the picked unit always wins, so the form
 * never jumps back to minutes and saves 1 minute when the user meant 1 hour (hotfix 6-dic).
 * Empty or non-positive amounts are returned as typed.
 */
export function convertDurationAmount(
  amount: unknown,
  fromUnit: unknown,
  toUnit: unknown,
): { amount: number | null; unit: ServiceDurationUnit } {
  const target: ServiceDurationUnit = toUnit === 'hour' || toUnit === 'day' ? toUnit : 'minute';
  const minutes = serviceDurationMinutes(amount, fromUnit);
  if (minutes == null) return { amount: toFiniteNumber(amount), unit: target };
  const factor = UNIT_MINUTES[target];
  const converted = Math.round((minutes / factor) * 100) / 100;
  if (Math.abs(converted * factor - minutes) < 1e-6) return { amount: converted, unit: target };
  return { amount: toFiniteNumber(amount), unit: target };
}

/**
 * #1510 (P3-2): a package typed as an exact number of days (24/48 h, 1440/2880 min) is
 * shown and saved in days (48 h -> 2 days). Null when nothing changes: not a package, no
 * duration, already in days or not an exact number of days (36 h stays in hours).
 */
export function packageDurationInDays(
  amount: unknown,
  unit: unknown,
  pricingType: unknown,
): { amount: number; unit: 'day' } | null {
  const minutes = serviceDurationMinutes(amount, unit);
  if (minutes == null || unit === 'day') return null;
  const target = packageDurationUnit({
    service_pricing_type: typeof pricingType === 'string' ? pricingType : null,
    service_duration_minutes: minutes,
    service_duration_unit: typeof unit === 'string' ? unit : null,
  });
  return target === 'day' ? { amount: minutes / UNIT_MINUTES.day, unit: 'day' } : null;
}

/** One-line explanation of what each pricing type does to the charged price. */
export function pricingTypeEffect(type: unknown): string {
  switch (type) {
    case 'per_hour':
      return 'Se cobra el precio por hora multiplicado por las horas que dura el servicio.';
    case 'per_session':
      return 'Se cobra el precio base una vez por sesión, sin importar la duración.';
    case 'package':
      return 'Se vende como paquete: puedes cobrar por persona o un precio por el paquete completo, y tener eventos e itinerario.';
    case 'subscription':
      return 'Se cobra el precio base en cada periodo de la suscripción.';
    default:
      return 'Elige cómo se cobra el servicio.';
  }
}

export type GroupPreviewRow =
  | { pax: number; status: 'ok'; total: number; perPerson: number }
  | { pax: number; status: 'below_min' | 'above_max' | 'no_price' };

/**
 * Totals a group of each size pays. Mirrors the backend plan pricing (no tiers): the group
 * must fit the plan minimum/maximum; `per_person` charges base x people, `per_group` charges
 * the base once. A base of 0 or empty sells nothing.
 */
export function groupPricePreview(args: {
  basePrice: unknown;
  priceMode: PlanPriceMode | null | undefined;
  minPax: unknown;
  maxPax: unknown;
  sizes?: readonly number[];
}): GroupPreviewRow[] {
  const minPax = toFiniteNumber(args.minPax);
  const planMax = toFiniteNumber(args.maxPax);
  const sizes = args.sizes ?? [1, 2, 4, ...(planMax != null ? [planMax] : [])];
  // Sizes above the plan maximum are not sold: the preview stops at the maximum.
  const unique = [...new Set(sizes.filter((n) => Number.isInteger(n) && n >= 1 && (planMax == null || n <= planMax)))].sort(
    (a, b) => a - b,
  );
  const base = toFiniteNumber(args.basePrice);
  const perPerson = args.priceMode === 'per_person';

  return unique.map((pax): GroupPreviewRow => {
    if (minPax != null && pax < minPax) return { pax, status: 'below_min' };
    if (planMax != null && pax > planMax) return { pax, status: 'above_max' };
    if (base == null || base <= 0) return { pax, status: 'no_price' };
    const total = round2(perPerson ? base * pax : base);
    return { pax, status: 'ok', total, perPerson: round2(total / pax) };
  });
}

/**
 * The form already says «Paquete» but the saved service does not: tiers, events and
 * itinerary would be rejected by the backend (SERVICE_PLAN_001) until it is saved.
 */
export function isPackageUnsaved(formType: unknown, savedType: unknown): boolean {
  return formType === 'package' && savedType !== 'package';
}

/**
 * QUI-1163: how the product form starts «¿Cómo se cobra el plan?». A new product, or a
 * service that is not a package yet, starts per person; a saved package keeps its mode
 * (`per_group` is the column default when nothing was stored).
 */
export function initialPlanPriceMode(
  product?: { service_pricing_type?: string | null; plan_price_mode?: PlanPriceMode | null } | null,
): PlanPriceMode {
  if (product?.service_pricing_type === 'package') return product.plan_price_mode ?? 'per_group';
  return 'per_person';
}
