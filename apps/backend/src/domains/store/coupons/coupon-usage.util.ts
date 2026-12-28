/**
 * QUI-1406 — uso del cupón de un pedido que esperaba a Addi y se cerró sin pagarse.
 * El cliente conserva el carrito para pagar de otra forma, así que recupera su cupón.
 *
 * La fila de `coupon_uses` NO se borra: guarda qué cupón y cuánto descontó el pedido, y
 * editarlo la necesita si la tienda lo reactiva. Sin `customer_id` deja de contar en el
 * límite por cliente; el límite total baja en `current_uses`.
 *
 * Funciones sobre la transacción del llamador, bajo el bloqueo de la orden.
 */
import type { Prisma } from '@prisma/client';
import { readAddiLateReturn } from '../payments/utils/addi-attempt.util';

type CouponUsageTx = Pick<Prisma.TransactionClient, 'coupon_uses' | 'coupons'>;

interface CouponOrder {
  id: number;
  store_id: number;
  customer_id?: number | null;
}

interface OrderPayment {
  state: string;
  paid_at?: unknown;
  gateway_response?: unknown;
  store_payment_method?: { system_payment_method?: { type?: string | null } | null } | null;
}

const isUnpaidLateReturn = (response: unknown): boolean => {
  const late = readAddiLateReturn(response);
  return !!late && late.status !== 'kept';
};

/** El pedido se quiso pagar con Addi y nunca recibió dinero, por ningún medio. */
export function isUnpaidAddiOrder(payments: OrderPayment[] | null | undefined): boolean {
  const rows = payments ?? [];
  return (
    rows.some((row) => row.store_payment_method?.system_payment_method?.type === 'addi') &&
    rows.every(
      (row) =>
        ['pending', 'failed', 'cancelled'].includes(row.state) &&
        // Una compra que Addi aprobó tarde tiene fecha, pero no pagó el pedido.
        (!row.paid_at || isUnpaidLateReturn(row.gateway_response)),
    )
  );
}

async function couponsOf(tx: CouponUsageTx, orderId: number): Promise<number[]> {
  const rows = await tx.coupon_uses.findMany({
    where: { order_id: orderId },
    select: { coupon_id: true },
  });
  return [...new Set(rows.map((row) => row.coupon_id))];
}

/** Al cancelar: el cupón vuelve a quedar disponible. */
export async function releaseOrderCouponUse(tx: CouponUsageTx, order: CouponOrder): Promise<void> {
  const ids = await couponsOf(tx, order.id);
  if (ids.length === 0) return;
  await tx.coupon_uses.updateMany({ where: { order_id: order.id }, data: { customer_id: null } });
  await tx.coupons.updateMany({
    where: { id: { in: ids }, store_id: order.store_id, current_uses: { gt: 0 } },
    data: { current_uses: { decrement: 1 } },
  });
}

/** Al reactivar un pedido cuyo cupón se liberó: conserva el descuento, así que lo vuelve a gastar. */
export async function retakeOrderCouponUse(tx: CouponUsageTx, order: CouponOrder): Promise<void> {
  const ids = await couponsOf(tx, order.id);
  if (ids.length === 0) return;
  await tx.coupon_uses.updateMany({
    where: { order_id: order.id },
    data: { customer_id: order.customer_id ?? null },
  });
  await tx.coupons.updateMany({
    where: { id: { in: ids }, store_id: order.store_id },
    data: { current_uses: { increment: 1 } },
  });
}
