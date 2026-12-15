import type { DispatchRouteStop } from '../interfaces/planilla.interface';

/**
 * «Por cobrar con datáfono»: the backend projects `card_due_amount` on the
 * stop, the remisión and the pool order while the datáfono payment is pending.
 * It is informative: the charge is registered with «Registrar pago» in the
 * order, never as a route collection.
 */
export const CARD_TERMINAL_DUE_LABEL = 'Por cobrar con datáfono';

/** Amount still to be charged with the card terminal (0 when it does not apply). */
export function cardTerminalDue(
  row: { card_due_amount?: number | string | null } | null | undefined,
): number {
  const amount = Number(row?.card_due_amount ?? 0);
  return Number.isFinite(amount) && amount > 0 ? amount : 0;
}

/** Same amount for a stop; a rejected or released stop has nothing to charge. */
export function stopCardTerminalDue(
  stop: Pick<DispatchRouteStop, 'status' | 'card_due_amount'> | null | undefined,
): number {
  if (!stop || stop.status === 'rejected' || stop.status === 'released') return 0;
  return cardTerminalDue(stop);
}
