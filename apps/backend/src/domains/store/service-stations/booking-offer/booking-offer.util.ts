import { Prisma } from '@prisma/client';
import { STATION_TYPE_RULE_KEYS } from '../dto/station.dto';

/** Length offered by default when the station has no time block of its own. */
export const DEFAULT_BOOKING_MINUTES = 60;

/**
 * QUI-1413: columns that equal stations share. Stations of a group sell the same service, so what the
 * customer pays and accepts must be the same in all of them. Name, status, schedule, staff and reception
 * form stay with each station.
 */
export const GROUP_SHARED_FIELDS = [
  ...STATION_TYPE_RULE_KEYS,
  'station_type',
  'inherits_type_rules',
  'rental_block_minutes',
  'rental_block_price',
  'rental_block_unit',
  'rental_tax_category_id',
  'rental_tax_is_inclusive',
  'reservation_fee_tax_category_id',
  'open_end_block_minutes',
] as const;

export type GroupSharedField = (typeof GROUP_SHARED_FIELDS)[number];

type MoneyLike = Prisma.Decimal | number | string | null | undefined;

export interface OfferStation {
  pricing_mode?: string | null;
  rental_block_minutes?: number | null;
  rental_block_price?: MoneyLike;
}

/** A station charges its space when it has a block with a price above zero (same test as an open session). */
export function stationChargesSpace(station: OfferStation): boolean {
  return (station.rental_block_minutes ?? 0) > 0 && Number(station.rental_block_price ?? 0) > 0;
}

/**
 * Length of the service. A charged station is priced by whole blocks, so the length is rounded up to the
 * next block; without a chosen length, the first whole number of blocks that reaches one hour.
 */
export function offerDurationMinutes(station: OfferStation, wanted?: number | null): number {
  const base = wanted && wanted > 0 ? wanted : null;
  if (!stationChargesSpace(station)) return base ?? DEFAULT_BOOKING_MINUTES;
  const block = station.rental_block_minutes as number;
  if (!base && station.pricing_mode === 'fixed') return block;
  return Math.max(1, Math.ceil((base ?? DEFAULT_BOOKING_MINUTES) / block)) * block;
}

/** Published price of the service: what its usual length costs. The booking itself is always quoted by the station. */
export function offerPrice(station: OfferStation, durationMinutes: number): number {
  if (!stationChargesSpace(station)) return 0;
  const blocks = station.pricing_mode === 'fixed' ? 1 : Math.ceil(durationMinutes / (station.rental_block_minutes as number));
  return new Prisma.Decimal(String(station.rental_block_price)).mul(blocks).toDecimalPlaces(2).toNumber();
}

/** Suffix that makes the slug of a station's service unique and findable after a failed or repeated save. */
export function offerSlugSuffix(stationId: number): string {
  return `-reserva-${stationId}`;
}

// ---------------------------------------------------------------- frozen terms of a booking

/** Station rules a booking keeps as they were when it was made. */
export const STATION_TERM_FIELDS = [
  'deposit_policy',
  'deposit_amount',
  'deposit_amount_mode',
  'deposit_percent',
  'deposit_exhausted_policy',
  'leftover_policy',
  'accumulates_consumption',
  'booking_prepay_mode',
  'booking_prepay_percent',
  'booking_prepay_amount',
  'cancel_refund_hours',
  'cancel_retention_mode',
  'cancel_retention_value',
  'pricing_mode',
  'rental_block_minutes',
  'rental_block_price',
  'rental_billing_mode',
  'rental_charge_timing',
  'booking_duration_mode',
  'rental_tax_category_id',
  'rental_tax_is_inclusive',
  'reservation_fee_tax_category_id',
] as const;

const DECIMAL_TERMS: readonly string[] = [
  'deposit_amount',
  'deposit_percent',
  'booking_prepay_percent',
  'booking_prepay_amount',
  'cancel_retention_value',
  'rental_block_price',
];

