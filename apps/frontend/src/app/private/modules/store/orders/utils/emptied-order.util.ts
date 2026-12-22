import type { Order, OrderItem } from '../interfaces/order.interface';
import { sumSettledPayments } from './order-settlement.util';

/** Línea sin nada vigente: cancelada, o reembolsada en toda su cantidad. */
function isLineClosed(item: OrderItem): boolean {
  if (item.cancelled_at) return true;
  const quantity = Number(item.quantity ?? 0);
  return quantity > 0 && Number(item.refunded_qty ?? 0) >= quantity;
}

/**
 * QUI-1311 — orden abierta sin ítems activos: todas sus líneas están canceladas
 * o reembolsadas. Solo elige textos; qué botones hay y si se pueden usar lo
 * decide el backend (`available_actions`).
 */
export function isEmptiedOrder(
  order: Pick<Order, 'state' | 'order_items'> | null | undefined,
): boolean {
  if (!order || order.state === 'finished' || order.state === 'cancelled') return false;
  const items = order.order_items ?? [];
  return items.length > 0 && items.every(isLineClosed);
}

/**
 * Reembolsos de la venta actual. Si la orden se vació y se volvió a usar, los
 * de antes quedaron enlazados a un pago anulado y son de otra venta. En una
 * orden cancelada cuentan todos. Espejo de `CURRENT_SALE_REFUND_WHERE`.
 */
export function currentSaleRefunds<T extends { payment_id?: number | null }>(
  refunds: ReadonlyArray<T>,
  order: Pick<Order, 'state' | 'payments'> | null | undefined,
): T[] {
  if (!order || order.state === 'cancelled') return [...refunds];
  const voided = new Set(
    (order.payments ?? []).filter((p) => p.state === 'cancelled').map((p) => Number(p.id)),
  );
  return refunds.filter((r) => r.payment_id == null || !voided.has(Number(r.payment_id)));
}

/**
 * Líneas de la venta actual: sin las que se devolvieron en una venta anterior
 * de la misma orden. Sin reembolsos anteriores devuelve todas.
 */
export function currentSaleItems(
  order: Pick<Order, 'state' | 'payments' | 'refunds' | 'order_items'>,
): OrderItem[] {
  const current = new Set(currentSaleRefunds(order.refunds ?? [], order));
  const previous = new Set(
    (order.refunds ?? [])
      .filter((refund) => !current.has(refund))
      .flatMap((refund) => (refund.refund_items ?? []).map((item) => item.order_item_id)),
  );
  return (order.order_items ?? []).filter((item) => !previous.has(item.id));
}

/**
 * Dinero cobrado que sigue sin devolver y que la cancelación le regresa al
 * cliente. En una venta a crédito, los abonos recibidos en Cuentas por Cobrar
 * solo están en `total_paid`. Espejo de `retainedMoney` del backend.
 */
export function retainedOrderMoney(
  order:
    | Pick<Order, 'state' | 'payments' | 'refunds' | 'payment_form' | 'total_paid'>
    | null
    | undefined,
): number {
  const settled = sumSettledPayments(order?.payments ?? []);
  const received =
    order?.payment_form === '2' ? Math.max(settled, Number(order.total_paid ?? 0)) : settled;
  const returned = currentSaleRefunds(order?.refunds ?? [], order)
    .filter((r) => r.state === 'completed' || r.state === 'approved')
    .reduce((sum, r) => sum + Number(r.amount || 0), 0);
  const retained = Math.round((received - returned) * 100) / 100;
  return retained > 0.01 ? retained : 0;
}
