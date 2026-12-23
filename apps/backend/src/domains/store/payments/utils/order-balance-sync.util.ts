import type { Prisma, payments_state_enum } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { SETTLED_PAYMENT_STATES } from '../../orders/order-flow/order-cancellation-policy.util';
import { formatMoneyEs } from '../../service-stations/station-booking-charge.util';
import { getSettledOrderAmount } from '../services/payment-validator.service';
import { creditMoneyCents, fromCents, toCents } from './credit-payment-legs.util';

type SalePayment = Parameters<typeof creditMoneyCents>[0] &
  NonNullable<Parameters<typeof getSettledOrderAmount>[0]['payments']>[number];

/** Settled payments, without the online money left to reconcile. */
export function creditSettledCents(payments: readonly SalePayment[]): number {
  return payments
    .filter((payment) => SETTLED_PAYMENT_STATES.has(payment.state))
    .reduce(
      (sum, payment) => sum + creditMoneyCents(payment) + toCents(payment.withheld_amount),
      0,
    );
}

/** Credit sale whose stored balance says how much it owes. */
export function tracksCreditDebt(order: {
  payment_form?: string | null;
  total_paid?: unknown;
  remaining_balance?: unknown;
}): boolean {
  return (
    order.payment_form === '2' &&
    toCents(order.total_paid) + toCents(order.remaining_balance) > 0
  );
}

/**
 * QUI-1360 — balance of a credit sale. The stored balance already counts the
 * abonos from Cuentas por cobrar; the payments only lower it when one of them
 * has not been written in the order yet.
 */
export function creditBalanceDue(
  order: { total_paid?: unknown; remaining_balance?: unknown },
  payments: readonly SalePayment[],
): number {
  const remaining = toCents(order.remaining_balance);
  const debt = toCents(order.total_paid) + remaining;
  return fromCents(Math.max(Math.min(remaining, debt - creditSettledCents(payments)), 0));
}

/** What a credit order owes; its total counts while no balance is stored yet. */
export function creditOrderBalanceDue(
  order: { grand_total?: unknown; total_paid?: unknown; remaining_balance?: unknown },
  payments: readonly SalePayment[],
): number {
  if (tracksCreditDebt({ ...order, payment_form: '2' })) return creditBalanceDue(order, payments);
  return fromCents(Math.max(toCents(order.grand_total) - creditSettledCents(payments), 0));
}

/**
 * QUI-1360 — a payment confirmed by hand cannot take more than the credit sale
 * owes: Cuentas por cobrar rejects it and the order would count it anyway.
 */
export function assertWithinCreditBalance(
  order: Parameters<typeof creditOrderBalanceDue>[0] & { payment_form?: string | null },
  payments: readonly SalePayment[],
  amount: number,
): void {
  if (order.payment_form !== '2') return;
  const due = creditOrderBalanceDue(order, payments);
  if (toCents(amount) <= toCents(due) + 1) return;
  throw new VendixHttpException(
    ErrorCodes.PAYVAL_EXCEEDS_CREDIT_BALANCE,
    due > 0.01
      ? `Este pago es de ${formatMoneyEs(toCents(amount))} y a la venta a crédito solo le faltan ${formatMoneyEs(toCents(due))}. Registra ese saldo en Cuentas por cobrar.`
      : 'Esta venta a crédito ya está pagada: no queda saldo para este pago.',
    { remaining_balance: due, payment_amount: amount },
  );
}

/**
 * QUI-1343 — writes `orders.total_paid` / `remaining_balance` of a table check
 * from its settled payments. Adding onto the stored `total_paid` loses whatever
 * a previous payment did not write there (gateway payments, for example) and
 * leaves a debt that does not exist. Idempotent; the caller holds the order lock.
 *
 * QUI-1360 — in a credit sale the abonos received from Cuentas por cobrar are
 * not in `payments`: they are added, and what is owed is the current debt
 * (interest and forgiven installments included), not the order total.
 */
export async function syncOrderBalanceFromPayments(
  tx: Prisma.TransactionClient,
  orderId: number,
): Promise<number> {
  const order = await tx.orders.findUnique({
    where: { id: orderId },
    select: {
      grand_total: true,
      payment_form: true,
      store_id: true,
      total_paid: true,
      remaining_balance: true,
    },
  });
  if (!order) return 0;
  const payments = await tx.payments.findMany({
    where: {
      order_id: orderId,
      state: { in: [...SETTLED_PAYMENT_STATES] as payments_state_enum[] },
    },
    select: {
      state: true,
      amount: true,
      withheld_amount: true,
      paid_at: true,
      gateway_response: true,
    },
  });
  const isCredit = order.payment_form === '2';
  let totalPaid = getSettledOrderAmount({ payments }).toNumber();
  let owed = Number(order.grand_total ?? 0);
  if (isCredit) {
    const abonos = await tx.ar_payments.findMany({
      where: {
        payment_id: null,
        accounts_receivable: {
          store_id: order.store_id,
          source_type: { in: ['credit_sale', 'order'] },
          source_id: orderId,
        },
        // An abono given back when the sale was cancelled is no longer paid.
        OR: [
          { refunds: { is: null } },
          { refunds: { is: { state: { in: ['failed', 'cancelled'] } } } },
        ],
      },
      select: { amount: true },
    });
    totalPaid = fromCents(
      creditSettledCents(payments) +
        abonos.reduce((sum, row) => sum + toCents(row.amount), 0),
    );
    const debt = Number(order.total_paid ?? 0) + Number(order.remaining_balance ?? 0);
    if (debt > 0) owed = debt;
  }
  const remaining = Math.round(Math.max(owed - totalPaid, 0) * 100) / 100;
  await tx.orders.update({
    where: { id: orderId },
    data: {
      total_paid: totalPaid,
      remaining_balance: remaining,
      updated_at: new Date(),
    },
  });
  if (isCredit) {
    await payInstallments(
      tx,
      orderId,
      toCents(remaining),
      toCents(totalPaid) - toCents(order.total_paid),
    );
  }
  return totalPaid;
}

/**
 * Installments follow the order: what they still owe above the new balance is
 * paid from the first one on, never more than the money that just came in.
 */
async function payInstallments(
  tx: Prisma.TransactionClient,
  orderId: number,
  remainingCents: number,
  receivedCents: number,
): Promise<void> {
  if (receivedCents <= 0) return;
  const pending = await tx.order_installments.findMany({
    where: { order_id: orderId, state: { in: ['pending', 'partial', 'overdue'] } },
    orderBy: { installment_number: 'asc' },
  });
  const owedCents = pending.reduce((sum, row) => sum + toCents(row.remaining_balance), 0);
  let left = Math.min(owedCents - remainingCents, receivedCents);
  for (const row of pending) {
    if (left <= 0) break;
    const rowCents = toCents(row.remaining_balance);
    const applied = Math.min(left, rowCents);
    if (applied <= 0) continue;
    left -= applied;
    const settled = applied === rowCents;
    await tx.order_installments.update({
      where: { id: row.id },
      data: {
        amount_paid: fromCents(toCents(row.amount_paid) + applied),
        remaining_balance: fromCents(rowCents - applied),
        state: settled ? 'paid' : row.state === 'overdue' ? 'overdue' : 'partial',
        paid_at: settled ? new Date() : null,
      },
    });
  }
}
