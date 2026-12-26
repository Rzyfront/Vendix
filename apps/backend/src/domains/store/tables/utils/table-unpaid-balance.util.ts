import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { getUnpaidBalanceForFinish } from '../../orders/order-flow/order-action-policy.util';
import { COMPLETED_REFUNDS_NET_SELECT } from '../../orders/shared/refund-cancelled-lines.util';
import { formatMoneyEs } from '../../service-stations/station-booking-charge.util';

/**
 * QUI-1313 — «No permitir cerrar mesa sin pago».
 *
 * With `restaurant.block_close_without_payment` on, a table session cannot be
 * closed («Cerrar mesa») and its table cannot be freed (status available /
 * reserved) while its order still has a balance to collect. Off (default),
 * nothing changes. The balance is the canonical one that already blocks
 * «Finalizar orden» (`getUnpaidBalanceForFinish`: settled payments, withholding,
 * credit sales), so the table and the order never disagree on what is owed.
 */

/** Orders with nothing left to collect: their money was voided. */
const VOID_ORDER_STATES = new Set(['cancelled', 'refunded']);

/** Store-scoped reader (the order lookup stays inside the request's store). */
export type UnpaidBalanceOrderReader = Pick<StorePrismaService, 'orders'>;

export type UnpaidBalanceAction = 'close' | 'release';

/** Reads the store flag (merged settings; absent/null => off). */
export function blocksCloseWithoutPayment(
  settings: { restaurant?: { block_close_without_payment?: boolean | null } | null } | null | undefined,
): boolean {
  return settings?.restaurant?.block_close_without_payment === true;
}

/** Balance still to collect on the order, in cents (0 when nothing is owed). */
export async function outstandingOrderCents(
  client: UnpaidBalanceOrderReader,
  orderId: number,
): Promise<number> {
  const order = await client.orders.findFirst({
    where: { id: orderId },
    select: {
      state: true,
      grand_total: true,
      tip_amount: true,
      remaining_balance: true,
      payment_form: true,
      payments: { select: { id: true, state: true, amount: true, withheld_amount: true } },
      refunds: COMPLETED_REFUNDS_NET_SELECT,
    },
  });
  if (!order || VOID_ORDER_STATES.has(order.state)) return 0;
  const balance = getUnpaidBalanceForFinish(order as Parameters<typeof getUnpaidBalanceForFinish>[0]);
  // Same 1-cent tolerance as the finish guard (`> 0.01`).
  return balance > 0.01 ? Math.round(balance * 100) : 0;
}

/** «No se puede cerrar la mesa: falta cobrar $20.000. …» */
export function unpaidBalanceMessage(cents: number, action: UnpaidBalanceAction): string {
  const amount = formatMoneyEs(cents);
  return action === 'close'
    ? `No se puede cerrar la mesa: falta cobrar ${amount}. La tienda no permite cerrar mesas sin pago.`
    : `No se puede liberar la mesa: su cuenta tiene ${amount} por cobrar. La tienda no permite liberar mesas sin pago.`;
}

/**
 * Throws `TABLE_SESSION_UNPAID_BALANCE` (409) with the amount owed when the
 * session's order still has a balance. A session already marked paid
 * (`paid_at`, also set by a settled financial split) passes.
 */
export async function assertTableSessionSettled(
  client: UnpaidBalanceOrderReader,
  session: { order_id: number; paid_at?: Date | string | null },
  action: UnpaidBalanceAction,
): Promise<void> {
  if (session.paid_at) return;
  const cents = await outstandingOrderCents(client, session.order_id);
  if (cents <= 0) return;
  throw new VendixHttpException(
    ErrorCodes.TABLE_SESSION_UNPAID_BALANCE,
    unpaidBalanceMessage(cents, action),
    { outstanding_amount: cents / 100 },
  );
}
