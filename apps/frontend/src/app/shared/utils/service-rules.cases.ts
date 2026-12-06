/**
 * QUI-1090 — parity cases for `service-rules.util.ts`. Copied BYTE FOR BYTE to the
 * frontend next to its mirror; the backend and frontend specs both run this table.
 */
import type { PlanDurationFields, ServiceRuleFields, ServiceRuleOverrideFields, ServiceRuleVariantFields } from './service-rules.util';

export interface ServiceRuleCase {
  name: string;
  service: ServiceRuleFields;
  dayLongMinutes: number | null;
  dateOnly: boolean;
  derivedPlanDays: number | null;
  groupPackage: boolean;
  planDays: number | null;
  multiDay: boolean;
}

const free = { booking_mode: 'free_booking', requires_station: false };
const provider = { booking_mode: 'provider_required', requires_station: false };
const station = { booking_mode: 'free_booking', requires_station: true };

export const SERVICE_RULE_CASES: ServiceRuleCase[] = [
  { name: 'free booking × 2 days', service: { ...free, service_duration_minutes: 2880, service_duration_unit: 'day' }, dayLongMinutes: 2880, dateOnly: true, derivedPlanDays: null, groupPackage: false, planDays: null, multiDay: false },
  { name: 'provider × 2 days', service: { ...provider, service_duration_minutes: 2880, service_duration_unit: 'day' }, dayLongMinutes: 2880, dateOnly: false, derivedPlanDays: null, groupPackage: false, planDays: null, multiDay: false },
  { name: 'station × 2 days', service: { ...station, service_duration_minutes: 2880, service_duration_unit: 'day' }, dayLongMinutes: 2880, dateOnly: false, derivedPlanDays: null, groupPackage: false, planDays: null, multiDay: false },
  { name: 'free booking × 1440 min in hours', service: { ...free, service_duration_minutes: 1440, service_duration_unit: 'hour' }, dayLongMinutes: 1440, dateOnly: true, derivedPlanDays: null, groupPackage: false, planDays: null, multiDay: false },
  { name: 'free booking × 90 min', service: { ...free, service_duration_minutes: 90, service_duration_unit: 'minute' }, dayLongMinutes: null, dateOnly: false, derivedPlanDays: null, groupPackage: false, planDays: null, multiDay: false },
  { name: 'free package 480 min ignores stored days', service: { ...free, service_pricing_type: 'package', service_duration_minutes: 480, plan_duration_days: 1 }, dayLongMinutes: null, dateOnly: false, derivedPlanDays: null, groupPackage: true, planDays: null, multiDay: false },
  { name: 'package 60 min ignores stored 3 days', service: { ...free, service_pricing_type: 'package', service_duration_minutes: 60, plan_duration_days: 3 }, dayLongMinutes: null, dateOnly: false, derivedPlanDays: null, groupPackage: true, planDays: null, multiDay: false },
  { name: 'package 2880 min × 3 days derives 2', service: { ...free, service_pricing_type: 'package', service_duration_minutes: 2880, plan_duration_days: 3 }, dayLongMinutes: 2880, dateOnly: true, derivedPlanDays: 2, groupPackage: true, planDays: 2, multiDay: true },
  { name: 'former package keeps plan days but is per session', service: { ...free, service_pricing_type: 'per_session', service_duration_minutes: 60, plan_duration_days: 3 }, dayLongMinutes: null, dateOnly: false, derivedPlanDays: null, groupPackage: false, planDays: null, multiDay: false },
  { name: 'legacy package without duration keeps its days', service: { ...free, service_pricing_type: 'package', service_duration_minutes: null, plan_duration_days: 3 }, dayLongMinutes: 4320, dateOnly: true, derivedPlanDays: null, groupPackage: true, planDays: 3, multiDay: true },
  { name: 'package 3 hours is not a day', service: { ...free, service_pricing_type: 'package', service_duration_minutes: 180, service_duration_unit: 'hour' }, dayLongMinutes: null, dateOnly: false, derivedPlanDays: null, groupPackage: true, planDays: null, multiDay: false },
  { name: 'empty service', service: {}, dayLongMinutes: null, dateOnly: false, derivedPlanDays: null, groupPackage: false, planDays: null, multiDay: false },
];

export interface PlanDaysChangeCase {
  name: string;
  edit: PlanDurationFields;
  current: PlanDurationFields | null;
  derive: boolean;
}

const plan3Days = { service_pricing_type: 'package', service_duration_minutes: 2880, service_duration_unit: 'day' };

export const PLAN_DAYS_CHANGE_CASES: PlanDaysChangeCase[] = [
  { name: 'create derives', edit: { service_duration_minutes: 2880 }, current: null, derive: true },
  { name: 'rename (nothing sent) keeps', edit: {}, current: plan3Days, derive: false },
  { name: 'same duration resent keeps', edit: { ...plan3Days, service_duration_minutes: '2880' }, current: plan3Days, derive: false },
  { name: 'NULL stored unit vs «minute» keeps', edit: { service_pricing_type: 'package', service_duration_minutes: 2880, service_duration_unit: 'minute' }, current: { service_pricing_type: 'package', service_duration_minutes: 2880, service_duration_unit: null }, derive: false },
  { name: 'new duration derives', edit: { service_duration_minutes: 1440 }, current: plan3Days, derive: true },
  { name: 'new unit derives', edit: { service_duration_unit: 'hour' }, current: plan3Days, derive: true },
  { name: 'new pricing type derives', edit: { service_pricing_type: 'per_session' }, current: plan3Days, derive: true },
];

export interface PackageDaysCase {
  name: string;
  service: ServiceRuleFields;
  days: number | null;
}

