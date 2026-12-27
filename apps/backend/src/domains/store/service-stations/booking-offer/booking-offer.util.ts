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

/** JSON stored on the allocation: decimals travel as text so no cent is lost. */
export function buildStationTerms(
  station: Record<string, unknown>,
  productId: number,
  windows: Array<{ weekday: number; start_time: string; end_time: string; block_price: unknown }>,
): Prisma.InputJsonObject {
  const rules: Record<string, Prisma.InputJsonValue | null> = {};
  for (const field of STATION_TERM_FIELDS) {
    const value = station[field];
    rules[field] = value == null ? null : DECIMAL_TERMS.includes(field) ? String(value) : (value as Prisma.InputJsonValue);
  }
  return {
    product_id: productId,
    rules,
    rate_windows: windows.map((w) => ({
      weekday: w.weekday,
      start_time: w.start_time,
      end_time: w.end_time,
      block_price: Number(w.block_price),
    })),
  };
}

function termsObject(terms: unknown): { product_id?: number; rules?: Record<string, unknown>; rate_windows?: StationTermsWindow[] } | null {
  return terms && typeof terms === 'object' && !Array.isArray(terms) ? (terms as ReturnType<typeof termsObject>) : null;
}

export function termsBelongTo(terms: unknown, productId: number | null | undefined): boolean {
  return productId != null && termsObject(terms)?.product_id === productId;
}

/**
 * The station as the booking accepted it: the frozen rules win over the live ones, only for the columns the
 * caller selected. Without terms (every booking of a station that keeps its manual services) it is unchanged.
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

/** Price windows of the day the booking was made; null when the booking has no frozen terms. */
export function termsRateWindows(terms: unknown): StationTermsWindow[] | null {
  const windows = termsObject(terms)?.rate_windows;
  return Array.isArray(windows) ? windows : null;
}
