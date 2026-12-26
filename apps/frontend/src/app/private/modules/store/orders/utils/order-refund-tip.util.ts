/**
 * QUI-1300 — propina que todavía falta por devolver en una orden.
 *
 * Espejo de la lectura del servidor (`totalRefundedTipCents` + `tip_pending`
 * en `RefundCalculationService` y `attributeRefundTipCents` en los tiquetes):
 * solo los reembolsos con productos (`refund_items`) o los reembolsos solo de
 * propina (`isTipOnlyRefundRow`) atribuyen su residuo como propina. Un
 * reembolso directo del pago (sin productos ni desglose por encima de la
 * propina) no descuenta la propina pendiente. Todo en centavos para no
 * arrastrar decimales. Es solo una guía de pantalla: el servidor vuelve a
 * calcular y manda.
 */

type Money = number | string | null | undefined;

export interface RefundTipLedgerRow {
  state?: string | null;
  amount?: Money;
  subtotal_refund?: Money;
  tax_refund?: Money;
  shipping_refund?: Money;
  /** QUI-1397 — dinero devuelto sin producto: nunca es propina. */
  order_effect?: string | null;
  refund_items?: ReadonlyArray<unknown> | null;
}

/** Estados que ya comprometieron dinero (mismo libro del servidor). */
const TIP_LEDGER_STATES: ReadonlyArray<string> = [
  'completed',
  'pending_approval',
  'processing',
];

const toCents = (value: Money): number => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) : 0;
};

const isExplicitZero = (value: Money): boolean =>
  value != null &&
  value !== '' &&
  Number.isFinite(Number(value)) &&
  toCents(value) === 0;

/**
 * Espejo de `isTipOnlyRefund` del backend: sin `refund_items`, con productos,
 * impuestos y envío en cero explícito y monto > 0 y <= propina cobrada.
 */
export function isTipOnlyRefundRow(
  refund: RefundTipLedgerRow,
  orderTipAmount: Money,
): boolean {
  if (refund.order_effect) return false;
  if ((refund.refund_items ?? []).length > 0) return false;
  const tipCents = toCents(orderTipAmount);
  if (tipCents <= 0) return false;
  const amountCents = toCents(refund.amount);
  return (
    isExplicitZero(refund.subtotal_refund) &&
    isExplicitZero(refund.tax_refund) &&
    isExplicitZero(refund.shipping_refund) &&
    amountCents > 0 &&
    amountCents <= tipCents
  );
}

export function pendingRefundTip(
  orderTipAmount: Money,
  refunds: ReadonlyArray<RefundTipLedgerRow> | null | undefined,
): number {
  const tipCents = toCents(orderTipAmount);
  if (tipCents <= 0) return 0;
  let left = tipCents;
  for (const refund of refunds ?? []) {
    if (!TIP_LEDGER_STATES.includes(refund.state ?? '')) continue;
    const eligible =
      (refund.refund_items ?? []).length > 0 ||
      isTipOnlyRefundRow(refund, orderTipAmount);
    if (!eligible) continue;
    const residual = Math.max(
      0,
      toCents(refund.amount) -
        toCents(refund.subtotal_refund) -
        toCents(refund.tax_refund) -
        toCents(refund.shipping_refund),
    );
    left -= Math.min(residual, left);
  }
  return Math.max(0, left) / 100;
}
