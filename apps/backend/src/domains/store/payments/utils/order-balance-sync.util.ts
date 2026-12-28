import { Prisma, type payments_state_enum } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { colombiaToday } from 'src/common/services/official-fiscal-resolver';
import { SETTLED_PAYMENT_STATES } from '../../orders/order-flow/order-cancellation-policy.util';
import { formatMoneyEs } from '../../service-stations/station-booking-charge.util';
import { forgivenByRoute, getPaidTowardSale, returnedCharges, type getSettledOrderAmount } from '../services/payment-validator.service';
import { arAgingDaysOverdue } from '../../accounts-receivable/services/ar-aging.service';
import { COMPLETED_REFUNDS_NET_SELECT } from '../../orders/shared/refund-cancelled-lines.util';
import {
  creditMoneyCents,
  creditUnappliedAmount,
  fromCents,
  toCents,
} from './credit-payment-legs.util';

type SalePayment = Parameters<typeof creditMoneyCents>[0] &
  NonNullable<Parameters<typeof getSettledOrderAmount>[0]['payments']>[number];

/**
 * QUI-1397 — key of `payments.gateway_response`: part of an abono given back to the
 * customer that no longer pays the credit sale, because somebody chose so.
 */
const GIVEN_BACK_KEY = 'given_back_amount';

export const givenBackCents = (payment: { gateway_response?: unknown }): number =>
  toCents((payment.gateway_response as Record<string, unknown> | null | undefined)?.[GIVEN_BACK_KEY]);

/** Settled payments, without the online money left to reconcile. */
export function creditSettledCents(payments: readonly SalePayment[]): number {
  return payments
    .filter((payment) => SETTLED_PAYMENT_STATES.has(payment.state))
    .reduce(
      (sum, payment) =>
        sum +
        creditMoneyCents(payment) +
        toCents(payment.withheld_amount) -
        givenBackCents(payment),
      0,
    );
}

/** What a credit sale paid and owes in Cuentas por cobrar. */
export interface CreditReceivable {
  total_paid: number;
  remaining_balance: number;
}

interface CreditOrderBalance {
  payment_form?: string | null;
  grand_total?: unknown;
  total_paid?: unknown;
  remaining_balance?: unknown;
  /** Set by `withCreditReceivable`; `null` when the sale has no account there. */
  receivable?: CreditReceivable | null;
}

/**
 * QUI-1360 — a credit order with 0 paid and 0 pending either has no balance
 * stored yet or really owes nothing (paid, cancelled with its money returned and
 * reactivated). Its account in Cuentas por cobrar tells them apart: every screen
 * and charge reads it here before asking for the total of the sale.
 */
export async function withCreditReceivable<
  T extends CreditOrderBalance & { id: number; store_id: number },
>(
  client: Pick<Prisma.TransactionClient, 'accounts_receivable'>,
  order: T,
): Promise<T & { receivable: CreditReceivable | null }> {
  if (order.payment_form !== '2' || hasStoredBalance(order)) {
    return { ...order, receivable: null };
  }
  const rows = await client.accounts_receivable.findMany({
    where: {
      store_id: order.store_id,
      source_type: { in: ['credit_sale', 'order'] },
      source_id: order.id,
    },
    select: { paid_amount: true, balance: true },
  });
  const sum = (key: 'paid_amount' | 'balance') =>
    fromCents(rows.reduce((total, row) => total + toCents(row[key]), 0));
  return {
    ...order,
    receivable: rows.length
      ? { total_paid: sum('paid_amount'), remaining_balance: sum('balance') }
      : null,
  };
}

function hasStoredBalance(order: CreditOrderBalance): boolean {
  return toCents(order.total_paid) + toCents(order.remaining_balance) > 0;
}

/** Balance a credit sale has on record: in the order or in Cuentas por cobrar. */
function recordedBalance(order: CreditOrderBalance) {
  return hasStoredBalance(order) ? order : (order.receivable ?? null);
}

