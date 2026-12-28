import { BLOCKED_REASONS, BlockedAttemptRow, BlockedReason } from './payment-insights.types';

/** Un comprobante frenado: su intento principal y los demás motivos que tuvo. */
export type BlockedReceipt = BlockedAttemptRow & { also: BlockedReason[] };

type Attempt = Pick<
  BlockedAttemptRow,
  'id' | 'store_id' | 'reason' | 'amount' | 'payment_ref' | 'check_id' | 'receipt_sha256' | 'occurred_at'
>;

const rank = (reason: BlockedReason): number => BLOCKED_REASONS.indexOf(reason);

/**
 * `payment_blocked_attempts` guarda una fila por MOTIVO: un comprobante editado
 * que además nunca llegó al banco son dos filas y una sola plata. Aquí se juntan
 * las que comparten huella, consulta o pago.
 *
 * Manda el motivo que va primero en el panel y, si se repite, el más reciente.
 */
export function groupReceipts<T extends Attempt>(rows: T[]): Array<T & { also: BlockedReason[] }> {
  const parent = rows.map((_, index) => index);
  const root = (index: number): number => {
    while (parent[index] !== index) index = parent[index] = parent[parent[index]];
    return index;
  };
  const seen = new Map<string, number>();
  rows.forEach((row, index) => {
    const keys = [
      row.receipt_sha256 ? `receipt:${row.receipt_sha256}` : null,
      row.check_id != null ? `check:${row.check_id}` : null,
      row.payment_ref ? `payment:${row.payment_ref}` : null,
    ];
    for (const key of keys) {
      if (!key) continue;
      const owner = `${row.store_id}:${key}`;
      const other = seen.get(owner);
      if (other === undefined) seen.set(owner, index);
      else parent[root(index)] = root(other);
    }
  });
  const groups = new Map<number, T[]>();
  rows.forEach((row, index) => {
    const group = groups.get(root(index));
    if (group) group.push(row);
    else groups.set(root(index), [row]);
  });
  return [...groups.values()].map((group) => {
    const [main, ...rest] = [...group].sort(
      (a, b) => rank(a.reason) - rank(b.reason) || b.occurred_at.getTime() - a.occurred_at.getTime() || b.id - a.id,
    );
    const also = BLOCKED_REASONS.filter((reason) => reason !== main.reason && rest.some((row) => row.reason === reason));
    // El motivo principal pudo quedar sin valor y otro sí tenerlo.
    return { ...main, amount: main.amount || Math.max(0, ...rest.map((row) => row.amount)), also };
  });
}
