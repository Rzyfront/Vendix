import { Prisma, type refunds_state_enum } from '@prisma/client';
import { fromCents, toCents } from '../../payments/utils/credit-payment-legs.util';

/**
 * QUI-1398 — intereses de una venta a crédito cuando el cliente devuelve productos.
 * La persona decide, en cada devolución, qué pasa con los que todavía debe y con los
 * que ya pagó. Todo en centavos.
 *
 * El dinero del cliente paga primero la venta y después los intereses: es la misma
 * regla del tope de un reembolso, así lo que se devuelve por productos y lo que se
 * devuelve por intereses nunca suman más de lo que pagó.
 */
export const INTEREST_OWED_ANSWERS = ['forgive', 'keep'] as const;
export const INTEREST_PAID_ANSWERS = ['refund', 'keep'] as const;
export type InterestOwedAnswer = (typeof INTEREST_OWED_ANSWERS)[number];
export type InterestPaidAnswer = (typeof INTEREST_PAID_ANSWERS)[number];

export interface InterestAnswers {
  interest_owed?: InterestOwedAnswer | null;
  interest_paid?: InterestPaidAnswer | null;
}

/** Lo que ya se decidió en las devoluciones de la orden. */
export interface DecidedInterest {
  forgiven: number;
  kept_owed: number;
  refunded: number;
  kept_paid: number;
}

export interface CreditInterest extends DecidedInterest {
  /** Lo que se pactó al vender. */
  agreed: number;
  /** Lo que el cliente debe hoy, venta e intereses. */
  balance: number;
  /** Lo que ha pagado por encima del valor de la venta. */
  paid_beyond_sale: number;
}

/** Intereses por los que todavía nadie ha decidido. */
export function openInterest(state: CreditInterest): { owed: number; paid: number } {
  const undecided = Math.max(
    state.agreed - state.forgiven - state.kept_owed - state.refunded - state.kept_paid,
    0,
  );
  // Los que ya se decidió que siga debiendo están en el saldo, pero no se vuelven a preguntar.
  const owed = Math.min(Math.max(state.balance - state.kept_owed, 0), undecided);
  const paid = Math.min(
    undecided - owed,
    Math.max(state.paid_beyond_sale - state.refunded - state.kept_paid, 0),
  );
  return { owed, paid };
}

export interface InterestSlice {
  /** Valor de lo que se devuelve ahora. */
  value: number;
  /** Valor de lo que faltaba por devolver, con lo de ahora. */
  left: number;
  /** Con esta devolución ya no queda ningún producto por devolver. */
  is_last: boolean;
}

/**
 * La parte de los intereses de lo que se devuelve. Se reparte sobre lo que falta por
 * decidir y no sobre el total: la última devolución se lleva el resto exacto, así
 * varias parciales suman el total y nunca pasan de lo que hay.
 */
export function interestOfReturn(
  state: CreditInterest,
  slice: InterestSlice,
): { owed: number; paid: number } {
  const open = openInterest(state);
  if (slice.is_last) return open;
  if (slice.value <= 0 || slice.left <= 0) return { owed: 0, paid: 0 };
  const share = (cents: number) =>
    Math.min(Math.round((cents * Math.min(slice.value, slice.left)) / slice.left), cents);
  return { owed: share(open.owed), paid: share(open.paid) };
}

/** Lo que hacen las respuestas con esa parte. Sin respuesta, nada se decide. */
export function decideInterest(
  part: { owed: number; paid: number },
  answers: InterestAnswers,
): DecidedInterest {
  return {
    forgiven: answers.interest_owed === 'forgive' ? part.owed : 0,
    kept_owed: answers.interest_owed === 'keep' ? part.owed : 0,
    refunded: answers.interest_paid === 'refund' ? part.paid : 0,
    kept_paid: answers.interest_paid === 'keep' ? part.paid : 0,
  };
}

/** Cómo queda la venta después de aplicarlo. */
export function afterInterestDecision(
  state: CreditInterest,
  decided: DecidedInterest,
): CreditInterest {
  return {
    ...state,
    balance: Math.max(state.balance - decided.forgiven, 0),
    forgiven: state.forgiven + decided.forgiven,
    kept_owed: state.kept_owed + decided.kept_owed,
    refunded: state.refunded + decided.refunded,
    kept_paid: state.kept_paid + decided.kept_paid,
  };
}