/** Credit sale whose balance on record says how much it owes, even if it is 0. */
export function tracksCreditDebt(order: CreditOrderBalance): boolean {
  return order.payment_form === '2' && recordedBalance(order) !== null;
}

/**
 * QUI-1360 — balance of a credit sale. The stored balance already counts the
 * abonos from Cuentas por cobrar; the payments only lower it when one of them
 * has not been written in the order yet.
 */
export function creditBalanceDue(
  order: { total_paid?: unknown; remaining_balance?: unknown },
  payments: readonly SalePayment[],
): number {
  const remaining = toCents(order.remaining_balance);
  const debt = toCents(order.total_paid) + remaining;
  return fromCents(Math.max(Math.min(remaining, debt - creditSettledCents(payments)), 0));
}

/**
 * What a credit order owes; its total counts only while there is no balance on
 * record. `receivable` is required: without it a real 0 reads as the total.
 */
export function creditOrderBalanceDue(
  order: CreditOrderBalance & { receivable: CreditReceivable | null },
  payments: readonly SalePayment[],
): number {
  const recorded = recordedBalance(order);
  if (recorded) return creditBalanceDue(recorded, payments);
  return fromCents(Math.max(toCents(order.grand_total) - creditSettledCents(payments), 0));
}

interface ReturnableMoney {
  payments: ReadonlyArray<{ id: number; state: string; amount: unknown }>;
  /** `interest_refund`: credit interest given back on top of `amount` (QUI-1398). */
  refunds: ReadonlyArray<{
    payment_id: number | null;
    state: string;
    amount: unknown;
    interest_refund?: unknown;
  }>;
}

const returnedOfPaymentCents = (order: ReturnableMoney, payment_id: number | null): number =>
  order.refunds
    .filter((row) => row.payment_id === payment_id && row.state === 'completed')
    .reduce((sum, row) => sum + toCents(row.amount) + toCents(row.interest_refund), 0);

/**
 * QUI-1397 — dinero de los pagos de la orden que sigue en la tienda; en cero o menos,
 * todo se devolvió. La misma cuenta si la pasarela confirma o si se cierra a mano.
 * Un pago devuelto en parte cuenta entero: lo devuelto se resta aparte. Uno devuelto
 * del todo ya no tiene dinero: cuenta lo mismo que sus reembolsos.
 */
export function moneyLeftInPaymentsCents(order: ReturnableMoney): number {
  const paid = order.payments.reduce((sum, payment) => {
    if (['succeeded', 'captured', 'partially_refunded'].includes(payment.state)) {
      return sum + toCents(payment.amount);
    }
    return payment.state === 'refunded' ? sum + returnedOfPaymentCents(order, payment.id) : sum;
  }, 0);
  return order.refunds
    .filter((row) => row.state === 'completed')
    .reduce((left, row) => left - toCents(row.amount) - toCents(row.interest_refund), paid);
}

/** ¿Sus reembolsos completados ya devolvieron todo este pago? */
export function isPaymentReturned(order: ReturnableMoney, payment_id: number | null): boolean {
  const payment = order.payments.find((row) => row.id === payment_id);
  return !!payment && returnedOfPaymentCents(order, payment_id) >= toCents(payment.amount) - 1;
}

/**
 * QUI-1361 — a refund that returns an abono of a credit sale that still owes: the
 * sale stays active («Reembolsada» takes no more abonos). `null`: any other refund.
 * `paymentReturned`: that payment was returned whole, so cancelling the sale later
 * must not return it again. QUI-1359 — the same whether the gateway confirms the
 * refund right away or a person closes it afterwards. `refund` is already completed
 * in `order.refunds`.
 */
export async function creditAbonoRefund(
  client: Parameters<typeof withCreditReceivable>[0],
  order: CreditOrderBalance & {
    id: number;
    store_id: number;
    state: string;
    payments: ReadonlyArray<SalePayment & { id: number }>;
    refunds: ReadonlyArray<{ payment_id: number | null; state: string; amount: unknown }>;
  },
  refund: { payment_id: number | null },
): Promise<{ paymentReturned: boolean } | null> {
  if (order.payment_form !== '2' || ['cancelled', 'refunded'].includes(order.state)) return null;
  const due = creditOrderBalanceDue(await withCreditReceivable(client, order), order.payments);
  if (due <= 0.01) return null;
  return { paymentReturned: isPaymentReturned(order, refund.payment_id) };
}

