/**
 * QUI-1283 — the one place that names and explains what a station charges to reserve or to open it.
 * Every screen (store, payment link, POS, agenda, stations) passes the data of its quote here and paints the
 * result with `app-station-deposit-legend`. Texts only: no amount nor rule is decided here.
 */

export interface StationDepositLegendInput {
  /**
   * `rental`: the amount is part of the price of the booking. `consumable`: it is held and deducted from the
   * account. Anything else: the station asks nothing.
   */
  mode: 'rental' | 'consumable' | 'none' | null | undefined;
  /** Final amount in the store currency (a percent is already calculated by the server). */
  amount: number | null | undefined;
  optional?: boolean;
  /** What happens with the leftover. Unknown: the legend promises nothing. */
  leftoverPolicy?: 'refund_or_credit' | 'minimum_spend' | null;
  /** Only an explicit `true` lets the legend say that the amount is deducted from the consumption. */
  accumulatesConsumption?: boolean | null;
  /** `rental`: whole value the amount is part of. */
  total?: number | null;
  /** `rental`: what is left to pay after the amount. Default: `total - amount`. */
  balance?: number | null;
  /** `staff` speaks of the customer in third person. */
  audience?: 'customer' | 'staff';
  /** `opening`: a station opened without a booking. */
  moment?: 'booking' | 'opening';
  /** POS: the amount is not part of the sale total. */
  chargedApart?: boolean;
}

export interface StationDepositLegend {
  title: string;
  /** Null only for an optional deposit with no known amount: the screen shows the name without a figure. */
  amount: number | null;
  /** Follows the amount on the first line ("para reservar"); empty for an optional deposit. */
  purpose: string;
  /** Second line; empty when there is nothing that can be promised. */
  text: string;
}

const TITLES = {
  consumable: 'Anticipo consumible',
  minimumSpend: 'Consumo mínimo',
  required: 'Anticipo obligatorio',
  optional: 'Anticipo opcional',
} as const;

const TEXTS = {
  customer: {
    refundable: 'Se descuenta de lo que consumas; si sobra, se te devuelve o queda a tu favor.',
    minimumSpend: 'Se descuenta de lo que consumas; lo que no consumas no se devuelve.',
    balanceLater: 'el saldo lo pagas después.',
    booking: 'tu reserva',
    opening: 'tu atención',
  },
  staff: {
    refundable: 'Se descuenta del consumo; si sobra, se devuelve o queda a favor.',
    minimumSpend: 'Se descuenta del consumo; lo que no se consuma no se devuelve.',
    balanceLater: 'el saldo lo paga después.',
    booking: 'la reserva',
    opening: 'la atención',
  },
} as const;

/**
 * Null when the station asks nothing: the screen shows no legend and no empty space. An optional deposit is
 * always named, even while its amount is unknown or zero.
 */
export function stationDepositLegend(input: StationDepositLegendInput): StationDepositLegend | null {
  const value = Number(input.amount ?? 0);
  const hasAmount = value > 0;
  if ((input.mode !== 'rental' && input.mode !== 'consumable') || (!hasAmount && !input.optional)) return null;
  const amount = hasAmount ? value : null;

  const texts = TEXTS[input.audience ?? 'customer'];
  const moment = input.moment ?? 'booking';
  const purpose = [
    input.optional ? '' : moment === 'opening' ? 'para abrir la estación' : 'para reservar',
    input.chargedApart && hasAmount ? '(se cobra aparte)' : '',
  ]
    .filter(Boolean)
    .join(' ');

  if (input.mode === 'rental') {
    const total = input.total != null ? Number(input.total) : null;
    const balance = input.balance ?? (total != null ? total - value : null);
    const whole = texts[moment];
    // The total of an opening is a guide (the time really used is charged later): neither "whole value" nor balance.
    const exactTotal = moment === 'booking' && hasAmount;
    const text =
      exactTotal && total != null && total > 0 && value >= total
        ? `Es el valor completo de ${whole}.`
        : exactTotal && balance != null && balance > 0
          ? `Es parte del valor de ${whole}; ${texts.balanceLater}`
          : `Es parte del valor de ${whole}.`;
    return { title: input.optional ? TITLES.optional : TITLES.required, amount, purpose, text };
  }

  const leftover = input.accumulatesConsumption === true ? input.leftoverPolicy : null;
  if (leftover === 'minimum_spend') {
    return { title: input.optional ? TITLES.optional : TITLES.minimumSpend, amount, purpose, text: texts.minimumSpend };
  }
  if (leftover === 'refund_or_credit') {
    return { title: input.optional ? TITLES.optional : TITLES.consumable, amount, purpose, text: texts.refundable };
  }
  return { title: input.optional ? TITLES.optional : TITLES.required, amount, purpose, text: '' };
}
