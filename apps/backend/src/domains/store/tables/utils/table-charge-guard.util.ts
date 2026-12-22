import { ErrorCodes, VendixHttpException } from 'src/common/errors';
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

export function rejectTableAlreadyCharged(): never {
  throw new VendixHttpException(
    ErrorCodes.POS_TABLE_SESSION_ALREADY_CHARGED,
    'La cuenta ya está pagada: no queda saldo por cobrar.',
  );
}

export function rejectTableBalanceChanged(message: string, balanceDue: number): never {
  throw new VendixHttpException(ErrorCodes.POS_TABLE_BALANCE_CHANGED_001, message, {
    balance_due: balanceDue,
  });
}

export const formatTableMoney = (value: number): string =>
  formatMoneyEs(Math.round(value * 100));