/**
 * A charge returned without its products is owed again: the stored balance grows
 * by what this refund gave back. Added on top of the stored one, not recomputed,
 * so what a route wrote off stays written off. Credit sales keep their own debt unless
 * the person chose what happens to the order (QUI-1397), a
 * split check is charged by account and a voided order owes nothing. `refund` is
 * already completed in `order.refunds`; the caller holds the order lock.
 */
export async function addReturnedChargeToBalance(
  tx: Prisma.TransactionClient,
  order: Omit<Parameters<typeof getPaidTowardSale>[0], 'refunds'> & {
    id: number;
    store_id?: number;
    state: string;
    grand_total: Prisma.Decimal;
    total_paid?: Prisma.Decimal | null;
    remaining_balance?: Prisma.Decimal | null;
    payment_form?: string | null;
    active_financial_split_id?: number | null;
    refunds: ReadonlyArray<
      NonNullable<Parameters<typeof getPaidTowardSale>[0]['refunds']>[number] & { id: number }
    >;
  },
  refundId: number,
): Promise<void> {
  const refund = order.refunds.find((row) => row.id === refundId);
  const isCredit = order.payment_form === '2';
  if (
    (isCredit && !refund?.order_effect) ||
    order.active_financial_split_id != null ||
    ['cancelled', 'refunded'].includes(order.state)
  ) {
    return;
  }
  const [returned] = returnedCharges({
    ...order,
    refunds: order.refunds.filter((row) => row.id === refundId),
  }).values();
  if (!returned) return;
  const returnedCents = toCents(returned);
  if (isCredit) {
    // El sobrante de un abono en línea nunca pagó la venta: no se vuelve a deber.
    const payment = order.payments?.find((row) => row.id === refund!.payment_id);
    const surplus =
      payment && returnedCents >= toCents(payment.amount)
        ? toCents(creditUnappliedAmount(payment as { gateway_response?: unknown }))
        : 0;
    await reopenCreditDebt(tx, order as Parameters<typeof reopenCreditDebt>[1], refund!.payment_id!, returnedCents - surplus);
    return;
  }
  const owedCents = Math.max(toCents(order.grand_total) - toCents(getPaidTowardSale(order)), 0);
  const remainingCents = toCents(order.remaining_balance);
  await tx.orders.update({
    where: { id: order.id },
    data: {
      total_paid: fromCents(Math.max(toCents(order.total_paid) - returnedCents, 0)),
      // Never above what is owed, and never below what was already on record.
      remaining_balance: fromCents(
        Math.max(remainingCents, Math.min(remainingCents + returnedCents, owedCents)),
      ),
      updated_at: new Date(),
    },
  });
}

const CREDIT_SOURCES = ['credit_sale', 'order'];

/** Accounts in Cuentas por cobrar of a credit sale, oldest first. */
const receivablesOf = (tx: Prisma.TransactionClient, order: { id: number; store_id: number }) =>
  tx.accounts_receivable.findMany({
    where: { store_id: order.store_id, source_type: { in: CREDIT_SOURCES }, source_id: order.id },
    select: {
      id: true, status: true, original_amount: true, paid_amount: true, balance: true,
      cancelled_amount: true, due_date: true,
    },
    orderBy: { id: 'asc' },
  });

/** A due date is a civil date kept at midnight UTC: what is due today is not overdue yet. */
const isPastDue = (due_date: Date): boolean =>
  due_date < new Date(`${colombiaToday()}T00:00:00.000Z`);

/** Cartera sorts by it, and the daily job skips an account that is already `overdue`. */
const overdueDays = (due_date: Date): number =>
  isPastDue(due_date) ? Math.max(arAgingDaysOverdue(due_date, new Date()), 0) : 0;

