import { SETTLED_PAYMENT_STATES } from '../../orders/order-flow/order-cancellation-policy.util';

/**
 * Single source of truth for «Por cobrar con datáfono».
 *
 * An online order paid by datáfono (system method type `voucher`) is born with
 * a `pending` payment and `remaining_balance` 0, so every route read takes it
 * as prepaid. The balance is NOT changed here (nothing is collected on the
 * route): this only projects, on read, how much is still to be charged with
 * the card terminal, so no screen shows the order as paid. It works for orders
 * already created and disappears as soon as the payment is confirmed
 * («Registrar pago» in the order).
 */

/** Same tolerance used to consider an order settled (`remaining_balance`). */
const SETTLED_TOLERANCE = 0.01;

/** Orders in these states no longer owe anything. */
const CLOSED_ORDER_STATES: ReadonlySet<string> = new Set([
  'cancelled',
  'refunded',
]);

/** Prisma `orders` select fragment that feeds {@link resolveCardTerminalDue}. */
export const CARD_TERMINAL_DUE_ORDER_SELECT = {
  state: true,
  grand_total: true,
  remaining_balance: true,
  payments: {
    select: {
      state: true,
      amount: true,
      withheld_amount: true,
      store_payment_method: {
        select: { system_payment_method: { select: { type: true } } },
      },
    },
  },
};

/** Loosely typed so callers can pass Prisma `Decimal` columns directly. */
export interface CardTerminalDueOrder {
  state?: string | null;
  grand_total?: unknown;
  remaining_balance?: unknown;
  payments?: ReadonlyArray<{
    state?: string | null;
    amount?: unknown;
    withheld_amount?: unknown;
    store_payment_method?: {
      system_payment_method?: { type?: string | null } | null;
    } | null;
  }> | null;
}

/**
 * Amount of the order still to be charged with the card terminal; 0 when it
 * does not apply. An order with a live balance is collected on the route by
 * the regular rules, so it never counts here.
 */
export function resolveCardTerminalDue(
  order: CardTerminalDueOrder | null | undefined,
): number {
  if (!order || CLOSED_ORDER_STATES.has(order.state ?? '')) return 0;
  if (Number(order.remaining_balance ?? 0) > SETTLED_TOLERANCE) return 0;
  const payments = order.payments ?? [];
  const has_pending_card_payment = payments.some(
    (payment) =>
      payment.state === 'pending' &&
      payment.store_payment_method?.system_payment_method?.type === 'voucher',
  );
  if (!has_pending_card_payment) return 0;
  const settled = payments
    .filter((payment) => SETTLED_PAYMENT_STATES.has(payment.state ?? ''))
    .reduce(
      (sum, payment) =>
        sum + Number(payment.amount ?? 0) + Number(payment.withheld_amount ?? 0),
      0,
    );
  return Math.max(
    Math.round((Number(order.grand_total ?? 0) - settled) * 100) / 100,
    0,
  );
}

/**
 * The same amount for ONE remisión: capped by its own total, because a
 * remisión may carry only part of the order (and a $0 replacement owes 0).
 */
export function resolveNoteCardTerminalDue(
  note:
    | { grand_total?: unknown; order?: CardTerminalDueOrder | null }
    | null
    | undefined,
): number {
  if (!note) return 0;
  return Math.min(
    resolveCardTerminalDue(note.order),
    Math.max(Number(note.grand_total ?? 0), 0),
  );
}
