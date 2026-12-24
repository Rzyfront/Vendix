import type { Prisma, payments_state_enum } from '@prisma/client';
import {
  resolvePaymentInvoiceBranch,
  type PaymentInvoiceBranchDb,
} from '../../accounting/auto-entries/payment-invoice-branch.util';
import { SETTLED_PAYMENT_STATES } from '../../orders/order-flow/order-cancellation-policy.util';
import { isEmptiedOrder } from '../../orders/shared/emptied-order.util';
import { getSettledOrderAmount } from '../services/payment-validator.service';
import {
  type PaymentReceivedSaleFields,
  resolvePaymentReceivedSaleFields,
  saleShareMatches,
  withOverpaidSale,
  withRecognizedSale,
} from './payment-sale-share.util';

const NO_SALE: PaymentReceivedSaleFields = {
  subtotal_amount: 0,
  discount_amount: 0,
  tax_amount: 0,
  shipping_amount: 0,
  tip_amount: 0,
};

/**
 * QUI-1311 — un cobro pendiente (en línea o transferencia) puede aprobarse
 * cuando la orden ya no tiene ítems activos. Solo se asienta lo que la orden
 * todavía debe (p. ej. el envío); el resto queda por conciliar en
 * `gateway_response` y la cancelación lo devuelve sin asiento. Con los totales
 * de la orden la entrada no cuadraba y solo quedaba asentada la salida.
 *
 * `null` si no aplica y el llamador sigue su camino de siempre: orden con ítems,
 * venta a crédito, o venta facturada (su recaudo sí cuadra). Un borrador no
 * cuenta como factura: con los ítems cancelados ya no se puede emitir. El
 * llamador tiene bloqueada la orden y marca el evento con `emptied_order`, para
 * que el asiento no vuelva a decidir con el criterio general.
 */
export async function bookEmptiedOrderPayment(
  tx: Prisma.TransactionClient,
  db: PaymentInvoiceBranchDb,
  payment: { id: number; order_id: number; amount: number; gateway_response: unknown },
): Promise<{ booked: number; sale: PaymentReceivedSaleFields } | null> {
  const order = await tx.orders.findUnique({
    where: { id: payment.order_id },
    select: {
      state: true,
      payment_form: true,
      grand_total: true,
      stores: { select: { organization_id: true } },
      order_items: { select: { cancelled_at: true, quantity: true, refunded_qty: true } },
    },
  });
  if (!order || order.payment_form === '2' || !isEmptiedOrder(order)) return null;
  const { has_invoice } = await resolvePaymentInvoiceBranch(db, {
    order_id: payment.order_id,
    organization_id: order.stores.organization_id,
    ignore_drafts: true,
  });
  if (has_invoice) return null;

  const others = await tx.payments.findMany({
    where: {
      order_id: payment.order_id,
      id: { not: payment.id },
      state: { in: [...SETTLED_PAYMENT_STATES] as payments_state_enum[] },
    },
    select: { state: true, amount: true, withheld_amount: true },
  });
  const cents = (value: number) => Math.round(value * 100);
  const owed = cents(Number(order.grand_total ?? 0) - getSettledOrderAmount({ payments: others }).toNumber());
  let booked = Math.max(Math.min(owed, cents(payment.amount)), 0) / 100;
  let sale = NO_SALE;
  if (booked > 0) {
    sale = await resolvePaymentReceivedSaleFields(tx, {
      order_id: payment.order_id,
      payment_id: payment.id,
      amount: booked,
    });
    if (!saleShareMatches(sale, booked)) {
      booked = 0;
      sale = NO_SALE;
    }
  }

  const unbooked = (cents(payment.amount) - cents(booked)) / 100;
  await tx.payments.update({
    where: { id: payment.id },
    data: {
      gateway_response:
        unbooked > 0
          ? {
              ...withOverpaidSale(payment.gateway_response, sale, unbooked),
              reconciliation_required: true,
              reconciliation_reason: 'order_emptied',
            }
          : withRecognizedSale(payment.gateway_response, sale),
    },
  });
  return { booked, sale };
}