/** With a payment agreement, its next installment says when the account is due (`registerPayment`). */
const agreedDueDate = async (tx: Prisma.TransactionClient, receivable_id: number): Promise<Date | null> =>
  (
    await tx.agreement_installments.findFirst({
      where: { payment_agreement: { accounts_receivable_id: receivable_id }, state: { not: 'paid' } },
      orderBy: { installment_number: 'asc' },
      select: { due_date: true },
    })
  )?.due_date ?? null;

/**
 * QUI-1397 — money owed again that no installment had received: the initial payment of
 * the sale. It goes to the first unpaid one, which is where `forgiveCreditDebt` starts.
 */
async function addToInstallments(
  tx: Prisma.TransactionClient,
  order_id: number,
  cents: number,
): Promise<void> {
  const row =
    (await tx.order_installments.findFirst({
      where: { order_id, state: { in: ['pending', 'partial', 'overdue'] } },
      orderBy: { installment_number: 'asc' },
    })) ??
    (await tx.order_installments.findFirst({
      where: { order_id },
      orderBy: { installment_number: 'desc' },
    }));
  // Crédito libre: no tiene cuotas.
  if (!row) return;
  await tx.order_installments.update({
    where: { id: row.id },
    data: {
      amount: fromCents(toCents(row.amount) + cents),
      capital_amount: fromCents(toCents(row.capital_amount) + cents),
      remaining_balance: fromCents(toCents(row.remaining_balance) + cents),
      state: isPastDue(row.due_date) ? 'overdue' : toCents(row.amount_paid) > 0 ? 'partial' : 'pending',
      paid_at: null,
    },
  });
}

/**
 * QUI-1397 — the customer owes an abono again: order, Cuentas por cobrar and
 * installments say so, and that payment no longer covers that part.
 */
async function reopenCreditDebt(
  tx: Prisma.TransactionClient,
  order: CreditOrderBalance & {
    id: number;
    store_id: number;
    payments: ReadonlyArray<SalePayment & { id: number }>;
  },
  paymentId: number,
  cents: number,
): Promise<void> {
  const recorded = recordedBalance(await withCreditReceivable(tx, order));
  const paid = recorded ? toCents(recorded.total_paid) : creditSettledCents(order.payments);
  const owed = recorded
    ? toCents(recorded.remaining_balance)
    : toCents(creditOrderBalanceDue({ ...order, receivable: null }, order.payments));
  await tx.orders.update({
    where: { id: order.id },
    data: {
      total_paid: fromCents(Math.max(paid - cents, 0)),
      remaining_balance: fromCents(owed + cents),
      updated_at: new Date(),
    },
  });
  const payment = order.payments.find((row) => row.id === paymentId);
  if (payment) {
    const current = payment.gateway_response;
    await tx.payments.update({
      where: { id: paymentId },
      data: {
        gateway_response: {
          ...(current && typeof current === 'object' && !Array.isArray(current)
            ? (current as Prisma.JsonObject)
            : {}),
          [GIVEN_BACK_KEY]: fromCents(givenBackCents(payment) + cents),
        } as Prisma.InputJsonObject,
      },
    });
  }
  const installments = await tx.order_installments.findMany({
    where: { order_id: order.id, amount_paid: { gt: 0 } },
    orderBy: { installment_number: 'desc' },
  });
  let left = cents;
  for (const row of installments) {
    const part = Math.min(left, toCents(row.amount_paid));
    if (part <= 0) break;
    left -= part;
    const stillPaid = toCents(row.amount_paid) - part;
    await tx.order_installments.update({
      where: { id: row.id },
      data: {
        amount_paid: fromCents(stillPaid),
        remaining_balance: fromCents(toCents(row.remaining_balance) + part),
        state: isPastDue(row.due_date) ? 'overdue' : stillPaid > 0 ? 'partial' : 'pending',
        paid_at: null,
      },
    });
  }
  if (left > 0) await addToInstallments(tx, order.id, left);
  // La cuenta vence con la primera cuota que vuelve a deberse, o con la del acuerdo de pago.
  const next = await tx.order_installments.findFirst({
    where: { order_id: order.id, state: { in: ['pending', 'partial', 'overdue'] } },
    orderBy: { installment_number: 'asc' },
    select: { due_date: true },
  });
  left = cents;
  const receivables = (await receivablesOf(tx, order)).reverse();
  for (const [index, row] of receivables.entries()) {
    const part = Math.min(left, toCents(row.paid_amount));
    left -= part;
    // Un pago anterior a la cuenta (el de un hotel antes de cargar el saldo a crédito) no
    // figura en ella como pagado: lo que se vuelve a deber de él la hace más grande.
    const added = index === receivables.length - 1 ? left : 0;
    if (part + added <= 0) continue;
    const stillPaid = toCents(row.paid_amount) - part;
    const due_date = (await agreedDueDate(tx, row.id)) ?? next?.due_date ?? row.due_date;
    await tx.accounts_receivable.update({
      where: { id: row.id },
      data: {
        paid_amount: fromCents(stillPaid),
        balance: fromCents(toCents(row.balance) + part + added),
        ...(added > 0 ? { original_amount: fromCents(toCents(row.original_amount) + added) } : {}),
        due_date,
        // Una cuenta castigada sigue castigada: su saldo ya se llevó a gasto.
        ...(row.status === 'written_off'
          ? {}
          : {
              status: isPastDue(due_date) ? 'overdue' : stillPaid > 0 ? 'partial' : 'open',
              days_overdue: overdueDays(due_date),
            }),
        updated_at: new Date(),
      },
    });
  }
}