/** Columnas de `refunds` con la decisión de cada devolución. */
export const REFUND_INTEREST_SELECT = {
  interest_refund: true,
  interest_forgiven: true,
  interest_kept_owed: true,
  interest_kept_paid: true,
} as const;

export interface RefundInterestRow {
  state?: refunds_state_enum | string | null;
  interest_refund?: unknown;
  interest_forgiven?: unknown;
  interest_kept_owed?: unknown;
  interest_kept_paid?: unknown;
}

export function decidedInterestOf(rows: readonly RefundInterestRow[]): DecidedInterest {
  const sum = (key: Exclude<keyof RefundInterestRow, 'state'>) =>
    rows.reduce((total, row) => total + toCents(row[key]), 0);
  return {
    forgiven: sum('interest_forgiven'),
    kept_owed: sum('interest_kept_owed'),
    refunded: sum('interest_refund'),
    kept_paid: sum('interest_kept_paid'),
  };
}

const VOID_REFUND_STATES = ['failed', 'cancelled'] as const;

/** Devoluciones en las que se decidió que el cliente siga debiendo intereses. */
export const INTEREST_KEPT_OWED_WHERE = {
  interest_kept_owed: { gt: 0 },
  state: { notIn: [...VOID_REFUND_STATES] },
} satisfies Prisma.refundsWhereInput;

/** Lo mismo que `keepsOwingInterest`, con la orden y sus `refunds` ya leídos. */
export const owesKeptInterest = (order: {
  payment_form?: string | null;
  refunds?: readonly RefundInterestRow[] | null;
}): boolean =>
  order.payment_form === '2' &&
  (order.refunds ?? []).some(
    (row) =>
      !(VOID_REFUND_STATES as readonly string[]).includes(row.state ?? '') &&
      toCents(row.interest_kept_owed) > 0,
  );

/** ¿Alguna devolución de la orden dejó al cliente debiendo intereses? */
export async function keepsOwingInterest(
  tx: Pick<Prisma.TransactionClient, 'refunds'>,
  order_id: number,
): Promise<boolean> {
  const row = await tx.refunds.findFirst({
    where: { order_id, ...INTEREST_KEPT_OWED_WHERE },
    select: { id: true },
  });
  return row !== null;
}

/** Intereses devueltos en dinero: van aparte de `refunds.amount`, que es solo venta. */
export const interestRefundCents = (row: { interest_refund?: unknown }): number =>
  toCents(row.interest_refund);

/**
 * Intereses pactados. En cuotas los dice el plan. El crédito libre no tiene cuotas: es
 * lo que la deuda total pasa del valor de la venta, sin pasar de lo que da la tasa
 * («Modificar» cambia el total de la orden sin tocar el crédito).
 */
export function agreedInterestCents(input: {
  total_with_interest: unknown;
  interest_rate: unknown;
  /** Valor de la venta, con lo que ya salió de ella por devoluciones. */
  sale_cents: number;
  forgiven: number;
  installments: ReadonlyArray<{ interest_amount: unknown }>;
}): number {
  if (input.installments.length > 0) {
    return (
      input.installments.reduce((sum, row) => sum + toCents(row.interest_amount), 0) +
      input.forgiven
    );
  }
  const rate = Number(input.interest_rate ?? 0);
  if (input.total_with_interest == null || !(rate > 0)) return 0;
  const total = toCents(input.total_with_interest) + input.forgiven;
  // La orden guarda la tasa con cuatro decimales; al vender se cobró con la completa.
  const most = Math.ceil(input.sale_cents * (rate + 0.00005)) + 1;
  return Math.min(Math.max(total - input.sale_cents, 0), most);
}

interface InstallmentRow {
  id: number;
  installment_number: number;
  state: string;
  amount: unknown;
  capital_amount: unknown;
  interest_amount: unknown;
  amount_paid: unknown;
  remaining_balance: unknown;
}

export interface InstallmentChange {
  id: number;
  amount: number;
  capital_amount: number;
  interest_amount: number;
  remaining_balance: number;
  /** Ya no le falta nada. */
  settled: boolean;
}

/**
 * Quita intereses del plan: baja lo que falta desde la última cuota. Si a esa cuota no
 * le alcanza el interés, cambia capital por el interés de otra: el capital del plan no
 * se mueve y sus intereses bajan justo lo quitado.
 */
