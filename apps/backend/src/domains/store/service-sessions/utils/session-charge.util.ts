import { Prisma } from '@prisma/client';
import { cashMethodLabel } from '../../cash-registers/sessions/sales-by-method.util';
import { centsToAmount, toCents } from '../../service-deposits/utils/service-deposit-math';

/** Same settled states as `getSettledOrderAmount`: money that already reached the account. */
const SETTLED_PAYMENT_STATES = new Set(['succeeded', 'captured', 'partially_refunded', 'refunded']);

/** Payment row of the session account (or of its separate rental order) read for the charge summary. */
export interface ChargePaymentSource {
  id: number;
  order_id: number;
  state: string;
  amount: Prisma.Decimal | number | string;
  withheld_amount?: Prisma.Decimal | number | string | null;
  paid_at?: Date | null;
  created_at?: Date | null;
  gateway_response?: Prisma.JsonValue | null;
  store_payment_method?: {
    display_name: string | null;
    system_payment_method?: { display_name: string | null; type: string | null } | null;
  } | null;
}

/** One line of what the customer already paid (or has held as consumable deposit). */
export interface SessionChargeLine {
  payment_id: number | null;
  order_id: number | null;
  kind: 'deposit' | 'payment';
  /** "Anticipo" or "Abono". */
  label: string;
  /** How it was paid ("Efectivo", "Nequi"...); null when unknown. */
  method: string | null;
  amount: number;
  paid_at: string | null;
  /** Consumable deposit still held in the ledger: it is applied to the account when the account is charged. */
  pending: boolean;
}

export interface SessionChargeSummary {
  /** Consumption + rental: the session account plus the separate rental order, when there is one. */
  total: number;
  /** Settled on the orders (rental deposit, applied consumable deposit and partial payments). */
  paid: number;
  /** Consumable deposit received and not applied to the account yet. */
  deposit_held: number;
  /** What the cashier still collects: consumption + rental − deposit − payments, never below zero. */
  due: number;
  /** Deposit left over when it covers the whole account (refunded or credited at settlement). */
  deposit_leftover: number;
  /**
   * "Gastos de reserva": under the minimum-spend policy the deposit left over is billed on the account instead
   * of refunded (already paid by the deposit, so it never adds to `due`). 0 otherwise.
   */
  reservation_fee: number;
  lines: SessionChargeLine[];
}

export interface SessionChargeInput {
  /** When the session opened: a payment made before it is the booking deposit (QUI-1166). */
  openedAt: Date | null;
  /** Gross of the session account plus the separate rental order. */
  totalCents: number;
  /** What the orders still owe (`to_collect`): the same base the payment flow charges. */
  owedCents: number;
  payments: readonly ChargePaymentSource[];
  /** Consumable deposit balance still held (0 once settled). */
  depositHeldCents: number;
  /** Labels of how the consumable deposit was received. */
  depositMethods: readonly string[];
  /**
   * What the session account (consumption order) still owes. The deposit is applied only to that account, never
   * to the separate rental order, so it covers at most this. Defaults to `owedCents` (no separate rental order).
   */
  depositCoverableCents?: number;
  /**
   * "Gastos de reserva" of the minimum-spend policy (deposit received − consumption), billed instead of refunded.
   * Capped at the deposit left over after it pays the session account. 0 or absent otherwise.
   */
  reservationFeeCents?: number;
}

/** Label of the payment method of a payment row: the store's name, else the system name, else the type. */
export function paymentMethodLabel(payment: Pick<ChargePaymentSource, 'store_payment_method'>): string | null {
  const storeMethod = payment.store_payment_method;
  const system = storeMethod?.system_payment_method;
  return storeMethod?.display_name?.trim() || system?.display_name?.trim() || (system?.type ? cashMethodLabel(system.type) : null) || null;
}

/** A payment created by applying the consumable deposit to the account (`ServiceDepositsService.applyToOrderInTx`). */
export function isDepositApplication(payment: Pick<ChargePaymentSource, 'gateway_response'>): boolean {
  const response = payment.gateway_response;
  if (!response || typeof response !== 'object' || Array.isArray(response)) return false;
  return !!(response as Record<string, unknown>).service_deposit;
}

const paidMoment = (payment: ChargePaymentSource): Date | null => payment.paid_at ?? payment.created_at ?? null;

/**
 * QUI-1169: what the customer already paid and what is left to charge. The rental deposit lives on the
 * account as a payment made before the session opened; the consumable deposit lives in the ledger until it
 * is applied. Both count as paid, so the charge is consumption + rental − deposit − payments.
 */
export function buildSessionCharge(input: SessionChargeInput): SessionChargeSummary {
  const depositMethod = input.depositMethods.length ? input.depositMethods.join(', ') : null;
  const settled = input.payments
    .filter((payment) => SETTLED_PAYMENT_STATES.has(payment.state))
    .slice()
    .sort((a, b) => (paidMoment(a)?.getTime() ?? 0) - (paidMoment(b)?.getTime() ?? 0) || a.id - b.id);
  const lines: SessionChargeLine[] = settled.map((payment) => {
    const fromDeposit = isDepositApplication(payment);
    const moment = paidMoment(payment);
    const beforeOpening = !!input.openedAt && !!moment && moment.getTime() < input.openedAt.getTime();
    const kind = fromDeposit || beforeOpening ? 'deposit' : 'payment';
    return {
      payment_id: payment.id,
      order_id: payment.order_id,
      kind,
      label: kind === 'deposit' ? 'Anticipo' : 'Abono',
      method: fromDeposit ? depositMethod : paymentMethodLabel(payment),
      amount: centsToAmount(toCents(payment.amount) + toCents(payment.withheld_amount ?? 0)),
      paid_at: moment ? moment.toISOString() : null,
      pending: false,
    };
  });
  const heldCents = Math.max(0, input.depositHeldCents);
  if (heldCents > 0) {
    lines.push({
      payment_id: null,
      order_id: null,
      kind: 'deposit',
      label: 'Anticipo',
      method: depositMethod,
      amount: centsToAmount(heldCents),
      paid_at: null,
      pending: true,
    });
  }
  const paidCents = lines.filter((line) => !line.pending).reduce((sum, line) => sum + toCents(line.amount), 0);
  const owedCents = Math.max(0, input.owedCents);
  // The deposit only pays the session account: a separate rental order is still collected in full (QUI-1169 r1).
  const coverableCents = Math.min(owedCents, Math.max(0, input.depositCoverableCents ?? owedCents));
  const appliedCents = Math.min(heldCents, coverableCents);
  const leftoverCents = heldCents - appliedCents;
  const feeCents = Math.min(leftoverCents, Math.max(0, input.reservationFeeCents ?? 0));
  return {
    total: centsToAmount(Math.max(0, input.totalCents) + feeCents),
    paid: centsToAmount(paidCents),
    deposit_held: centsToAmount(heldCents),
    due: centsToAmount(owedCents - appliedCents),
    deposit_leftover: centsToAmount(leftoverCents - feeCents),
    reservation_fee: centsToAmount(feeCents),
    lines,
  };
}