/**
 * QUI-1397 — a credit sale is worth less: Cuentas por cobrar and the installments
 * stop asking for that part. No money comes in, so nothing counts as paid.
 */
export async function forgiveCreditDebt(
  tx: Prisma.TransactionClient,
  order: { id: number; store_id: number },
  cents: number,
): Promise<void> {
  const installments = await tx.order_installments.findMany({
    where: { order_id: order.id, state: { in: ['pending', 'partial', 'overdue'] } },
    orderBy: { installment_number: 'asc' },
  });
  let left = cents;
  for (const row of installments) {
    const part = Math.min(left, toCents(row.remaining_balance));
    if (part <= 0) continue;
    left -= part;
    const remaining = toCents(row.remaining_balance) - part;
    await tx.order_installments.update({
      where: { id: row.id },
      data: {
        amount: fromCents(toCents(row.amount) - part),
        capital_amount: fromCents(Math.max(toCents(row.capital_amount) - part, 0)),
        remaining_balance: fromCents(remaining),
        ...(remaining === 0 ? { state: 'paid', paid_at: new Date() } : {}),
      },
    });
  }
  // Al devolver, la deuda se reabrió y la cuenta pudo quedar vencida: vence otra vez con
  // lo que falta. Si hay acuerdo de pago manda el acuerdo, como en `registerPayment`.
  const next = await tx.order_installments.findFirst({
    where: { order_id: order.id, state: { in: ['pending', 'partial', 'overdue'] } },
    orderBy: { installment_number: 'asc' },
    select: { due_date: true },
  });
  left = cents;
  for (const row of await receivablesOf(tx, order)) {
    const part = Math.min(left, toCents(row.balance));
    if (part <= 0) continue;
    left -= part;
    const balance = toCents(row.balance) - part;
    const due_date = (await agreedDueDate(tx, row.id)) ?? next?.due_date ?? row.due_date;
    const overdue = balance > 0 && isPastDue(due_date);
    await tx.accounts_receivable.update({
      where: { id: row.id },
      data: {
        cancelled_amount: fromCents(toCents(row.cancelled_amount) + part),
        balance: fromCents(balance),
        due_date,
        // Una cuenta castigada sigue castigada.
        ...(row.status === 'written_off'
          ? {}
          : {
              status:
                balance === 0 ? 'paid' : overdue ? 'overdue' : toCents(row.paid_amount) > 0 ? 'partial' : 'open',
              days_overdue: overdue ? overdueDays(due_date) : 0,
            }),
        updated_at: new Date(),
      },
    });
  }
}

