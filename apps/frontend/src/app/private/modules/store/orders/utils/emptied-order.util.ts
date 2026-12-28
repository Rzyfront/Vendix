import type { Order, OrderItem } from '../interfaces/order.interface';
import {
  onlineAbonoUnapplied,
  pendingOnlineSurplus,
  sumSettledPayments,
} from './order-settlement.util';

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
 * ¿Se puede seguir vendiendo desde esta orden vaciada? Si ya tuvo dinero, los
 * productos van a una orden nueva: su factura no se toca y no la bloquea.
 */
export function canModifyEmptiedOrder(
  order: Pick<Order, 'state' | 'order_items' | 'available_actions'> | null | undefined,
): boolean {
  return (
    isEmptiedOrder(order) &&
    (order?.available_actions ?? []).some((a) => a.code === 'edit_order' && a.enabled)
  );
}

/** QUI-1341 — venta a crédito sin productos que otra venta puede reemplazar. */
export function canReplaceEmptiedCredit(
  order: Pick<Order, 'available_actions'> | null | undefined,
): boolean {
  return (order?.available_actions ?? []).some(
    (a) => a.code === 'replace_credit_sale' && a.enabled,
  );
}

const CASH_CANCELLATION_NOTES = 'Cancelación; pagos en efectivo: ';

/**
 * Pagos que devolvió un reembolso. El de una cancelación con varios pagos en
 * efectivo no enlaza ninguno y los nombra en su nota (`cashCancellationNotes`).
 */
function refundedPaymentIds(refund: NonNullable<Order['refunds']>[number]): number[] {
  if (refund.payment_id != null) return [Number(refund.payment_id)];
  if (!refund.notes?.startsWith(CASH_CANCELLATION_NOTES)) return [];
  return refund.notes.slice(CASH_CANCELLATION_NOTES.length).split(', ').map(Number);
}

/** Lo que el cliente pagó de más en línea y conserva a favor al cancelar. */
export function customerCreditMoney(
  order: Pick<Order, 'payments' | 'refunds'> | null | undefined,
): number {
  return (order?.payments ?? [])
    .filter((p) => sumSettledPayments([p]) > 0)
    .reduce((sum, p) => sum + pendingOnlineSurplus(p, false, order?.refunds), 0);
}

/** Dinero en línea que nunca fue de la venta, se haya devuelto o abonado ya o no. */
function moneyOutsideSale(order: Pick<Order, 'payments'> | null | undefined): number {
  return (order?.payments ?? [])
    .filter((p) => sumSettledPayments([p]) > 0)
    .reduce((sum, p) => sum + onlineAbonoUnapplied(p), 0);
}

/**
 * Dinero cobrado que sigue sin devolver y que la cancelación le regresa al
 * cliente. En una venta a crédito, los abonos recibidos en Cuentas por Cobrar
 * solo están en `total_paid`. El sobrante de un abono en línea no se devuelve: ya
 * es saldo a favor del cliente. Espejo de `retainedMoney` del backend.
 */
export function retainedOrderMoney(
  order:
    | Pick<Order, 'state' | 'payments' | 'refunds' | 'payment_form' | 'total_paid'>
    | null
    | undefined,
): number {
  const settled = sumSettledPayments(order?.payments ?? []) - moneyOutsideSale(order);
  const received =
    order?.payment_form === '2' ? Math.max(settled, Number(order.total_paid ?? 0)) : settled;
  // El reembolso de pagos ya anulados no descuenta lo que se cobró después.
  const voided = new Set(
    (order?.payments ?? []).filter((p) => p.state === 'cancelled').map((p) => Number(p.id)),
  );
  const returned = (order?.refunds ?? [])
    .filter((r) => r.state === 'completed' || r.state === 'approved')
    .filter((r) => {
      const ids = refundedPaymentIds(r);
      return ids.length === 0 || !ids.every((id) => voided.has(id));
    })
    // QUI-1398 — los intereses devueltos van aparte de `amount`.
    .reduce((sum, r) => sum + Number(r.amount || 0) + Number(r.interest_refund || 0), 0);
  const retained = Math.round((received - returned) * 100) / 100;
  return retained > 0.01 ? retained : 0;
}

/**
 * QUI-1398 — cancelar una venta a crédito devuelta deshace lo que se decidió con sus
 * intereses: los que seguía debiendo se anulan y los que la tienda conservó se le
 * devuelven. Dice cuánto de cada uno; `null` si no hay nada que contradecir.
 */
export function keptInterestNotice(
  order:
    | (NonNullable<Parameters<typeof retainedOrderMoney>[0]> & Pick<Order, 'remaining_balance'>)
    | null
    | undefined,
  format: (value: number) => string,
): string | null {
  if (!order || order.payment_form !== '2') return null;
  const live = (order.refunds ?? []).filter((r) => r.state !== 'failed' && r.state !== 'cancelled');
  const keptOwed = live.reduce((sum, r) => sum + Number(r.interest_kept_owed || 0), 0);
  const keptPaid = live.reduce((sum, r) => sum + Number(r.interest_kept_paid || 0), 0);
  const owed = Math.min(keptOwed, Number(order.remaining_balance ?? 0));
  // Los que seguía debiendo y ya pagó también son dinero que la tienda conserva.
  const paid = Math.min(keptPaid + keptOwed - owed, retainedOrderMoney(order));
  const parts = [
    ...(owed > 0.01 ? [`el cliente deja de deber ${format(owed)} de intereses`] : []),
    ...(paid > 0.01 ? [`se le devuelven ${format(paid)} de intereses que ya pagó`] : []),
  ];
  return parts.length > 0
    ? `Esto cambia lo que se decidió en la devolución: al cancelar, ${parts.join(' y ')}.`
    : null;
}
