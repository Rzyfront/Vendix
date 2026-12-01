/**
 * QUI-576 — Retención que reduce un cobro POS de contado.
 *
 * Decisión del dueño (1-dic-2026): un cliente agente retenedor nos retiene
 * igual de contado que a crédito, así que el POS cobra el NETO (total −
 * retención). El backend (`processPosPaymentTransaction`) sólo descuenta la
 * retención en el cobro directo de una venta nueva: efectivo, tarjeta,
 * transferencia o multimétodo. Pasarela (Wompi/Wallet), contra entrega y el
 * cobro de una orden existente (`flow/pay`) siguen cobrando el total, y aquí
 * deben hacer lo mismo para que el monto que ve el cajero sea el que se cobra.
 */
export interface PosWithholdingCollectInput {
  /** Retención del preview del backend (`summary.withholdingAmount`). */
  withholding: number;
  /** Orden existente que se cobra por `flow/pay` (no descuenta retención). */
  editingOrderId: number | null;
  /** Modo del collector: sólo `contado` cobra en el acto. */
  mode: string | null | undefined;
  /** Multimétodo de contado: siempre métodos directos (sí descuenta). */
  multiEnabled: boolean;
  /** Método escalar elegido. */
  method?: { type?: string | null; processingMode?: string | null } | null;
}

const NON_DIRECT_METHOD_TYPES = new Set(['wompi', 'wallet', 'cash_on_delivery']);

export function resolvePosWithholdingToCollect(
  input: PosWithholdingCollectInput,
): number {
  const withholding = Number(input.withholding ?? 0) || 0;
  if (withholding <= 0) return 0;
  if (input.editingOrderId != null) return 0;
  if (input.mode !== 'contado') return 0;
  if (!input.multiEnabled && input.method) {
    if (
      NON_DIRECT_METHOD_TYPES.has(String(input.method.type ?? '')) ||
      input.method.processingMode === 'ON_DELIVERY'
    ) {
      return 0;
    }
  }
  return withholding;
}

/**
 * Neto a cobrar = bruto − retención. Si la retención no es menor que el bruto
 * (dato imposible) se cobra el bruto, igual que el backend.
 */
export function applyPosWithholding(gross: number, withholding: number): number {
  return withholding > 0 && withholding < gross
    ? Math.round((gross - withholding) * 100) / 100
    : gross;
}
