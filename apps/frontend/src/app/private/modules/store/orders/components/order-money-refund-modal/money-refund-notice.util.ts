/**
 * QUI-1397 / QUI-1440 — el dinero devuelto que obliga a revisar dónde quedó. Un solo texto para
 * «Devolver dinero» y para el sobrante al cancelar un producto entregado.
 */
export type MoneyRefundIssue = 'wallet_failed' | 'cash_pending';

/** Lo que el servidor avisa de cada devolución. */
export interface MoneyRefundNotice {
  /** `false`: el saldo no entró a la billetera. */
  wallet_credited?: boolean;
  /** `pending`: la salida todavía no está en la caja. */
  cash_movement?: { status: string };
}

export const MONEY_REFUND_ISSUE_TEXT: Record<MoneyRefundIssue, string> = {
  wallet_failed:
    'La devolución quedó registrada, pero el saldo no entró a la billetera del cliente. Revisa su billetera antes de confirmárselo.',
  cash_pending:
    'El dinero se devolvió, pero la salida todavía no aparece en la caja. Revisa los movimientos antes de cerrarla.',
};

export function moneyRefundIssue(result: MoneyRefundNotice | null | undefined): MoneyRefundIssue | null {
  if (result?.wallet_credited === false) return 'wallet_failed';
  if (result?.cash_movement?.status === 'pending') return 'cash_pending';
  return null;
}
