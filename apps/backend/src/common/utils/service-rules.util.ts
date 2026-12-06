/**
 * QUI-1090 — service rules shared by the backend and the frontend.
 *
 * This file is copied BYTE FOR BYTE to:
 *   - apps/backend/src/common/utils/service-rules.util.ts (canonical)
 *   - apps/frontend/src/app/shared/utils/service-rules.util.ts
 * `service-rules.util.spec.ts` (backend) fails when the copies diverge, and both
 * runtimes run the same case table. Keep it free of imports.
 */

/** The service duration is stored in minutes. */
export const MINUTES_PER_DAY = 1440;

/** Service fields that decide how a booking is asked and how many days it lasts. */
export interface ServiceRuleFields {
  product_type?: string | null;
  service_pricing_type?: string | null;
  service_duration_minutes?: number | string | null;
  service_duration_unit?: string | null;
  plan_duration_days?: number | string | null;
  booking_mode?: string | null;
  requires_station?: boolean | null;
  /** A package is a plan only when it is booked (`requires_booking`). */
  requires_booking?: boolean | null;
  rental_pricing_mode?: string | null;
}

/** Per-variant override: a non-null value wins over the product's. */
export interface ServiceRuleOverrideFields {
  service_pricing_type?: string | null;
  service_duration_minutes?: number | string | null;
}

/** Every variant column that overrides the product's service fields (null = inherit). */
export interface ServiceRuleVariantFields extends ServiceRuleOverrideFields {
  service_duration_unit?: string | null;
}

