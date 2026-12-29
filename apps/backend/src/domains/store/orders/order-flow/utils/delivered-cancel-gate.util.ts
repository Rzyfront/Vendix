import type { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { SETTLED_PAYMENT_STATES } from '../order-cancellation-policy.util';
import {
  canReverseDeliveredItem,
  isCreditSaleWithAbono,
  ordinaryCharge,
  type OrderActionSnapshot,
} from '../order-action-policy.util';
import { isOrderInvoiceLocked } from '../../utils/invoice-lock.util';
import { liveDepositAdvanceIds } from './deposit-advance-guard.util';

/**
 * QUI-1440 — qué hacer con un producto ya entregado de esta cuenta, con la misma
 * regla del detalle de la orden: `available` = se cancela (queda saldo por pagar),
 * `charged` = ya está pagado y se reembolsa, `invoiced` = tiene factura emitida y se
 * corrige con nota crédito, `locked` = no admite cambios.
 */
export type DeliveredCancelGate = 'available' | 'charged' | 'invoiced' | 'locked';

type GateOrder = Pick<OrderActionSnapshot, 'grand_total' | 'tip_amount' | 'refunds'> & {
  id: number;
  state: string;
  payment_form?: string | null;
  /** Cuenta dividida: ya viene en la lectura de la orden, sin otra consulta. */
  active_financial_split_id?: number | null;
  /** Facturas que bloquean (`LOCKING_INVOICE_WHERE`) y lo que condonó una ruta
   * (`ROUTE_WRITE_OFF_WHERE`), contados en la misma lectura de la orden. */
  _count?: { invoices: number; order_events: number };
  total_paid?: Parameters<typeof isCreditSaleWithAbono>[0]['total_paid'];
  payments?: ReadonlyArray<
    NonNullable<OrderActionSnapshot['payments']>[number] & { id: number; transaction_id?: string | null }
  > | null;
  order_items?: ReadonlyArray<{ delivered_at?: Date | string | null; cancelled_at?: Date | string | null }> | null;
};

export async function readDeliveredCancelGate(
  prisma: Pick<StorePrismaService, 'payments' | 'service_deposits' | 'invoices'>,
  order: GateOrder,
): Promise<DeliveredCancelGate> {
  if (order.active_financial_split_id != null) return 'locked';
  const payments = [...(order.payments ?? [])];
  const settled = payments.some((payment) => SETTLED_PAYMENT_STATES.has(payment.state));
  const charged =
    settled &&
    ordinaryCharge(
      { ...order, payments },
      await liveDepositAdvanceIds(prisma, order.id, payments),
      (order._count?.order_events ?? 0) > 0,
    ).charged_in_full;
  const result = canReverseDeliveredItem({
    order_state: order.state,
    delivered_at: new Date(),
    orderHasSettledPayment: settled,
    orderChargedInFull: charged,
    creditSaleWithAbono: isCreditSaleWithAbono({ ...order, payments }),
  });
  if (result.enabled) {
    // Sin nada entregado no hay qué bloquear: se ahorra la lectura en cada refresco.
    const delivered = order.order_items?.some((line) => line.delivered_at && !line.cancelled_at);
    if (!delivered) return 'available';
    const invoiced = order._count
      ? order._count.invoices > 0
      : await isOrderInvoiceLocked(prisma, order.id);
    return invoiced ? 'invoiced' : 'available';
  }
  return result.reason === 'ORD_ITEM_CANCEL_PAID_001' ? 'charged' : 'locked';
}
