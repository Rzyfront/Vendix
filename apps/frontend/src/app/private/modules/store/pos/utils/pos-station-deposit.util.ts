import type { CartItem, CartState, StationLineCharge } from '../models/cart.model';
import type { DepositPaymentInput } from '../../reservations/components/service-stations/service-stations.service';
import {
  stationDepositLegend,
  type StationDepositLegend,
} from '../../../../../shared/utils/station-deposit-legend.util';

/**
 * QUI-1193 — station deposit of a POS sale. The station asks a deposit to reserve (server
 * quote, stored on the line as `booking.station_charge`). It is never a sale line:
 *  - `rental` (priced service, QUI-1166): the minimum is part of the sale payment.
 *  - `consumable` (free service): a separate deposit collected before the sale is sent.
 */

/** Backend answers that mean the deposit we sent (or the quote behind it) is not usable as is. */
const DEPOSIT_REJECTED_CODES = new Set([
  'SERVICE_DEPOSIT_004',
  'SERVICE_DEPOSIT_012',
  'SERVICE_DEPOSIT_013',
  'SERVICE_DEPOSIT_014',
  'STATION_BOOKING_023',
]);

/**
 * What a failed sale says about the station deposit: `rejected` = the stored deposits must be
 * collected again; null = unrelated error (the deposit and its request_id are kept).
 */
export function stationDepositRejection(error: unknown): 'rejected' | null {
  const body = (error as { error?: { error_code?: unknown; details?: { stage?: unknown } } } | null)
    ?.error;
  const code = typeof body?.error_code === 'string' ? body.error_code : undefined;
  if (code && DEPOSIT_REJECTED_CODES.has(code)) return 'rejected';
  if (code === 'POS_BOOKING_INVALID' && body?.details?.stage === 'booking_validation') {
    return 'rejected';
  }
  return null;
}

export function isStationQuoteMissingError(error: unknown): boolean {
  return (error as { error?: { error_code?: unknown } } | null)?.error?.error_code === 'STATION_BOOKING_023';
}

/** Station lines of a new schedule whose deposit quote is missing (the quote failed or was never read). */
export function linesMissingStationCharge(cart: CartState | null | undefined): CartItem[] {
  return (cart?.items ?? []).filter((item) => {
    const booking = item.booking;
    return (
      !!booking &&
      !booking.station_charge &&
      Number(booking.station_id ?? 0) > 0 &&
      !(Number(booking.booking_id ?? 0) > 0)
    );
  });
}

/** Gross of the sale line (final unit price x quantity): the base the backend deposit rule uses. */
export function stationLineAmount(item: Pick<CartItem, 'finalPrice' | 'quantity'>): number {
  return Math.round(Number(item.finalPrice ?? 0) * Number(item.quantity ?? 1) * 100) / 100;
}

type MoneyFormatter = (amount: number) => string;

const defaultFormat: MoneyFormatter = (amount) => `$${amount}`;

/** A new schedule (not saved yet) whose station asks a deposit; null for every other line. */
export function stationChargeOf(item: CartItem | null | undefined): StationLineCharge | null {
  const booking = item?.booking;
  const charge = booking?.station_charge;
  if (!booking || !charge) return null;
  if (Number(booking.booking_id ?? 0) > 0) return null;
  if (!(Number(booking.station_id ?? 0) > 0)) return null;
  if (!(Number(charge.min_amount) > 0)) return null;
  return charge.mode === 'rental' || charge.mode === 'consumable' ? charge : null;
}

/** QUI-1283 — legend of the station deposit of a cart line; null when the station asks nothing (S2.4). */
export function stationChargeLegend(item: CartItem | null | undefined): StationDepositLegend | null {
  const charge = stationChargeOf(item);
  if (!charge) return null;
  return stationDepositLegend({
    mode: charge.mode,
    amount: Number(charge.min_amount),
    total: charge.total_amount,
    leftoverPolicy: charge.leftover_policy,
    accumulatesConsumption: charge.accumulates_consumption,
    audience: 'staff',
    chargedApart: charge.mode === 'consumable',
  });
}

/** Lines whose deposit is collected apart from the sale (free service on a station with deposit). */
export function consumableDepositLines(
  cart: CartState | null | undefined,
): Array<{ item: CartItem; minimum: number }> {
  return (cart?.items ?? []).flatMap((item) => {
    const charge = stationChargeOf(item);
    return charge?.mode === 'consumable' ? [{ item, minimum: Number(charge.min_amount) }] : [];
  });
}