/**
 * QUI-1360 — a payment confirmed by hand cannot take more than the credit sale
 * owes: Cuentas por cobrar rejects it and the order would count it anyway.
 */
export function assertWithinCreditBalance(
  order: Parameters<typeof creditOrderBalanceDue>[0],
  payments: readonly SalePayment[],
  amount: number,
): void {
  if (order.payment_form !== '2') return;
  const due = creditOrderBalanceDue(order, payments);
  if (toCents(amount) <= toCents(due) + 1) return;
  throw new VendixHttpException(
    ErrorCodes.PAYVAL_EXCEEDS_CREDIT_BALANCE,
    due > 0.01
      ? `Este pago es de ${formatMoneyEs(toCents(amount))} y a la venta a crédito solo le faltan ${formatMoneyEs(toCents(due))}. Registra ese saldo en Cuentas por cobrar.`
      : 'Esta venta a crédito ya está pagada: no queda saldo para este pago.',
    { remaining_balance: due, payment_amount: amount },
  );
}

/**
 * Abonos of a credit sale received from Cuentas por cobrar: they live only in
 * `ar_payments`. One given back when the sale was cancelled is no longer paid.
 */
async function receivableAbonosCents(
  client: Pick<Prisma.TransactionClient, 'ar_payments'>,
  order: { id: number; store_id: number },
): Promise<number> {
  const abonos = await client.ar_payments.findMany({
    where: {
      payment_id: null,
      accounts_receivable: {
        store_id: order.store_id,
        source_type: { in: ['credit_sale', 'order'] },
        source_id: order.id,
      },
      OR: [
        { refunds: { is: null } },
        { refunds: { is: { state: { in: ['failed', 'cancelled'] } } } },
      ],
    },
    select: { amount: true },
  });
  return abonos.reduce((sum, row) => sum + toCents(row.amount), 0);
}

/**
 * QUI-1383 — everything the customer paid of a credit sale: its payments, the
 * abonos from Cuentas por cobrar and the withholding of a route collection,
 * which is only in the receivable (cash + withholding on one row).
 */
export async function creditPaidAmount(
  client: Pick<Prisma.TransactionClient, 'ar_payments'>,
  order: { id: number; store_id: number; payments: ReadonlyArray<SalePayment & { id: number }> },
): Promise<number> {
  const on_route = order.payments.filter(
    (payment) =>
      SETTLED_PAYMENT_STATES.has(payment.state) &&
      (payment.gateway_response as { payment_type?: unknown } | null)?.payment_type ===
        'dispatch_route',
  );
  const mirrors = on_route.length
    ? await client.ar_payments.findMany({
        where: {
          payment_id: { in: on_route.map((payment) => payment.id) },
          accounts_receivable: { store_id: order.store_id, source_id: order.id },
        },
        select: { payment_id: true, amount: true },
      })
    : [];
  const withheld = on_route.reduce((sum, payment) => {
    const settled = mirrors
      .filter((row) => row.payment_id === payment.id)
      .reduce((total, row) => total + toCents(row.amount), 0);
    return sum + Math.max(settled - creditSettledCents([payment]) - givenBackCents(payment), 0);
  }, 0);
  return fromCents(
    creditSettledCents(order.payments) + withheld + (await receivableAbonosCents(client, order)),
  );
}

/**
 * QUI-1343 — writes `orders.total_paid` / `remaining_balance` of a table check
 * from its settled payments. Adding onto the stored `total_paid` loses whatever
 * a previous payment did not write there (gateway payments, for example) and
 * leaves a debt that does not exist. Idempotent; the caller holds the order lock.
 *
 * QUI-1360 — in a credit sale the abonos received from Cuentas por cobrar are
 * not in `payments`: they are added, and what is owed is the current debt
 * (interest and forgiven installments included), not the order total.
 *
 * `received`: the payment just settled, when the order may come from a route that
 * wrote off what it did not deliver: that part stays out (`forgivenByRoute`). Any
 * other stored balance below what is owed fell behind a total that grew
 * (shipping assigned, more products at the table) and is recomputed.
 */
