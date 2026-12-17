import { stationDepositLegend, type StationDepositLegend } from '../../../../../../../shared/utils/station-deposit-legend.util';
import { DepositQuote, ServiceStation, SessionDepositInput } from '../service-stations.service';

/** `deposit` of the open payload; null while the cashier is not receiving one. */
export type OpenSessionDepositValue = SessionDepositInput;

/**
 * Returns the reason the session cannot be opened with this deposit, or null.
 * With a required policy the backend validates too; this only avoids the round trip.
 */
export function openDepositError(
  station: ServiceStation | null | undefined,
  customerId: number | null | undefined,
  deposit: OpenSessionDepositValue | null,
  /** Minimum of `GET /service-sessions/deposit-quote`; null falls back to the station's fixed amount. */
  quotedMinimum?: number | null,
  formatMoney: (amount: number) => string = (amount) => `$${amount}`,
): string | null {
  if (!station || !station.deposit_policy || station.deposit_policy === 'none') return null;
  const minimum = quotedMinimum ?? Number(station.deposit_amount ?? 0);
  if (station.deposit_policy === 'required') {
    if (!customerId) return 'Esta estación exige anticipo: identifica al cliente antes de abrir la atención.';
    if (!deposit) return 'Esta estación exige un anticipo mínimo: registra el monto y el medio de pago.';
    if (deposit.amount < minimum) return `Esta estación exige un anticipo mínimo de ${formatMoney(minimum)}.`;
    return null;
  }
  // Optional deposit: the amount comes prefilled, and the API only takes it from a known customer (SERVICE_DEPOSIT_002).
  if (deposit && deposit.amount > 0 && !customerId) {
    return 'Identifica al cliente para recibir el anticipo, o vacía el monto para abrir sin anticipo.';
  }
  if (deposit && deposit.amount > 0 && deposit.amount < minimum) {
    return `Esta estación exige un anticipo mínimo de ${formatMoney(minimum)}.`;
  }
  return null;
}

/** Shown when the store sells only to identified customers and the session has none. */
export const OPEN_CUSTOMER_REQUIRED_MESSAGE =
  'Esta tienda no vende sin cliente: busca o crea el cliente antes de abrir la atención.';

/**
 * Same rule as opening a table: with `pos.allow_anonymous_sales` off, the session account
 * could never be paid (ORD_EDIT_PAY_NOT_ALLOWED_001), so the session needs a customer to open.
 */
export function openCustomerError(allowAnonymousSales: boolean, customerId: number | null | undefined): string | null {
  return allowAnonymousSales || customerId ? null : OPEN_CUSTOMER_REQUIRED_MESSAGE;
}

/**
 * QUI-1283 — legend of the deposit asked to open a station without a booking. The deposit is part of the price
 * only when the quote says it pays it whole (`covered_amount`): with a minimum spend the rental does not count.
 * While there is no quote a required deposit shows its name and amount and promises nothing.
 */
export function openDepositLegend(
  station: ServiceStation | null | undefined,
  quote: DepositQuote | null,
  amount: number,
): StationDepositLegend | null {
  const policy = station?.deposit_policy ?? 'none';
  if (!station || policy === 'none') return null;
  const optional = policy === 'optional';
  const covered = !optional && amount > 0 && Number(quote?.covered_amount ?? 0) >= amount;
  return stationDepositLegend({
    mode: covered ? 'rental' : 'consumable',
    amount,
    optional,
    total: quote?.total_amount,
    leftoverPolicy: quote || optional ? station.leftover_policy : null,
    accumulatesConsumption: station.accumulates_consumption,
    audience: 'staff',
    moment: 'opening',
  });
}