/**
 * Delivery sales and drafts cannot collect the consumable deposit (backend STATION_BOOKING_023
 * after submit): message naming the first deposit, or null when no line needs it (S2.5).
 */
export function consumableDepositOffCounterBlocker(
  cart: CartState | null | undefined,
  format: MoneyFormatter = defaultFormat,
): string | null {
  if (!cart || cart.linkedOrderId != null) return null;
  const [first] = consumableDepositLines(cart);
  if (!first) return null;
  return `El anticipo de la estación (${format(first.minimum)}) se cobra en una venta de mostrador: agenda la estación desde una venta en el POS o desde Reservas.`;
}

/** Sum of the minimums that the sale payment itself must settle now (priced services). */
export function rentalMinimumTotal(cart: CartState | null | undefined): number {
  const total = (cart?.items ?? []).reduce((sum, item) => {
    const charge = stationChargeOf(item);
    return charge?.mode === 'rental' ? sum + Number(charge.min_amount) : sum;
  }, 0);
  return Math.round(total * 100) / 100;
}

/**
 * What the chosen payment settles now, same rule as the backend `posSalePaidNow`: a credit
 * sale settles its initial payment; a payment link / gateway, wallet or cash-on-delivery
 * settles nothing; any other tender (cash, card, transfer, split) settles the sale.
 */
export function salePaidNow(submit: {
  mode?: string;
  credit?: { initialPayment?: number } | null;
  method?: { type?: string; original?: unknown } | null;
  legs?: unknown[] | null;
  noCharge?: boolean;
}): 'full' | number {
  if (submit.mode === 'credito') return Math.max(0, Number(submit.credit?.initialPayment ?? 0));
  if ((submit.legs?.length ?? 0) >= 2 || submit.noCharge === true) return 'full';
  const type = submit.method?.type ?? '';
  const processing = (
    submit.method?.original as { system_payment_method?: { processing_mode?: string } } | undefined
  )?.system_payment_method?.processing_mode;
  return type === 'wompi' || type === 'wallet' || processing === 'ON_DELIVERY' ? 0 : 'full';
}

/** Message when the payment would not settle the stations' minimums now (S2.5); null when it does. */
export function rentalMinimumBlocker(
  minimum: number,
  paidNow: 'full' | number,
  format: MoneyFormatter = defaultFormat,
): string | null {
  if (!(minimum > 0) || paidNow === 'full' || paidNow >= minimum) return null;
  const needed = format(minimum);
  return paidNow > 0
    ? `La venta incluye un anticipo obligatorio de estación de ${needed}. El abono inicial no lo cubre: cobra al menos ${needed} ahora.`
    : `La venta incluye un anticipo obligatorio de estación de ${needed} que debe cobrarse ahora. Crédito, link de pago, pasarela y contra entrega no lo cubren: cobra al menos ${needed} en efectivo, tarjeta o transferencia.`;
}

export const STATION_DEPOSIT_CUSTOMER_MESSAGE =
  'El anticipo de la estación se recibe de un cliente identificado: busca o crea el cliente antes de cobrar.';

export const STATION_QUOTE_RETRY_MESSAGE =
  'No se pudo consultar el anticipo de la estación. Intenta de nuevo.';

export function stationDepositSkippedMessage(
  minimum: number,
  format: MoneyFormatter = defaultFormat,
): string {
  return `La reserva no se confirma sin el anticipo de la estación (mínimo ${format(minimum)}). La venta no se envió: registra el anticipo para continuar.`;
}

/** Cart with the collected deposits attached to their lines (what the sale sends as `booking.deposit`). */
export function withStationDeposits(
  cart: CartState,
  deposits: ReadonlyMap<string, DepositPaymentInput>,
): CartState {
  if (deposits.size === 0) return cart;
  return {
    ...cart,
    items: cart.items.map((item) => {
      const deposit = deposits.get(item.id);
      return deposit && item.booking && stationChargeOf(item)?.mode === 'consumable'
        ? { ...item, booking: { ...item.booking, deposit } }
        : item;
    }),
  };
}

/** Identity of what a collected deposit was for: the station booking and its quoted minimum. */
export function stationDepositSignature(item: CartItem | null | undefined): string {
  const booking = item?.booking;
  const charge = stationChargeOf(item);
  return JSON.stringify([
    item?.product?.id ?? null,
    booking?.station_id ?? null,
    booking?.date ?? null,
    booking?.start_time ?? null,
    booking?.end_time ?? null,
    charge?.mode ?? null,
    charge ? Number(charge.min_amount) : null,
  ]);
}
