import { BLOCKED_REASONS, BlockedAttemptRow, BlockedReason } from './payment-insights.types';

/** Un comprobante frenado en una venta: su intento principal y los demás motivos que tuvo. */
export type BlockedReceipt = BlockedAttemptRow & { also: BlockedReason[] };

type Attempt = Pick<
  BlockedAttemptRow,
  'id' | 'store_id' | 'reason' | 'amount' | 'notice_amount' | 'payment_ref' | 'cashier_id' | 'check_id' | 'receipt_sha256' | 'occurred_at'
>;

const rank = (reason: BlockedReason): number => BLOCKED_REASONS.indexOf(reason);

/**
 * `payment_blocked_attempts` guarda una fila por MOTIVO: un comprobante editado
 * que además nunca llegó al banco son dos filas y una sola plata. Aquí se juntan.
 *
 * Cada venta es un intento: la misma foto usada en tres ventas son tres intentos
 * y la plata de las tres. La huella y la consulta solo juntan lo que se preguntó
 * sin venta, entre sí o con la venta en la que ese comprobante se usó.
 *
 * Manda el motivo que va primero en el panel y, si se repite, el más reciente.
 */
export function groupReceipts<T extends Attempt>(rows: T[]): Array<T & { also: BlockedReason[] }> {
  const paymentKey = (row: T) => `${row.store_id}:payment:${row.payment_ref}`;
  const checkKey = (row: T) => (row.check_id != null ? `${row.store_id}:check:${row.check_id}` : null);
  const receiptKey = (row: T) => (row.receipt_sha256 ? `${row.store_id}:receipt:${row.receipt_sha256}` : null);

  /** Consulta o huella → la venta en la que se usó. */
  const saleOf = new Map<string, string>();
  for (const row of rows) {
    if (!row.payment_ref) continue;
    for (const key of [checkKey(row), receiptKey(row)]) {
      if (key && !saleOf.has(key)) saleOf.set(key, paymentKey(row));
    }
  }
  const groupKey = (row: T): string => {
    if (row.payment_ref) return paymentKey(row);
    const check = checkKey(row);
    const receipt = receiptKey(row);
    return (
      (check && saleOf.get(check)) ||
      (receipt && saleOf.get(receipt)) ||
      receipt ||
      check ||
      `${row.store_id}:attempt:${row.id}`
    );
  };
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = groupKey(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()].map((group) => {
    const [main, ...rest] = [...group].sort(
      (a, b) => rank(a.reason) - rank(b.reason) || b.occurred_at.getTime() - a.occurred_at.getTime() || b.id - a.id,
    );
    const also = BLOCKED_REASONS.filter((reason) => reason !== main.reason && rest.some((row) => row.reason === reason));
    // El motivo principal pudo quedar sin valor o sin venta y otro sí tenerlos.
    // La persona sale de la misma fila que la venta: quien la hizo.
    const sold = main.payment_ref ? main : (rest.find((row) => row.payment_ref) ?? main);
    return {
      ...main,
      amount: main.amount || Math.max(0, ...rest.map((row) => row.amount)),
      notice_amount: main.notice_amount ?? rest.find((row) => row.notice_amount != null)?.notice_amount ?? null,
      payment_ref: sold.payment_ref,
      cashier_id: sold.cashier_id,
      also,
    };
  });
}