export async function syncOrderBalanceFromPayments(
  tx: Prisma.TransactionClient,
  orderId: number,
  { received = 0 }: { received?: number } = {},
): Promise<number> {
  const order = await tx.orders.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      grand_total: true,
      payment_form: true,
      store_id: true,
      total_paid: true,
      remaining_balance: true,
      tip_amount: true,
      refunds: COMPLETED_REFUNDS_NET_SELECT,
    },
  });
  if (!order) return 0;
  const payments = await tx.payments.findMany({
    where: {
      order_id: orderId,
      state: { in: [...SETTLED_PAYMENT_STATES] as payments_state_enum[] },
    },
    select: {
      id: true,
      state: true,
      amount: true,
      withheld_amount: true,
      paid_at: true,
      gateway_response: true,
    },
  });
  const isCredit = order.payment_form === '2';
  let totalPaid = Math.max(getPaidTowardSale({ ...order, payments }).toNumber(), 0);
  let owed = Number(order.grand_total ?? 0);
  if (isCredit) {
    totalPaid = fromCents(
      creditSettledCents(payments) + (await receivableAbonosCents(tx, order)),
    );
    const { receivable } = await withCreditReceivable(tx, order);
    if (hasStoredBalance(order)) {
      owed = Number(order.total_paid ?? 0) + Number(order.remaining_balance ?? 0);
    } else if (receivable) {
      // Nothing pending there: what it once received may have been returned.
      const pending = receivable.remaining_balance;
      owed = pending > 0 ? pending + receivable.total_paid : 0;
    }
  }
  let remaining = Math.round(Math.max(owed - totalPaid, 0) * 100) / 100;
  if (!isCredit && received > 0) {
    // The stored balance does not count this payment yet.
    const owedBefore = new Prisma.Decimal(owed).minus(totalPaid).plus(received);
    const forgiven = await forgivenByRoute(tx, { ...order, payments }, owedBefore);
    remaining = fromCents(Math.max(toCents(remaining) - toCents(forgiven), 0));
  }
  await tx.orders.update({
    where: { id: orderId },
    data: {
      total_paid: totalPaid,
      remaining_balance: remaining,
      updated_at: new Date(),
    },
  });
  if (isCredit) {
    await payInstallments(
      tx,
      orderId,
      toCents(remaining),
      toCents(totalPaid) - toCents(order.total_paid),
    );
  }
  return totalPaid;
}

/**
 * Installments follow the order: what they still owe above the new balance is
 * paid from the first one on, never more than the money that just came in.
 */
async function payInstallments(
  tx: Prisma.TransactionClient,
  orderId: number,
  remainingCents: number,
  receivedCents: number,
): Promise<void> {
  if (receivedCents <= 0) return;
  const pending = await tx.order_installments.findMany({
    where: { order_id: orderId, state: { in: ['pending', 'partial', 'overdue'] } },
    orderBy: { installment_number: 'asc' },
  });
  const owedCents = pending.reduce((sum, row) => sum + toCents(row.remaining_balance), 0);
  let left = Math.min(owedCents - remainingCents, receivedCents);
  for (const row of pending) {
    if (left <= 0) break;
    const rowCents = toCents(row.remaining_balance);
    const applied = Math.min(left, rowCents);
    if (applied <= 0) continue;
    left -= applied;
    const settled = applied === rowCents;
    await tx.order_installments.update({
      where: { id: row.id },
      data: {
        amount_paid: fromCents(toCents(row.amount_paid) + applied),
        remaining_balance: fromCents(rowCents - applied),
        state: settled ? 'paid' : row.state === 'overdue' ? 'overdue' : 'partial',
        paid_at: settled ? new Date() : null,
      },
    });
  }
}
