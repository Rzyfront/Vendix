import { Prisma } from '@prisma/client';
import { toCents } from '../service-deposits/utils/service-deposit-math';

type MoneyLike = Prisma.Decimal | number | string | null | undefined;

/** "$1.250.000" / "$35.000,50": no ICU dependency, so the text is the same on every host. */
export function formatMoneyEs(cents: number): string {
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const rest = abs % 100;
  return `${cents < 0 ? '-' : ''}$${whole}${rest ? `,${rest.toString().padStart(2, '0')}` : ''}`;
}

/** Money rules of a station that decide what a booking must pay to be reserved (QUI-1166). */
export interface StationChargeRules {
  deposit_policy?: string | null;
  deposit_amount?: MoneyLike;
  /** Paquete estaciones: fixed = `deposit_amount`; percent = `deposit_percent` of the base, `deposit_amount` as floor. */
  deposit_amount_mode?: string | null;
  deposit_percent?: MoneyLike;
  booking_prepay_mode?: string | null;
  booking_prepay_percent?: MoneyLike;
  booking_prepay_amount?: MoneyLike;
}

/**
 * - `rental`: the station has a rental price. The deposit is the MINIMUM payment of that rental and it is
 *   paid on the booking's order ("cobro para reservar"); the customer may pay from the minimum up to the
 *   whole rental. What is not paid stays owed on the same order.
 * - `consumable`: the rental is $0 and the station requires a deposit. The deposit is consumable: it is held
 *   as the customer's credit (2805) and applied to what is consumed when the session is settled.
 * - `none`: nothing has to be paid to reserve.
 */
export type StationChargeMode = 'none' | 'rental' | 'consumable';

export interface StationBookingCharge {
  mode: StationChargeMode;
  /** Least amount, in cents, the booking must have paid to be reserved. 0 for `none`. */
  min_cents: number;
  /** Most amount, in cents, payable to reserve: the rental for `rental`, null (no cap) otherwise. */
  max_cents: number | null;
}

/**
 * Cents the "cobro para reservar" asks: `full` charges the whole quote; `partial` a percentage (half-up)
 * or a fixed amount capped at the quote. Zero when the station does not charge or the rule is incomplete.
 */
export function stationPrepayCents(station: StationChargeRules, quotedAmount: MoneyLike): number {
  const quotedCents = toCents(quotedAmount);
  if (quotedCents <= 0) return 0;
  if (station.booking_prepay_mode === 'full') return quotedCents;
  if (station.booking_prepay_mode !== 'partial') return 0;
  if (station.booking_prepay_percent != null) {
    return new Prisma.Decimal(station.booking_prepay_percent.toString())
      .mul(quotedCents)
      .div(100)
      .toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP)
      .toNumber();
  }
  if (station.booking_prepay_amount != null) {
    return Math.min(toCents(station.booking_prepay_amount), quotedCents);
  }
  return 0;
}

/**
 * Least deposit, in cents, a station asks (paquete estaciones). The configured value is always a MINIMUM:
 * - `fixed` (default, previous behavior): `deposit_amount`.
 * - `percent`: `deposit_percent` of `baseAmount` (half-up), never below `deposit_amount` when one is set.
 * `baseAmount` is the expected account of the attention: the booking quote, or the service plus the planned
 * rental of a walk-in. Zero when the station asks nothing.
 */
export function stationDepositMinimumCents(station: StationChargeRules | null | undefined, baseAmount: MoneyLike): number {
  if (!station) return 0;
  const floorCents = Math.max(0, toCents(station.deposit_amount));
  if (station.deposit_amount_mode !== 'percent' || station.deposit_percent == null) return floorCents;
  const baseCents = Math.max(0, toCents(baseAmount));
  const percentCents = new Prisma.Decimal(station.deposit_percent.toString())
    .mul(baseCents)
    .div(100)
    .toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP)
    .toNumber();
  return Math.max(floorCents, percentCents);
}

/**
 * The one rule every channel (agenda, POS, online store, check-in) applies to a station booking.
 * `quotedAmount` is the rental of the booking (its frozen quote, or the gross of its rental line).
 */
export function stationBookingCharge(station: StationChargeRules | null | undefined, quotedAmount: MoneyLike): StationBookingCharge {
  if (!station) return { mode: 'none', min_cents: 0, max_cents: null };
  const rentalCents = toCents(quotedAmount);
  const depositCents = station.deposit_policy === 'required' ? stationDepositMinimumCents(station, quotedAmount) : 0;
  if (rentalCents > 0) {
    const prepayCents = stationPrepayCents(station, quotedAmount);
    const minCents = Math.max(prepayCents, Math.min(depositCents, rentalCents));
    return minCents > 0
      ? { mode: 'rental', min_cents: minCents, max_cents: rentalCents }
      : { mode: 'none', min_cents: 0, max_cents: null };
  }
  return depositCents > 0
    ? { mode: 'consumable', min_cents: depositCents, max_cents: null }
    : { mode: 'none', min_cents: 0, max_cents: null };
}

/** Columns a Prisma `select` needs to evaluate `stationBookingCharge`. */
export const STATION_CHARGE_SELECT = {
  deposit_policy: true,
  deposit_amount: true,
  deposit_amount_mode: true,
  deposit_percent: true,
  booking_prepay_mode: true,
  booking_prepay_percent: true,
  booking_prepay_amount: true,
} as const;

/**
 * QUI-1283: what the customer may know about a consumable deposit, so every screen explains it with the same
 * legend. Presentation only: no amount is decided with it, and no other station rule is exposed.
 */
export interface StationDepositTerms {
  leftover_policy: 'refund_or_credit' | 'minimum_spend';
  /** False: the attention takes no consumption, so a screen must not promise the deposit is deducted from it. */
  accumulates_consumption: boolean;
}

/** Columns a Prisma `select` needs to evaluate `stationDepositTerms`. */
export const STATION_DEPOSIT_TERMS_SELECT = {
  leftover_policy: true,
  accumulates_consumption: true,
} as const;

/** Same defaults a session copies when it opens. */
export function stationDepositTerms(
  station: { leftover_policy?: string | null; accumulates_consumption?: boolean | null } | null | undefined,
): StationDepositTerms {
  return {
    leftover_policy: station?.leftover_policy === 'minimum_spend' ? 'minimum_spend' : 'refund_or_credit',
    accumulates_consumption: station?.accumulates_consumption ?? true,
  };
}

/**
 * QUI-1283: part of the expected account of a walk-in its deposit really pays, in cents (display only).
 * The minimum spend is compared against the consumption WITHOUT rental lines (`planSettlement`), and a rental
 * charged on its own order is never paid with the deposit: in both cases the rental is left out.
 */
export function depositCoveredValueCents(input: {
  leftover_policy: string | null | undefined;
  product_cents: number;
  product_is_rental: boolean;
  rental_cents: number;
  rental_on_own_order: boolean;
}): number {
  const rentalCounts = input.leftover_policy !== 'minimum_spend' && !input.rental_on_own_order;
  const product = input.product_is_rental && !rentalCounts ? 0 : input.product_cents;
  return product + (rentalCounts ? input.rental_cents : 0);
}