/**
 * QUI-1122 (Rafael 6-dic, replaces #1510 P3-2): a package is saved in the unit it was
 * typed in (24 h stays «24 hours»); its days come from the minutes in ANY unit.
 */
export const PACKAGE_DAYS_CASES: PackageDaysCase[] = [
  { name: '24 h package → 1 day', service: { service_pricing_type: 'package', service_duration_minutes: 1440, service_duration_unit: 'hour' }, days: 1 },
  { name: '48 h package → 2 days', service: { service_pricing_type: 'package', service_duration_minutes: 2880, service_duration_unit: 'hour' }, days: 2 },
  { name: '2880 min package → 2 days', service: { service_pricing_type: 'package', service_duration_minutes: 2880, service_duration_unit: 'minute' }, days: 2 },
  { name: 'NULL unit 4320 min package → 3 days', service: { service_pricing_type: 'package', service_duration_minutes: '4320', service_duration_unit: null }, days: 3 },
  { name: '2 day package → 2 days', service: { service_pricing_type: 'package', service_duration_minutes: 2880, service_duration_unit: 'day' }, days: 2 },
  { name: '36 h package → 2 days', service: { service_pricing_type: 'package', service_duration_minutes: 2160, service_duration_unit: 'hour' }, days: 2 },
  { name: '3 h package has no days', service: { service_pricing_type: 'package', service_duration_minutes: 180, service_duration_unit: 'hour' }, days: null },
  { name: 'per-session 1440 min is not a package', service: { service_pricing_type: 'per_session', service_duration_minutes: 1440, service_duration_unit: 'minute' }, days: null },
];

export interface PriceFactorCase {
  name: string;
  product: ServiceRuleFields;
  variant?: ServiceRuleOverrideFields | null;
  factor: number;
  applied: number;
}

export const PRICE_FACTOR_CASES: PriceFactorCase[] = [
  { name: 'per hour 3 h', product: { product_type: 'service', service_pricing_type: 'per_hour', service_duration_minutes: 180 }, factor: 3, applied: 150000 },
  { name: 'per hour 90 min', product: { product_type: 'service', service_pricing_type: 'per_hour', service_duration_minutes: 90 }, factor: 1.5, applied: 75000 },
  { name: 'per hour without duration', product: { product_type: 'service', service_pricing_type: 'per_hour', service_duration_minutes: null }, factor: 1, applied: 50000 },
  { name: 'per session', product: { product_type: 'service', service_pricing_type: 'per_session', service_duration_minutes: 180 }, factor: 1, applied: 50000 },
  { name: 'physical product', product: { product_type: 'physical', service_pricing_type: 'per_hour', service_duration_minutes: 180 }, factor: 1, applied: 50000 },
  { name: 'variant overrides duration', product: { product_type: 'service', service_pricing_type: 'per_hour', service_duration_minutes: 60 }, variant: { service_duration_minutes: 120 }, factor: 2, applied: 100000 },
];

/** Net price used by `PRICE_FACTOR_CASES.applied`. */
export const PRICE_FACTOR_BASE = 50000;

export interface PlanSaleCase {
  name: string;
  product: ServiceRuleFields;
  variant?: ServiceRuleVariantFields | null;
  /** Plan product, regardless of the variant. */
  planProduct: boolean;
  /** Plan sale with the variant (same decision as the server). */
  planSale: boolean;
  /** Multi-day plan using the variant's duration override. */
  multiDayWithVariant: boolean;
}

const bookedPackage = { service_pricing_type: 'package', requires_booking: true, requires_station: false };
const twoDays = { service_duration_minutes: 2880, service_duration_unit: 'day' };

export const PLAN_SALE_CASES: PlanSaleCase[] = [
  { name: 'package product without variant', product: { ...bookedPackage, ...twoDays }, planProduct: true, planSale: true, multiDayWithVariant: true },
  { name: 'package product + per_hour variant is not a plan', product: { ...bookedPackage, ...twoDays }, variant: { service_pricing_type: 'per_hour' }, planProduct: true, planSale: false, multiDayWithVariant: false },
  { name: 'package product + package variant is a plan', product: { ...bookedPackage, ...twoDays }, variant: { service_pricing_type: 'package' }, planProduct: true, planSale: true, multiDayWithVariant: true },
  { name: 'package product + variant without override is a plan', product: { ...bookedPackage, ...twoDays }, variant: { service_pricing_type: null }, planProduct: true, planSale: true, multiDayWithVariant: true },
  { name: 'non-package product + package variant is not a plan', product: { service_pricing_type: 'per_hour', requires_booking: true }, variant: { service_pricing_type: 'package' }, planProduct: false, planSale: false, multiDayWithVariant: false },
  { name: 'package without booking is not a plan', product: { service_pricing_type: 'package', requires_booking: false }, planProduct: false, planSale: false, multiDayWithVariant: false },
  { name: 'station_rate package is not a plan', product: { ...bookedPackage, requires_station: true, rental_pricing_mode: 'station_rate', ...twoDays }, planProduct: false, planSale: false, multiDayWithVariant: false },
  { name: 'variant duration in hours on a multi-day package is not multi-day', product: { ...bookedPackage, ...twoDays }, variant: { service_duration_minutes: 180, service_duration_unit: 'hour' }, planProduct: true, planSale: true, multiDayWithVariant: false },
  { name: 'variant duration in days on an hourly package is multi-day', product: { ...bookedPackage, service_duration_minutes: 180, service_duration_unit: 'hour' }, variant: { service_duration_minutes: 2880, service_duration_unit: 'day' }, planProduct: true, planSale: true, multiDayWithVariant: true },
];
