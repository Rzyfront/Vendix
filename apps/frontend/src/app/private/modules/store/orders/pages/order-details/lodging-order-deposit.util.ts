import { formatStoreDateTime } from '../../../../../../shared/utils/date.util';
import type {
  LodgingDepositSummary,
  OrderEvent,
} from '../../interfaces/order.interface';

/**
 * QUI-1063 — pure helpers for the deposit of the hotel reservation an order
 * belongs to (detail card «Resumen de pago» and history). Kept apart from the
 * page component so their spec runs in CI without TestBed.
 */

type AmountFormatter = (amount: number | string | null | undefined) => string;

/**
 * Read-only history step synthesized by the backend from the reservation
 * deposit ledger (`lodging_deposit_*`). Comes in BOTH timeline branches
 * (legacy audit_logs and order_events) with the same shape.
 */
export function isLodgingDepositEvent(evt: unknown): boolean {
  const type = (evt as { event_type?: unknown } | null)?.event_type;
  return typeof type === 'string' && type.startsWith('lodging_deposit_');
}

/**
 * «Anticipo recibido · Reserva H-0026 — $100.000 · Efectivo».
 * The base title comes in Spanish from the backend (`payload.label`).
 */
export function lodgingDepositEventLabel(
  evt: Pick<OrderEvent, 'event_type' | 'amount' | 'payload'>,
  formatAmount: AmountFormatter,
): string {
  const rawLabel = evt.payload?.['label'];
  const title = typeof rawLabel === 'string' ? rawLabel : 'Anticipo de la reserva';
  const rawMethod = evt.payload?.['method_label'];
  const method = typeof rawMethod === 'string' ? rawMethod : '';
  const amount = evt.amount != null ? formatAmount(evt.amount) : '';
  const suffix = [amount, method].filter(Boolean).join(' · ');
  return suffix ? `${title} — ${suffix}` : title;
}

/**
 * A real `payment_registered` event the backend annotated because it is the
 * payment `applyDeposit` created when applying the reservation deposit
 * (`payload.lodging_deposit_applied`). Returns «Pago registrado (anticipo de
 * la reserva H-0026) — $60.000», or null when the event is not annotated.
 */
export function lodgingDepositPaymentLabel(
  evt: Pick<OrderEvent, 'event_type' | 'amount' | 'payload'>,
  formatAmount: AmountFormatter,
): string | null {
  if (evt.event_type !== 'payment_registered') return null;
  const applied = evt.payload?.['lodging_deposit_applied'] as
    | { reservation_number?: unknown }
    | null
    | undefined;
  const number = applied?.reservation_number;
  if (typeof number !== 'string' || !number) return null;
  const amount = evt.amount != null ? formatAmount(evt.amount) : '';
  const title = `Pago registrado (anticipo de la reserva ${number})`;
  return amount ? `${title} — ${amount}` : title;
}

/**
 * The only completed deposit received, to show its method and date next to
 * the amount; null when there are none or several (then the list below
 * says which).
 */
export function singleReceivedDeposit<
  T extends { status: string; kind: string },
>(deposits: readonly T[] | null | undefined): T | null {
  const completed = (deposits ?? []).filter(
    (deposit) => deposit.kind === 'received' && deposit.status === 'completed',
  );
  return completed.length === 1 ? completed[0] : null;
}

/** The highlighted deposit box only shows when money was really received. */
export function hasReceivedLodgingDeposit(
  summary: Pick<LodgingDepositSummary, 'received'> | null | undefined,
): boolean {
  return !!summary && summary.received !== '0.00';
}

/**
 * A cancelled or refunded order owes nothing: «Saldo pendiente tras
 * anticipo» is hidden and what is left of the deposit is not presented as
 * applicable to the order.
 */
export function isLodgingOrderClosed(state: string | null | undefined): boolean {
  return state === 'cancelled' || state === 'refunded';
}

/** Deposit date in the store timezone; '' when there is none. */
export function lodgingDepositDate(
  value: string | Date | null | undefined,
  timezone: string,
): string {
  return value ? formatStoreDateTime(value, timezone) : '';
}

/**
 * Legacy timeline (audit_logs) that only carries the synthetic deposit
 * steps: the order has no real history row yet, so the «Orden Creada»
 * fallback step must still be shown.
 */
export function onlyLodgingDepositSteps(logs: readonly unknown[]): boolean {
  return logs.length > 0 && logs.every((log) => isLodgingDepositEvent(log));
}
