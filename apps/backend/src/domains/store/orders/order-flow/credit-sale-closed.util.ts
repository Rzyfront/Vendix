import { ErrorCodes, VendixHttpException } from 'src/common/errors';

/**
 * QUI-1361 — reglas de una venta a crédito que ya se cerró sin cobrarse. Una
 * sola fuente para órdenes, operación masiva, asistente, reservas, mesas, ruta
 * y Cartera.
 */
interface CreditSaleRef {
  state?: string | null;
  payment_form?: string | null;
}

/** Venta a crédito cancelada: Cartera, cuotas y libros ya no la deben. */
export function isCancelledCreditSale(order: CreditSaleRef | null | undefined): boolean {
  return order?.payment_form === '2' && order.state === 'cancelled';
}

/**
 * Solo «Reactivar» (`OrderFlowService.reactivateOrder`) devuelve la deuda a
 * Cartera, a las cuotas y a los libros. Cualquier otro cambio de estado sobre
 * un crédito cancelado se rechaza. El contado no cambia.
 */
export function assertNotCancelledCreditSale(
  order: CreditSaleRef | null | undefined,
): void {
  if (isCancelledCreditSale(order)) {
    throw new VendixHttpException(ErrorCodes.ORD_CREDIT_REACTIVATE_REQUIRED_001);
  }
}

/** Venta a crédito cancelada o reembolsada: ya no recibe abonos. */
export function isClosedCreditSale(order: CreditSaleRef | null | undefined): boolean {
  return (
    order?.payment_form === '2' &&
    (order.state === 'cancelled' || order.state === 'refunded')
  );
}

export function assertCreditSaleTakesPayments(
  order: CreditSaleRef | null | undefined,
  message?: string,
): void {
  if (isClosedCreditSale(order)) {
    throw new VendixHttpException(ErrorCodes.ORD_CREDIT_CLOSED_001, message);
  }
}
