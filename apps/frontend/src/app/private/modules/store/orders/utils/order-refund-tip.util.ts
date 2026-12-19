/**
 * QUI-1300 — propina que todavía falta por devolver en una orden.
 *
 * Espejo de la lectura del servidor (`refundTipCents` + `tip_pending` en
 * `RefundCalculationService`): cada reembolso que reserva saldo (completado o
 * en curso) devolvió como propina el residuo
 * `amount − subtotal_refund − tax_refund − shipping_refund`. Todo en centavos
 * para no arrastrar decimales. Es solo una guía de pantalla: el servidor
 * vuelve a calcular y manda.
 */

type Money = number | string | null | undefined;

export interface RefundTipLedgerRow {
  state?: string | null;
  amount?: Money;
  subtotal_refund?: Money;
  tax_refund?: Money;
  shipping_refund?: Money;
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

export function pendingRefundTip(
  orderTipAmount: Money,
  refunds: ReadonlyArray<RefundTipLedgerRow> | null | undefined,
): number {
  const tipCents = toCents(orderTipAmount);
  if (tipCents <= 0) return 0;
  const refundedTipCents = (refunds ?? [])
    .filter((refund) => TIP_LEDGER_STATES.includes(refund.state ?? ''))
    .reduce(
      (sum, refund) =>
        sum +
        Math.max(
          0,
          toCents(refund.amount) -
            toCents(refund.subtotal_refund) -
            toCents(refund.tax_refund) -
            toCents(refund.shipping_refund),
        ),
      0,
    );
  return Math.max(0, tipCents - refundedTipCents) / 100;
}
