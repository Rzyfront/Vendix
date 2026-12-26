import {
  getPaidTowardSale,
  getReturnedChargesAmount,
  getSettledOrderAmount,
  refundedBeforeDelivery,
  returnedCharges,
} from '../payments/services/payment-validator.service';
import { COMPLETED_REFUNDS_NET_SELECT } from '../orders/shared/refund-cancelled-lines.util';
import { centsToAmount, toCents } from '../service-deposits/utils/service-deposit-math';

/** Payments and completed refunds of an order; the query also needs its `tip_amount`. */
export const BOOKING_ORDER_MONEY = {
  payments: { select: { id: true, amount: true, withheld_amount: true, state: true } },
  refunds: COMPLETED_REFUNDS_NET_SELECT,
} as const;

/** What `bookingOrderPaid` reads. */
export const BOOKING_ORDER_PAID_SELECT = {
  grand_total: true,
  tip_amount: true,
  ...BOOKING_ORDER_MONEY,
} as const;

/**
 * QUI-1397: money of a booking or station order, in cents, with the same rule as the order detail
 * (`getPaidTowardSale`): what was given back and is still owed no longer pays it.
 * - `minimumCents` counts towards the station minimum. Money given back as a discount stays in: the
 *   sale went down with it, so the store does not ask for it again.
 */
export function bookingOrderPaid(
  order: Parameters<typeof getPaidTowardSale>[0] & { grand_total?: Parameters<typeof toCents>[0] },
): { paidCents: number; owedCents: number; minimumCents: number } {
  const paidCents = Math.max(0, toCents(getPaidTowardSale(order)));
  const owed = toCents(order.grand_total) - paidCents;
  // Same rounding margin as `isOrderFullyPaid`.
  const tolerance = toCents(refundedBeforeDelivery(order.refunds).tolerance);
  return {
    paidCents,
    owedCents: owed > tolerance ? owed : 0,
    minimumCents: Math.max(0, toCents(getSettledOrderAmount(order).minus(getReturnedChargesAmount(order)))),
  };
}

type OrderPayment = NonNullable<Parameters<typeof returnedCharges>[0]['payments']>[number];

/** The payments of an order without the money given back from each one (still owed or a discount). */
export function paymentsKept<T extends OrderPayment & { id: number }>(
  order: Omit<Parameters<typeof returnedCharges>[0], 'payments'> & { payments?: readonly T[] },
): Array<Omit<T, 'amount'> & Pick<OrderPayment, 'amount'>> {
  const returned = returnedCharges(order, { withDiscounts: true });
  return (order.payments ?? []).flatMap((payment) => {
    const cents = toCents(payment.amount) - toCents(returned.get(payment.id));
    return cents > 0 || !returned.has(payment.id) ? [{ ...payment, amount: centsToAmount(cents) }] : [];
  });
}