/** Prisma `select` of the columns `buildStationTerms` freezes. */
export const STATION_TERMS_SELECT = Object.fromEntries(
  STATION_TERM_FIELDS.map((field) => [field, true]),
) as Record<(typeof STATION_TERM_FIELDS)[number], true>;

export interface StationTermsWindow {
  weekday: number;
  start_time: string;
  end_time: string;
  block_price: number;
}

/** What the station's service was when it was booked: how it charged and how long it lasted. */
export interface StationTermsProduct {
  /** Null for a booking of the station alone. */
  id: number | null;
  /** Not the station's own service: its price and tax stay in the catalog, only the station rules are frozen. */
  manual?: boolean;
  rental_pricing_mode?: string | null;
  service_duration_minutes?: number | null;
}

/** JSON stored on the allocation: decimals travel as text so no cent is lost. */
export function buildStationTerms(
  station: Record<string, unknown>,
  product: StationTermsProduct,
  windows: Array<{ weekday: number; start_time: string; end_time: string; block_price: unknown }>,
): Prisma.InputJsonObject {
  const rules: Record<string, Prisma.InputJsonValue | null> = {};
  for (const field of STATION_TERM_FIELDS) {
    const value = station[field];
    rules[field] = value == null ? null : DECIMAL_TERMS.includes(field) ? String(value) : (value as Prisma.InputJsonValue);
  }
  return {
    product_id: product.id,
    ...(product.manual ? { manual_service: true } : {}),
    rental_pricing_mode: product.rental_pricing_mode ?? null,
    duration_minutes: product.service_duration_minutes ?? null,
    rules,
    rate_windows: windows.map((w) => ({
      weekday: w.weekday,
      start_time: w.start_time,
      end_time: w.end_time,
      block_price: Number(w.block_price),
    })),
  };
}

interface StationTerms {
  product_id?: number | null;
  manual_service?: boolean;
  rental_pricing_mode?: string | null;
  duration_minutes?: number | null;
  rules?: Record<string, unknown>;
  rate_windows?: StationTermsWindow[];
}

function termsObject(terms: unknown): StationTerms | null {
  return terms && typeof terms === 'object' && !Array.isArray(terms) ? (terms as StationTerms) : null;
}

/** Null product = a booking of the station alone, whose terms were frozen without a service. */
export function termsBelongTo(terms: unknown, productId: number | null | undefined): boolean {
  return termsObject(terms)?.product_id === (productId ?? null);
}

/** Terms of a booking of a service linked by hand: it is still charged and taxed by the catalog. */
export function termsOfManualService(terms: unknown): boolean {
  return termsObject(terms)?.manual_service === true;
}

/**
 * The station as the booking accepted it: the frozen rules win over the live ones, only for the columns the
 * caller selected. Without terms (a station that never offered its own service) it is unchanged.
 */
export function withStationTerms<T extends object>(station: T, terms: unknown): T {
  const rules = termsObject(terms)?.rules;
  if (!rules) return station;
  const merged = { ...station } as Record<string, unknown>;
  for (const field of STATION_TERM_FIELDS) {
    if (!(field in merged) || !(field in rules)) continue;
    const value = rules[field];
    merged[field] = value != null && DECIMAL_TERMS.includes(field) ? new Prisma.Decimal(String(value)) : value;
  }
  return merged as T;
}

/** How the service charged when it was booked (`fixed_price` = free, `station_rate` = the station's rate). */
export function termsPricingMode(terms: unknown): string | null {
  return termsObject(terms)?.rental_pricing_mode ?? null;
}

/** Length of the service when it was booked; null without frozen terms. */
export function termsDurationMinutes(terms: unknown): number | null {
  return termsObject(terms)?.duration_minutes ?? null;
}

/** Price windows of the day the booking was made; null when the booking has no frozen terms. */
export function termsRateWindows(terms: unknown): StationTermsWindow[] | null {
  const windows = termsObject(terms)?.rate_windows;
  return Array.isArray(windows) ? windows : null;
}
