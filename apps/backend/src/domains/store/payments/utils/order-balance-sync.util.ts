import type { Prisma, payments_state_enum } from '@prisma/client';
import { SETTLED_PAYMENT_STATES } from '../../orders/order-flow/order-cancellation-policy.util';
import { getSettledOrderAmount } from '../services/payment-validator.service';

/**
 * QUI-1343 — writes `orders.total_paid` / `remaining_balance` of a table check
 * from its settled payments. Adding onto the stored `total_paid` loses whatever
 * a previous payment did not write there (gateway payments, for example) and
 * leaves a debt that does not exist. Idempotent; the caller holds the order lock.
 */
export async function syncOrderBalanceFromPayments(
  tx: Prisma.TransactionClient,
  orderId: number,
): Promise<number> {
  const order = await tx.orders.findUnique({
    where: { id: orderId },
    select: { grand_total: true },
  });
  if (!order) return 0;
  const payments = await tx.payments.findMany({
    where: {
      order_id: orderId,
      state: { in: [...SETTLED_PAYMENT_STATES] as payments_state_enum[] },
    },
    select: { state: true, amount: true, withheld_amount: true },
  });
  const totalPaid = getSettledOrderAmount({ payments }).toNumber();
  const remaining = Math.max(Number(order.grand_total ?? 0) - totalPaid, 0);
  await tx.orders.update({
    where: { id: orderId },
    data: {
      total_paid: totalPaid,
      remaining_balance: Math.round(remaining * 100) / 100,
      updated_at: new Date(),
    },
  });
  return totalPaid;
}
