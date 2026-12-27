import type { SalePayment } from './sale-reversals.types';

/** Money a refund took out of a cash session (`cash_register_movements`). */
export interface RefundPayout {
  order_id: number;
  reference: string | null;
  payment_id: number | null;
  method: string | null;
  amount: number;
  in_cash: boolean;
  created_at: Date;
}

export interface RefundToSplit {
  id: number;
  created_at: Date;
  amount: number;
  /** Withholding given back on paper: that money never left the store. */
  withholding: number;
  refund_method: string | null;
  payment_id: number | null;
  /** Cartera collection it gives back; the method below is then the one of it. */
  ar_payment_id?: number | null;
  payment_method: string | null;
  payment_is_cash: boolean | null;
  /** Left by cancelling the sale, even if the sale was reactivated later. */
  from_cancellation?: boolean;
  /** Money given back without products from one card-terminal payment: all by it. */
  from_card_terminal?: boolean;
}

export interface RefundSplit {
  /** Money given back by methods other than cash. */
  other: number;
  /** Money given back in cash. */
  cash: number;
  /** Part of that cash that left no movement in any cash session. */
  unrecorded: number;
  /** Methods behind «Medio de pago original». */
  paid_by: string[];
}

export const paysOriginalMethod = (refund_method: string | null): boolean =>
  !!refund_method?.startsWith('original');

const cents = (value: number): number => Math.round(value * 100);
const sum = (values: ReadonlyArray<{ amount: number }>): number =>
  values.reduce((total, v) => total + cents(v.amount), 0);
const names = (values: ReadonlyArray<string | null>): string[] => [
  ...new Set(values.filter((v): v is string => !!v)),
];

/**
 * How much of a refund went back in cash and how much by other methods. The
 * refund keeps a single payment even when the sale had several, so with
 * «Medio de pago original» the split comes from what left the cash sessions and,
 * without it, from the rule the refund follows: cash payments first.
 */
export function splitRefund(
  refund: RefundToSplit,
  sale: { payments: readonly SalePayment[] } | undefined,
  payouts: readonly RefundPayout[],
): RefundSplit {
  const money = Math.max(0, cents(refund.amount) - cents(refund.withholding));
  if (!paysOriginalMethod(refund.refund_method)) {
    const inCash = refund.refund_method === 'cash';
    return {
      other: inCash ? 0 : money / 100,
      cash: inCash ? money / 100 : 0,
      unrecorded: 0,
      paid_by: [],
    };
  }

  // An ordinary refund is only shared out among the payments of the sale.
  const payments = (sale?.payments ?? []).filter((p) => p.id !== null);
  const inCash = payments.filter((p) => p.is_cash);
  const notInCash = payments.filter((p) => !p.is_cash);
  const own = payouts.filter((m) => m.reference === `refund:${refund.id}`);
  const ownCash = own.filter((m) => m.in_cash);
  const ownOther = own.filter((m) => !m.in_cash);

  // Cancelling a credit sale leaves one refund per Cartera collection, whole and
  // by the method it was received with. Without a movement its cash left unrecorded.
  if (refund.ar_payment_id != null && (!own.length || refund.payment_is_cash)) {
    const inCash = refund.payment_is_cash ? money / 100 : 0;
    return {
      other: refund.payment_is_cash ? 0 : money / 100,
      cash: inCash,
      unrecorded: own.length ? 0 : inCash,
      paid_by: names([refund.payment_method]),
    };
  }

  let cash: number;
  if (ownCash.length) {
    cash = sum(ownCash);
  } else if (ownOther.length) {
    cash = money - sum(ownOther);
  } else if (!inCash.length) {
    cash = refund.payment_is_cash ? money : 0;
  } else if (!notInCash.length) {
    cash = refund.payment_is_cash === false ? 0 : money;
  } else if (
    refund.from_card_terminal ||
    (refund.payment_is_cash === false && refund.from_cancellation)
  ) {
    // Cancelling a paid order leaves one refund per method, each with its own.
    cash = 0;
  } else {
    const cashIds = new Set(inCash.map((p) => p.id));
    const before = payouts.filter(
      (m) =>
        m.payment_id !== null && cashIds.has(m.payment_id) && m.created_at < refund.created_at,
    );
    cash = sum(inCash) - sum(before);
  }
  cash = Math.min(money, Math.max(0, cash));
  const other = money - cash;
  const shares = { other: other / 100, cash: cash / 100, unrecorded: 0 };

  const methods = names(payments.map((p) => p.method));
  if (methods.length <= 1) {
    return { ...shares, paid_by: names([refund.payment_method ?? methods[0] ?? null]) };
  }
  const paid_by = cash > 0 ? names(inCash.map((p) => p.method)) : [];
  if (other > 0) {
    const recorded = names(ownOther.map((m) => m.method));
    const linked = notInCash.find((p) => p.id === refund.payment_id);
    const rest = names(notInCash.map((p) => p.method));
    if (recorded.length) paid_by.push(...recorded);
    else if (linked?.method && other <= cents(linked.amount)) paid_by.push(linked.method);
    else if (rest.length === 1) paid_by.push(rest[0]);
    // Several could have received it and nothing says which.
    else paid_by.push('Medio de pago original');
  }
  return { ...shares, paid_by: names(paid_by) };
}
