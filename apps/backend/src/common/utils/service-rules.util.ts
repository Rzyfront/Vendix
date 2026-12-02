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
}

/** Per-variant override: a non-null value wins over the product's. */
export interface ServiceRuleOverrideFields {
  service_pricing_type?: string | null;
  service_duration_minutes?: number | string | null;
}

function finiteNumber(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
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
