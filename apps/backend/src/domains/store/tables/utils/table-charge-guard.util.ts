import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { isAwaitingBank } from '../../payment-validation/awaited-transfer.util';
import { formatMoneyEs } from '../../service-stations/station-booking-charge.util';

/**
 * QUI-1343 — guards of the money that enters a table check. Both callers (table
 * charge and staff confirmation) run them holding the order row lock.
 */

/**
 * `payOrder` (order detail) claims the order with `state = 'processing'` in one
 * write and creates the payment in a later one, so the lock alone does not show
 * that charge. A `processing` order touched this recently may have one running.
 * The window makes it self-healing: a paid-in-kitchen or abandoned `processing`
 * order is never blocked for longer than this.
 */
const CHARGE_CLAIM_WINDOW_MS = 60_000;

export function assertNoOrderChargeInProgress(order: {
  state?: string | null;
  updated_at?: Date | string | null;
}): void {
  if (order.state !== 'processing' || order.updated_at == null) return;
  if (Date.now() - new Date(order.updated_at).getTime() < CHARGE_CLAIM_WINDOW_MS) {
    throw new VendixHttpException(ErrorCodes.POS_TABLE_CHARGE_IN_PROGRESS_001);
  }
}

/**
 * QUI-1488 — «Esperar la confirmación»: con una transferencia por verificar, otro
 * cobro de la cuenta se la cobraría dos veces al cliente.
 */
export function assertNoTransferAwaited(payments: ReadonlyArray<Parameters<typeof isAwaitingBank>[0]>): void {
  if (payments.some(isAwaitingBank)) {
    throw new VendixHttpException(ErrorCodes.POS_TABLE_AWAITING_TRANSFER_001);
  }
}

export function rejectTableAlreadyCharged(): never {
  throw new VendixHttpException(
    ErrorCodes.POS_TABLE_SESSION_ALREADY_CHARGED,
    'La cuenta ya está pagada: no queda saldo por cobrar.',
  );
}

/** The charge was rejected because the stored total of the order is outdated. */
class StaleTableTotalException extends VendixHttpException {
  constructor(message: string, balanceDue: number, readonly orderId: number) {
    super(ErrorCodes.POS_TABLE_BALANCE_CHANGED_001, message, { balance_due: balanceDue });
  }
}

export function rejectTableBalanceChanged(
  message: string,
  balanceDue: number,
  /** Order whose stored total is outdated (an expired promotion, for example). */
  staleOrderId?: number,
): never {
  if (staleOrderId != null) {
    throw new StaleTableTotalException(message, balanceDue, staleOrderId);
  }
  throw new VendixHttpException(ErrorCodes.POS_TABLE_BALANCE_CHANGED_001, message, {
    balance_due: balanceDue,
  });
}

/** Table charge: what the screen showed is not what the check owes. */
export const tableBalanceChangedText = (balanceDue: number): string =>
  `El saldo de la cuenta cambió: falta ${formatTableMoney(balanceDue)} por cobrar. Revisa el monto e intenta de nuevo.`;

/** The order to reprice once the rejected charge rolled back; null otherwise. */
export const staleTableOrderId = (error: unknown): number | null =>
  error instanceof StaleTableTotalException ? error.orderId : null;

export const formatTableMoney = (value: number): string =>
  formatMoneyEs(Math.round(value * 100));