export function planInterestForgiveness(
  rows: readonly InstallmentRow[],
  cents: number,
): InstallmentChange[] {
  const plan = [...rows]
    .sort((a, b) => b.installment_number - a.installment_number)
    .map((row) => ({
      row,
      off: 0,
      remaining: toCents(row.remaining_balance),
      interest: toCents(row.interest_amount),
      amount: toCents(row.amount),
    }));
  let left = cents;
  for (const item of plan) {
    if (!['pending', 'partial', 'overdue'].includes(item.row.state)) continue;
    item.off = Math.min(left, Math.max(item.remaining, 0));
    left -= item.off;
  }
  let interest_left = cents - left;
  // Primero sale el interés de las cuotas que bajan; lo que falte, de las demás.
  const taken = plan.map((item) => {
    const part = Math.min(item.off, item.interest, interest_left);
    interest_left -= part;
    return part;
  });
  plan.forEach((item, index) => {
    const extra = Math.min(item.interest - taken[index], interest_left);
    taken[index] += extra;
    interest_left -= extra;
  });
  return plan.flatMap((item, index) => {
    if (item.off === 0 && taken[index] === 0) return [];
    const amount = item.amount - item.off;
    const interest = item.interest - taken[index];
    return [{
      id: item.row.id,
      amount: fromCents(amount),
      interest_amount: fromCents(interest),
      capital_amount: fromCents(amount - interest),
      remaining_balance: fromCents(item.remaining - item.off),
      settled: item.off > 0 && item.off === item.remaining,
    }];
  });
}

const CREDIT_SOURCES = ['credit_sale', 'order'];

/**
 * El cliente deja de deber esos intereses: orden, cuotas y Cartera, en la transacción
 * de la devolución y con la orden bloqueada. No entra dinero: nada cuenta como pagado.
 */
export async function forgiveCreditInterest(
  tx: Prisma.TransactionClient,
  order: { id: number; store_id: number },
  cents: number,
): Promise<void> {
  if (cents <= 0) return;
  const current = await tx.orders.findUniqueOrThrow({
    where: { id: order.id },
    select: { remaining_balance: true, total_with_interest: true },
  });
  await tx.orders.update({
    where: { id: order.id },
    data: {
      remaining_balance: fromCents(Math.max(toCents(current.remaining_balance) - cents, 0)),
      ...(current.total_with_interest != null
        ? { total_with_interest: fromCents(Math.max(toCents(current.total_with_interest) - cents, 0)) }
        : {}),
      updated_at: new Date(),
    },
  });
  const installments = await tx.order_installments.findMany({
    where: { order_id: order.id, state: { not: 'cancelled' } },
  });
  for (const change of planInterestForgiveness(installments, cents)) {
    const { id, settled, ...data } = change;
    const paid = toCents(installments.find((row) => row.id === id)?.amount_paid) > 0;
    await tx.order_installments.update({
      where: { id },
      data: { ...data, ...(settled ? { state: paid ? 'paid' : 'cancelled' } : {}) },
    });
  }
  // Baja desde la última cuota: la próxima que vence, y con ella la cuenta, no cambia.
  let left = cents;
  const receivables = await tx.accounts_receivable.findMany({
    where: {
      store_id: order.store_id,
      source_type: { in: CREDIT_SOURCES },
      source_id: order.id,
      status: { in: ['open', 'partial', 'overdue'] },
    },
    orderBy: { id: 'asc' },
  });
  for (const row of receivables) {
    const part = Math.min(left, toCents(row.balance));
    if (part <= 0) continue;
    left -= part;
    const settled = part === toCents(row.balance);
    const paid = toCents(row.paid_amount) > 0;
    await tx.accounts_receivable.update({
      where: { id: row.id },
      data: {
        cancelled_amount: fromCents(toCents(row.cancelled_amount) + part),
        balance: fromCents(toCents(row.balance) - part),
        ...(settled ? { status: paid ? 'paid' : 'cancelled' } : {}),
        ...(settled && !paid
          ? { cancelled_at: new Date(), cancellation_reason: 'Intereses quitados en una devolución' }
          : {}),
        updated_at: new Date(),
      },
    });
  }
}