function finiteNumber(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/**
 * QUI-1122 — the admin types the duration as a WHOLE number and picks its unit;
 * it is saved as `amount × factor` minutes plus that unit, and reopens exactly so.
 */
export const DURATION_UNIT_MINUTES: Readonly<Record<'minute' | 'hour' | 'day', number>> = {
  minute: 1,
  hour: 60,
  day: MINUTES_PER_DAY,
};

export type DurationUnitKey = keyof typeof DURATION_UNIT_MINUTES;

/** QUI-1122 — the one message for a duration that is not a whole number ≥ 1. */
export const DURATION_INTEGER_MESSAGE = 'La duración debe ser un número entero mayor que 0';

/** True for `minute`, `hour` or `day`. */
export function isDurationUnit(value: unknown): value is DurationUnitKey {
  return value === 'minute' || value === 'hour' || value === 'day';
}

/**
 * QUI-1122 — a typed duration amount: a whole number ≥ 1, never rounded.
 * Accepts a number or a digits-only string (" 12 "). Decimals in any notation
 * ("1,5", "1.5", 1.5), 0, negatives, empty and text → null.
 */
export function parseDurationAmount(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isInteger(raw) && raw >= 1 ? raw : null;
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

/** True when the duration is in days: unit «day» or at least 1440 minutes. */
export function isDayLongDuration(service: ServiceRuleFields | null | undefined): boolean {
  if (!service) return false;
  const minutes = finiteNumber(service.service_duration_minutes);
  if (minutes >= MINUTES_PER_DAY) return true;
  return service.service_duration_unit === 'day' && minutes > 0;
}

/**
 * Package days derived from the service duration: `ceil(minutes / 1440)`, only
 * when the duration is in days. A 60- or 90-minute package is NOT a 1-day plan:
 * returns null and the stored `plan_duration_days` stays in charge.
 */
export function derivePlanDurationDays(service: ServiceRuleFields | null | undefined): number | null {
  if (service?.service_pricing_type !== 'package') return null;
  if (!isDayLongDuration(service)) return null;
  return Math.ceil(finiteNumber(service.service_duration_minutes) / MINUTES_PER_DAY);
}

/** Duration and pricing type of a service, as stored or as sent in an edit. */
export interface PlanDurationFields {
  service_pricing_type?: string | null;
  service_duration_minutes?: number | string | null;
  service_duration_unit?: string | null;
}

function normalizedUnit(value: unknown): string {
  return value == null || value === '' ? 'minute' : String(value);
}

function normalizedMinutes(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Whether an edit must re-derive the package days (`derivePlanDurationDays`).
 * Creating (`current` absent): yes. Editing: only when `edit` CHANGES the duration
 * minutes, the duration unit (a stored NULL unit counts as «minute», the unit the
 * forms load it as) or the pricing type. A field left undefined is untouched.
 * Renaming or repricing a plan keeps its stored days (e.g. 2880 min with 3 days).
 */
export function shouldDerivePlanDays(
  edit: PlanDurationFields,
  current: PlanDurationFields | null | undefined,
): boolean {
  if (!current) return true;
  if (
    edit.service_duration_minutes !== undefined &&
    normalizedMinutes(edit.service_duration_minutes) !== normalizedMinutes(current.service_duration_minutes)
  ) {
    return true;
  }
  if (
    edit.service_duration_unit !== undefined &&
    normalizedUnit(edit.service_duration_unit) !== normalizedUnit(current.service_duration_unit)
  ) {
    return true;
  }
  return (
    edit.service_pricing_type !== undefined &&
    (edit.service_pricing_type ?? null) !== (current.service_pricing_type ?? null)
  );
}

/** True when the service is a group package (any duration unit). */
export function isGroupPackage(service: ServiceRuleFields | null | undefined): boolean {
  return service?.service_pricing_type === 'package';
}

/**
 * Days of a package: derived from the duration when it is in days; the stored
 * `plan_duration_days` only counts in the legacy case with NO duration at all.
 * A package shorter than one day (hours, minutes) has no days: null.
 */
export function planDaysOf(service: ServiceRuleFields | null | undefined): number | null {
  if (!service) return null;
  const derived = derivePlanDurationDays(service);
  if (derived != null) return derived;
  if (finiteNumber(service.service_duration_minutes) > 0) return null;
  const days = finiteNumber(service.plan_duration_days);
  return Number.isInteger(days) && days >= 1 ? days : null;
}

/** True for a group package that lasts one day or more (return date, nights, no time). */
export function isMultiDayPlan(service: ServiceRuleFields | null | undefined): boolean {
  return isGroupPackage(service) && (planDaysOf(service) ?? 0) >= 1;
}

/** Booked with a station that charges its own rate windows (`station_rate`). */
export function isStationRatePackage(service: ServiceRuleFields | null | undefined): boolean {
  return service?.requires_station === true && service?.rental_pricing_mode === 'station_rate';
}

/**
 * Plan product = a group package that is booked (`requires_booking`), in any duration
 * unit. A station rented at its own rate (`station_rate`) is charged by the station
 * windows in every channel, never as a plan.
 */
export function isPlanProduct(service: ServiceRuleFields | null | undefined): boolean {
  if (!isGroupPackage(service) || service?.requires_booking !== true) return false;
  return !isStationRatePackage(service);
}

/**
 * Plan sale = a plan product sold with this variant. A variant that overrides the
 * pricing type to anything other than `package` (for example hourly) is not a plan.
 */
export function isPlanSale(
  service: ServiceRuleFields | null | undefined,
  variant?: ServiceRuleVariantFields | null,
): boolean {
  if (!isPlanProduct(service)) return false;
  const variantType = variant?.service_pricing_type ?? null;
  return variantType == null || variantType === 'package';
}

/**
 * The product's service fields with the variant overrides applied (a null variant
 * value inherits the product's). Pricing type, duration and unit only.
 */
export function withVariantService<T extends ServiceRuleFields>(
  service: T,
  variant?: ServiceRuleVariantFields | null,
): T {
  if (!variant) return service;
  return {
    ...service,
    service_pricing_type: variant.service_pricing_type ?? service.service_pricing_type,
    service_duration_minutes: variant.service_duration_minutes ?? service.service_duration_minutes,
    service_duration_unit: variant.service_duration_unit ?? service.service_duration_unit,
  };
}

/** Multi-day plan sale: `isPlanSale` and the days computed with the variant's duration. */
export function isMultiDayPlanSale(
  service: ServiceRuleFields | null | undefined,
  variant?: ServiceRuleVariantFields | null,
): boolean {
  if (!service || !isPlanSale(service, variant)) return false;
  return isMultiDayPlan(withVariantService(service, variant));
}

/**
 * Minutes of a service that lasts one day or more, or null when it lasts less.
 * Uses the duration when it is in days; the stored package days only count in the
 * legacy case without a duration (a 3-hour package is not a full day).
 */
export function dayLongServiceMinutes(service: ServiceRuleFields | null | undefined): number | null {
  if (!service) return null;
  if (isDayLongDuration(service)) {
    return Math.max(finiteNumber(service.service_duration_minutes), MINUTES_PER_DAY);
  }
  if (finiteNumber(service.service_duration_minutes) > 0) return null;
  const days = finiteNumber(service.plan_duration_days);
  if (service.service_pricing_type === 'package' && Number.isInteger(days) && days >= 1) {
    return days * MINUTES_PER_DAY;
  }
  return null;
}

/** True when the service lasts one day or more (duration in days or package with days). */
export function isDayLongService(service: ServiceRuleFields | null | undefined): boolean {
  return dayLongServiceMinutes(service) != null;
}

/**
 * «Booked by date (no time)»: a service of one day or more, in free booking and
 * without a station. Every other mode (provider, station) keeps the time step,
 * the slots and the availability check.
 */
export function isDateOnlyBooking(service: ServiceRuleFields | null | undefined): boolean {
  return (
    isDayLongService(service) &&
    service?.booking_mode === 'free_booking' &&
    !service?.requires_station
  );
}

/**
 * Factor the net price of a service is multiplied by.
 *  - `per_hour`: hours of the duration (`minutes / 60`); without duration, 1.
 *  - any other pricing type and any non-service: 1.
 */
export function resolveServicePriceFactor(
  product: ServiceRuleFields | null | undefined,
  variant?: ServiceRuleOverrideFields | null,
): number {
  if (product?.product_type !== 'service') return 1;
  const pricingType = variant?.service_pricing_type ?? product.service_pricing_type ?? null;
  if (pricingType !== 'per_hour') return 1;
  const minutes = finiteNumber(variant?.service_duration_minutes ?? product.service_duration_minutes);
  if (minutes <= 0) return 1;
  return minutes / 60;
}

/** Applies the service factor to a resolved price, rounded to 2 decimals. */
export function applyServicePriceFactor(
  value: number,
  product: ServiceRuleFields | null | undefined,
  variant?: ServiceRuleOverrideFields | null,
): number {
  const factor = resolveServicePriceFactor(product, variant);
  if (factor === 1) return value;
  return Math.round((value * factor + Number.EPSILON) * 100) / 100;
}
