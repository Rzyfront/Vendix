import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { WalletService } from '../wallet/wallet.service';
import { WalletBalanceService } from '../wallet/services/wallet-balance.service';
import { MovementsService, SERVICE_DEPOSIT_MOVEMENT_SOURCE } from '../cash-registers/movements/movements.service';
import { OrderHistoryService } from '../orders/order-history/order-history.service';
import { resolvePaymentReceivedSaleFields } from '../payments/utils/payment-sale-share.util';
import { getSettledOrderAmount } from '../payments/services/payment-validator.service';
import {
  bankAccountAvailableInStoreWhere,
  collectBankTransferAccountIds,
  hasLegacyBankTransferAccount,
  isBankAccountAvailableInStore,
} from '@common/helpers/bank-account-availability.helper';
import type {
  PaymentReceivedEventOrder,
  PaymentReceivedEventPaymentInput,
} from '../payments/utils/payment-received-event.util';
import {
  applicableCents,
  centsToAmount,
  depositBalance,
  toCents,
  DEPOSIT_NOT_IN_PERSON_METHODS,
  NOT_IN_PERSON_DEPOSIT_MESSAGE,
  ServiceDepositRow,
  ServiceDepositTotals,
} from './utils/service-deposit-math';

type Tx = Prisma.TransactionClient;

import { isDepositAdvancePayment } from './deposit-advance-payment.util';
import { isOrderLineCartItemId } from '../reservations/order-line-cart-item.util';
export { isDepositAdvancePayment };

/** Orders that can still hold the deposit as a payment of the account (open, not billed nor cancelled). */
const ACCOUNT_ORDER_STATES: string[] = ['draft', 'created', 'pending_payment', 'processing'];

/** QUI-1284: what tells who collected a received deposit. */
const DEPOSIT_COLLECTOR_SELECT = {
  created_by_user_id: true,
  payment_request_id: true,
  payment_request: { select: { confirmed_by_user_id: true } },
} satisfies Prisma.service_depositsSelect;

/**
 * A deposit asked through a payment link was created by whoever opened the link, who
 * collected nothing: it belongs to the person who confirmed the transfer, or to nobody
 * when the customer paid online.
 */
function depositCollectorId(
  row: Prisma.service_depositsGetPayload<{ select: typeof DEPOSIT_COLLECTOR_SELECT }>,
): number | null {
  return row.payment_request_id != null
    ? (row.payment_request?.confirmed_by_user_id ?? null)
    : (row.created_by_user_id ?? null);
}

/** Payload of `service_deposit.received` (booked DR cash/bank, CR 2805). */
export interface ServiceDepositReceivedEvent {
  store_id: number;
  organization_id?: number;
  deposit_id: number;
  amount: number;
  payment_method_type: string;
  customer_id: number;
  booking_id: number | null;
  session_id: number | null;
  user_id: number | null;
  /** QUI-1159/1195: destination bank account of a transfer deposit (received only); additive. */
  bank_account_id?: number | null;
  /**
   * `prepay_reclassification`: a payment the customer already made on the
   * booking order, taken back as a deposit on a late cancel or a no-show.
   * Accounting books it like any receipt; the customer is not told about a
   * new payment. Absent on a real receipt; additive.
   */
  origin?: 'prepay_reclassification';
}

/** Payload of `service_deposit.refunded` (booked DR 2805, CR cash/bank). */
export type ServiceDepositRefundedEvent = ServiceDepositReceivedEvent;

/**
 * What the caller needs to emit `payment.received` after commit, through
 * `buildPaymentReceivedEvents` (`accounting_method: 'wallet'` books DR 2805).
 */
export interface ServiceDepositPaymentReceived {
  payment_id: number;
  amount: number;
  currency: string;
  accounting_method: 'wallet';
  order: PaymentReceivedEventOrder;
  payment: PaymentReceivedEventPaymentInput;
}

export interface ReceiveDepositInput {
  store_id: number;
  customer_id: number | null | undefined;
  booking_id?: number | null;
  session_id?: number | null;
  amount: number;
  /** Canonical method type: cash, bank_transfer, card, wompi... */
  method: string;
  store_payment_method_id?: number | null;
  /**
   * QUI-1195: destination account of a transfer. Validated like a POS payment (exists, active, belongs to the
   * store); required when `method` is `bank_transfer` and the store has accounts, unless the caller replays
   * money that was already received elsewhere (`skip_bank_account_check`).
   */
  bank_account_id?: number | null;
  /** Internal replays (a cancelled prepay returning to the ledger) have no account to choose. */
  skip_bank_account_check?: boolean;
  /**
   * D3: the deposit is collected in person. Checked against the RESOLVED method type (the one of
   * `store_payment_method_id`, not the raw `method`): a gateway, link or cash-on-delivery method is rejected.
   */
  in_person_only?: boolean;
  /**
   * Default true: a deposit of a target with an open order becomes a payment of it. False keeps it as ledger
   * only (a booking born in a POS sale: the sale must not be paid with the station deposit).
   */
  attach_to_order?: boolean;
  request_id: string;
  user_id: number | null;
}

export interface CreatePendingDepositInput {
  store_id: number;
  customer_id: number | null | undefined;
  booking_id?: number | null;
  session_id?: number | null;
  amount: number;
  method: string;
  store_payment_method_id?: number | null;
  payment_request_id: number;
  request_id: string;
  user_id: number | null;
}

export type CompletePendingReason = 'not_found' | 'already_completed' | 'cancelled';

export interface ApplyDepositInput {
  store_id: number;
  order_id: number;
  booking_id?: number | null;
  session_id?: number | null;
  user_id: number | null;
  /** Throw instead of returning `applied: false` when nothing can be applied. */
  strict?: boolean;
}

export interface MoveDepositInput {
  store_id: number;
  customer_id: number;
  booking_id?: number | null;
  session_id?: number | null;
  /** Defaults to the whole balance. */
  amount?: number;
  request_id: string;
  user_id: number | null;
}

export interface RefundDepositInput extends MoveDepositInput {
  /** How the money leaves: cash, bank_transfer, card... */
  method: string;
  store_payment_method_id?: number | null;
  /** Transfer refunds: bank the money leaves from. Default: the account of the newest transfer deposit of the target. */
  bank_account_id?: number | null;
}

export interface DepositBalance {
  received: number;
  applied: number;
  refunded: number;
  released: number;
  balance: number;
}

const toBalance = (totals: ServiceDepositTotals): DepositBalance => ({
  received: centsToAmount(totals.received_cents),
  applied: centsToAmount(totals.applied_cents),
  refunded: centsToAmount(totals.refunded_cents),
  released: centsToAmount(totals.released_cents),
  balance: centsToAmount(totals.balance_cents),
});

/**
 * Consumable deposit of a station (cavas, canchas, fincas de día): a ledger
 * (`service_deposits`) tied to a booking or a station session. The money lives
 * in the customer's wallet (PUC 2805, customer advances); the ledger says how
 * much of it belongs to the deposit. Every `*InTx` method runs inside the
 * caller's transaction and returns the event to announce AFTER commit.
 *
 * Modeled on the lodging deposits (`LodgingDepositsService`) and the folio
 * `applyDeposit`.
 */
@Injectable()
export class ServiceDepositsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly wallets: WalletService,
    private readonly walletBalance: WalletBalanceService,
    private readonly movements: MovementsService,
    private readonly orderHistory: OrderHistoryService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  // ------------------------------------------------------------------ read

  /** Ledger balance of a booking and/or session (completed rows only). */
  async balanceOf(target: { bookingId?: number | null; sessionId?: number | null }): Promise<DepositBalance> {
    const store_id = this.requireStoreId();
    return this.balanceOfIn(this.prisma, store_id, target);
  }

  /** Same as `balanceOf`, inside the caller's transaction. */
  async balanceOfInTx(
    tx: Tx,
    target: { bookingId?: number | null; sessionId?: number | null; store_id: number },
  ): Promise<DepositBalance> {
    return this.balanceOfIn(tx, target.store_id, target);
  }

  /** The deposits of a booking now belong to its session too (arrival). */
  async linkBookingToSessionInTx(tx: Tx, bookingId: number, sessionId: number, store_id?: number): Promise<number> {
    const store = store_id ?? this.requireStoreId();
    const result = await tx.service_deposits.updateMany({
      where: { store_id: store, booking_id: bookingId, session_id: null },
      data: { session_id: sessionId, updated_at: new Date() },
    });
    return result.count;
  }

  // --------------------------------------------------------------- receive

  /**
   * An idempotency key belongs to ONE booking (or session). A retry of the same
   * target passes; a key already used by another target is a stale form and is
   * rejected before any money or payment request is created (M-2a).
   */
  async assertRequestFreeInTx(
    tx: Tx,
    input: { store_id: number; request_id: string; booking_id?: number | null; session_id?: number | null },
  ): Promise<void> {
    const existing = await tx.service_deposits.findFirst({
      where: { store_id: input.store_id, request_id: input.request_id },
      select: { id: true, booking_id: true, session_id: true },
    });
    if (existing) this.assertSameTarget(existing, input);
  }

  private assertSameTarget(
    existing: { booking_id: number | null; session_id: number | null },
    input: { booking_id?: number | null; session_id?: number | null },
  ): void {
    const same =
      input.booking_id != null
        ? existing.booking_id === input.booking_id
        : input.session_id != null
          ? existing.session_id === input.session_id
          : true;
    if (!same) {
      throw new VendixHttpException(
        ErrorCodes.SERVICE_DEPOSIT_004,
        'Este anticipo ya quedó registrado en otra reserva. Vuelve a abrir el formulario para registrar uno nuevo.',
      );
    }
  }

  /** One completed `received` row and its wallet credit. Idempotent by `request_id`. */
  async receiveInTx(
    tx: Tx,
    rawInput: ReceiveDepositInput,
  ): Promise<{ created: boolean; deposit: { id: number }; event: ServiceDepositReceivedEvent | null }> {
    let input = rawInput;
    const duplicate = await tx.service_deposits.findFirst({
      where: { store_id: input.store_id, request_id: input.request_id },
      select: { id: true, booking_id: true, session_id: true },
    });
    if (duplicate) {
      this.assertSameTarget(duplicate, input);
      return { created: false, deposit: { id: duplicate.id }, event: null };
    }

    const customer_id = this.assertCustomer(input.customer_id);
    this.assertTarget(input);
    const cents = this.assertAmount(input.amount);
    const amount = centsToAmount(cents);
    // The store payment method is the source of truth: `method` becomes its canonical type (a client may omit it).
    input = { ...input, method: await this.resolveStorePaymentMethodTypeInTx(tx, input) };
    if (input.in_person_only && DEPOSIT_NOT_IN_PERSON_METHODS.includes(input.method)) {
      throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_014, NOT_IN_PERSON_DEPOSIT_MESSAGE);
    }
    const bank_account_id = await this.resolveBankAccountInTx(tx, input);
    // Paquete estaciones (cierre): a new deposit is a payment of the account from the moment it is received.
    if (await this.onOrderModeOf(tx, input.store_id, input)) {
      const deposit = await tx.service_deposits.create({
        data: {
          store_id: input.store_id,
          booking_id: input.booking_id ?? null,
          session_id: input.session_id ?? null,
          customer_id,
          kind: 'received',
          status: 'completed',
          amount,
          method: input.method,
          store_payment_method_id: input.store_payment_method_id ?? null,
          bank_account_id,
          request_id: input.request_id,
          created_by_user_id: input.user_id,
          on_order: true,
        },
        select: { id: true },
      });
      await this.recordCash(tx, 'in', input.user_id, {
        store_id: input.store_id,
        amount,
        method: input.method,
        deposit_id: deposit.id,
        reference: this.describe('Anticipo', input),
      });
      if (input.attach_to_order !== false) await this.attachToTargetOrderInTx(tx, input.store_id, input, input.user_id);
      return {
        created: true,
        deposit,
        event: this.eventOf(input.store_id, deposit.id, amount, input.method, customer_id, input, input.user_id, bank_account_id),
      };
    }
    const wallet = await this.wallets.getOrCreateWallet(customer_id);

    const credit = await this.walletBalance.creditInTransaction(tx, wallet.id, amount, {
      reference_type: 'service_deposit',
      reference_id: input.booking_id ?? input.session_id ?? undefined,
      description: this.describe('Anticipo', input),
      created_by: input.user_id ?? undefined,
    });
    const deposit = await tx.service_deposits.create({
      data: {
        store_id: input.store_id,
        booking_id: input.booking_id ?? null,
        session_id: input.session_id ?? null,
        customer_id,
        kind: 'received',
        status: 'completed',
        amount,
        method: input.method,
        store_payment_method_id: input.store_payment_method_id ?? null,
        bank_account_id,
        wallet_transaction_id: credit.transaction.id,
        request_id: input.request_id,
        created_by_user_id: input.user_id,
      },
      select: { id: true },
    });
    await this.recordCash(tx, 'in', input.user_id, {
      store_id: input.store_id,
      amount,
      method: input.method,
      deposit_id: deposit.id,
      reference: this.describe('Anticipo', input),
    });
    return {
      created: true,
      deposit,
      event: this.eventOf(input.store_id, deposit.id, amount, input.method, customer_id, input, input.user_id, bank_account_id),
    };
  }

  /** A deposit waiting for a payment request (Wompi / transfer). Not money yet. */
  async createPendingInTx(
    tx: Tx,
    input: CreatePendingDepositInput,
  ): Promise<{ created: boolean; deposit: { id: number } }> {
    const duplicate = await tx.service_deposits.findFirst({
      where: { store_id: input.store_id, request_id: input.request_id },
      select: { id: true, booking_id: true, session_id: true },
    });
    if (duplicate) {
      this.assertSameTarget(duplicate, input);
      return { created: false, deposit: { id: duplicate.id } };
    }

    const customer_id = this.assertCustomer(input.customer_id);
    this.assertTarget(input);
    const amount = centsToAmount(this.assertAmount(input.amount));
    const deposit = await tx.service_deposits.create({
      data: {
        store_id: input.store_id,
        booking_id: input.booking_id ?? null,
        session_id: input.session_id ?? null,
        customer_id,
        kind: 'received',
        status: 'pending',
        amount,
        method: input.method,
        store_payment_method_id: input.store_payment_method_id ?? null,
        payment_request_id: input.payment_request_id,
        request_id: input.request_id,
        created_by_user_id: input.user_id,
        on_order: await this.onOrderModeOf(tx, input.store_id, input),
      },
      select: { id: true },
    });
    return { created: true, deposit };
  }

  /**
   * Claim a pending deposit (idempotent `updateMany` pending -> completed) and
   * credit the wallet. A repeated webhook finds it already completed.
   */
  async completePendingInTx(
    tx: Tx,
    target: { deposit_id?: number; payment_request_id?: number; store_id?: number; user_id?: number | null },
  ): Promise<{ claimed: boolean; reason?: CompletePendingReason; event: ServiceDepositReceivedEvent | null }> {
    const store_id = target.store_id ?? this.requireStoreId();
    const where: Prisma.service_depositsWhereInput = { store_id, kind: 'received' };
    if (target.deposit_id != null) where.id = target.deposit_id;
    else if (target.payment_request_id != null) where.payment_request_id = target.payment_request_id;
    else throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_003);

    const row = await tx.service_deposits.findFirst({
      where,
      select: {
        id: true,
        status: true,
        amount: true,
        method: true,
        customer_id: true,
        booking_id: true,
        session_id: true,
        on_order: true,
      },
    });
    if (!row) return { claimed: false, reason: 'not_found', event: null };
    if (row.status === 'completed') return { claimed: false, reason: 'already_completed', event: null };
    if (row.status === 'cancelled') return { claimed: false, reason: 'cancelled', event: null };

    const claimed = await tx.service_deposits.updateMany({
      where: { id: row.id, status: 'pending' },
      data: { status: 'completed', updated_at: new Date() },
    });
    if (claimed.count !== 1) return { claimed: false, reason: 'already_completed', event: null };

    const amount = Number(row.amount);
    const method = row.method ?? 'wompi';
    if (row.on_order) {
      await this.recordCash(tx, 'in', target.user_id ?? null, {
        store_id,
        amount,
        method,
        deposit_id: row.id,
        reference: this.describe('Anticipo', row),
      });
      await this.attachToTargetOrderInTx(tx, store_id, row, target.user_id ?? null);
      return {
        claimed: true,
        event: this.eventOf(store_id, row.id, amount, method, row.customer_id, row, target.user_id ?? null),
      };
    }
    const wallet = await this.wallets.getOrCreateWallet(row.customer_id);
    const credit = await this.walletBalance.creditInTransaction(tx, wallet.id, amount, {
      reference_type: 'service_deposit',
      reference_id: row.booking_id ?? row.session_id ?? undefined,
      description: this.describe('Anticipo', row, ` (${method})`),
      created_by: target.user_id ?? undefined,
    });
    await tx.service_deposits.update({
      where: { id: row.id },
      data: { wallet_transaction_id: credit.transaction.id },
    });
    await this.recordCash(tx, 'in', target.user_id ?? null, {
      store_id,
      amount,
      method,
      deposit_id: row.id,
      reference: this.describe('Anticipo', row),
    });
    return {
      claimed: true,
      event: this.eventOf(store_id, row.id, amount, method, row.customer_id, row, target.user_id ?? null),
    };
  }

  // ----------------------------------------------------------------- apply

  /**
   * Apply the deposit to an order: amount = min(deposit balance, order
   * remaining, wallet available), in cents. A succeeded wallet payment, the
   * wallet debit, an `applied` row and the order paid totals, in one go. The
   * caller emits `payment.received` after commit (no accounting here: the
   * money already sits in 2805 and `payment.received` with the wallet method
   * drains it).
   */
  async applyToOrderInTx(
    tx: Tx,
    input: ApplyDepositInput,
  ): Promise<{
    applied: boolean;
    amount: number;
    payment_id: number | null;
    deposit_id: number | null;
    payment_received: ServiceDepositPaymentReceived | null;
    /** Every `payment.received` to emit after commit (a deposit on the order may span several payments). */
    payments_received: ServiceDepositPaymentReceived[];
  }> {
    this.assertTarget(input);
    if (await this.hasOnOrderRows(tx, input.store_id, input)) return this.recognizeOnOrderInTx(tx, input);
    const nothing = { applied: false, amount: 0, payment_id: null, deposit_id: null, payment_received: null, payments_received: [] };
    const locked: Array<{ id: number }> = await tx.$queryRaw`
      SELECT id FROM orders WHERE id = ${input.order_id} AND store_id = ${input.store_id} FOR UPDATE
    `;
    if (!locked.length) throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_005);
    const order = await tx.orders.findUnique({
      where: { id: input.order_id },
      include: { payments: { select: { amount: true, withheld_amount: true, state: true } } },
    });
    if (!order || order.store_id !== input.store_id) throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_005);
    if (!order.customer_id) throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_002);

    const held = await this.balanceOfIn(tx, input.store_id, input);
    const settledCents = toCents(getSettledOrderAmount(order));
    const remainingCents = toCents(order.grand_total) - settledCents;
    const wallet = await tx.wallets.findFirst({
      where: { store_id: input.store_id, customer_id: order.customer_id },
      select: { id: true, balance: true, held_balance: true },
    });
    const availableCents = wallet ? toCents(wallet.balance) - toCents(wallet.held_balance) : 0;
    const cents = applicableCents({
      balance_cents: toCents(held.balance),
      remaining_cents: remainingCents,
      available_cents: availableCents,
    });
    if (!wallet || cents <= 0) {
      if (!input.strict) return nothing;
      if (toCents(held.balance) <= 0) throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_004);
      if (remainingCents <= 0) throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_005);
      throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_006);
    }

    const amount = centsToAmount(cents);
    const now = new Date();
    const appliedCount = await tx.service_deposits.findMany({
      where: this.targetWhere(input.store_id, input, { kind: 'applied' }),
      select: { id: true },
    });
    // QUI-1284: applying the deposit is not collecting it. Who collected it is who received it.
    const lastReceived = await tx.service_deposits.findFirst({
      where: this.targetWhere(input.store_id, input, { kind: 'received', status: 'completed' }),
      orderBy: { id: 'desc' },
      select: DEPOSIT_COLLECTOR_SELECT,
    });
    const collectorId = lastReceived ? depositCollectorId(lastReceived) : null;
    const ref = input.session_id ?? input.booking_id;
    const currency = order.currency ?? 'COP';
    const payment = await tx.payments.create({
      data: {
        order_id: order.id,
        customer_id: order.customer_id,
        amount,
        currency,
        state: 'succeeded',
        paid_at: now,
        // `payments.transaction_id` is unique table-wide and booking/session ids come from separate sequences,
        // so a booking-only apply (no-show retain) gets its own prefix. Still deterministic per logical payment.
        collected_by_user_id: collectorId,
        transaction_id: `${input.session_id ? 'SVC' : 'RSV'}-${ref}-DEPOSIT-${appliedCount.length + 1}`,
        gateway_response: {
          service_deposit: {
            booking_id: input.booking_id ?? null,
            session_id: input.session_id ?? null,
            created_by_user_id: input.user_id,
            accounting: 'customer_advance',
            source: 'deposit',
            ...(lastReceived && collectorId == null ? { collected_online: true } : {}),
          },
        },
        updated_at: now,
      },
    });
    const debit = await this.walletBalance.debitInTransaction(tx, wallet.id, amount, {
      reference_type: 'service_deposit',
      reference_id: ref ?? undefined,
      description: `Anticipo aplicado a la cuenta ${order.order_number}`,
      created_by: input.user_id ?? undefined,
      expected_store_id: input.store_id,
      expected_customer_id: order.customer_id,
    });
    const deposit = await tx.service_deposits.create({
      data: {
        store_id: input.store_id,
        booking_id: input.booking_id ?? null,
        session_id: input.session_id ?? null,
        customer_id: order.customer_id,
        kind: 'applied',
        status: 'completed',
        amount,
        wallet_transaction_id: debit.transaction.id,
        payment_id: payment.id,
        request_id: `apply:${payment.id}`,
        created_by_user_id: input.user_id,
      },
      select: { id: true },
    });
    await tx.orders.update({
      where: { id: order.id },
      data: {
        total_paid: { increment: amount },
        remaining_balance: new Prisma.Decimal(Math.max(0, remainingCents - cents)).div(100),
        updated_at: now,
      },
    });
    await this.orderHistory.record(tx, {
      orderId: order.id,
      storeId: input.store_id,
      type: 'payment_registered',
      paymentId: payment.id,
      amount,
    });

    // A partial application must carry ITS share of the sale: with the whole order totals the
    // entry (DR partial amount, CR full sale) never balances and is dropped silently (H-1).
    const sale_share = await resolvePaymentReceivedSaleFields(tx, {
      order_id: order.id,
      payment_id: payment.id,
      amount,
    });
    const payment_received = this.paymentReceivedOf(order, payment.id, amount, currency, sale_share);
    return {
      applied: true,
      amount,
      payment_id: payment.id,
      deposit_id: deposit.id,
      payment_received,
      payments_received: [payment_received],
    };
  }

  private paymentReceivedOf(
    order: { id: number; order_number: string; store_id: number; customer_id: number | null; subtotal_amount: Prisma.Decimal; tip_amount: Prisma.Decimal | null },
    payment_id: number,
    amount: number,
    currency: string,
    sale_share: PaymentReceivedEventPaymentInput['sale_share'],
  ): ServiceDepositPaymentReceived {
    return {
      payment_id,
      amount,
      currency,
      accounting_method: 'wallet',
      payment: { id: payment_id, amount, currency, accounting_method: 'wallet', sale_share },
      order: {
        id: order.id,
        order_number: order.order_number,
        store_id: order.store_id,
        organization_id: RequestContextService.getContext()?.organization_id ?? null,
        customer_id: order.customer_id,
        subtotal_amount: order.subtotal_amount,
        tip_amount: order.tip_amount,
      },
    };
  }

  // ---------------------------------------------------- refund and release

  /** Money back to the customer: wallet debit, `refunded` row, cash out when cash. */
  async refundInTx(
    tx: Tx,
    input: RefundDepositInput,
  ): Promise<{ created: boolean; deposit: { id: number } | null; amount: number; event: ServiceDepositRefundedEvent | null }> {
    const duplicate = await tx.service_deposits.findFirst({
      where: { store_id: input.store_id, request_id: input.request_id },
      select: { id: true, amount: true },
    });
    if (duplicate) return { created: false, deposit: { id: duplicate.id }, amount: Number(duplicate.amount), event: null };

    this.assertTarget(input);
    const held = await this.balanceOfIn(tx, input.store_id, input);
    const cents = this.movableCents(input, held);
    const refund_bank_account_id = await this.refundBankAccountInTx(tx, input);
    if (await this.hasOnOrderRows(tx, input.store_id, input)) {
      // The money leaves the account it was paying: only the part still on an order is taken off it.
      await this.freeOnOrderCentsInTx(tx, input.store_id, input, cents, toCents(held.balance));
      const amount = centsToAmount(cents);
      const deposit = await tx.service_deposits.create({
        data: {
          store_id: input.store_id,
          booking_id: input.booking_id ?? null,
          session_id: input.session_id ?? null,
          customer_id: input.customer_id,
          kind: 'refunded',
          status: 'completed',
          amount,
          method: input.method,
          store_payment_method_id: input.store_payment_method_id ?? null,
          bank_account_id: refund_bank_account_id,
          request_id: input.request_id,
          created_by_user_id: input.user_id,
          on_order: true,
        },
        select: { id: true },
      });
      await this.recordCash(tx, 'out', input.user_id, {
        store_id: input.store_id,
        amount,
        method: input.method,
        deposit_id: deposit.id,
        reference: this.describe('Devolución de anticipo', input),
      });
      return {
        created: true,
        deposit,
        amount,
        event: this.eventOf(input.store_id, deposit.id, amount, input.method, input.customer_id, input, input.user_id, refund_bank_account_id),
      };
    }
    const wallet = await tx.wallets.findFirst({
      where: { store_id: input.store_id, customer_id: input.customer_id },
      select: { id: true, balance: true, held_balance: true },
    });
    const available = wallet ? toCents(wallet.balance) - toCents(wallet.held_balance) : 0;
    if (!wallet || available < cents) throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_006);

    const amount = centsToAmount(cents);
    const debit = await this.walletBalance.debitInTransaction(tx, wallet.id, amount, {
      reference_type: 'service_deposit',
      reference_id: input.booking_id ?? input.session_id ?? undefined,
      description: this.describe('Devolución de anticipo', input),
      created_by: input.user_id ?? undefined,
      expected_store_id: input.store_id,
      expected_customer_id: input.customer_id,
    });
    const deposit = await tx.service_deposits.create({
      data: {
        store_id: input.store_id,
        booking_id: input.booking_id ?? null,
        session_id: input.session_id ?? null,
        customer_id: input.customer_id,
        kind: 'refunded',
        status: 'completed',
        amount,
        method: input.method,
        store_payment_method_id: input.store_payment_method_id ?? null,
        wallet_transaction_id: debit.transaction.id,
        bank_account_id: refund_bank_account_id,
        request_id: input.request_id,
        created_by_user_id: input.user_id,
      },
      select: { id: true },
    });
    await this.recordCash(tx, 'out', input.user_id, {
      store_id: input.store_id,
      amount,
      method: input.method,
      deposit_id: deposit.id,
      reference: this.describe('Devolución de anticipo', input),
    });
    return {
      created: true,
      deposit,
      amount,
      event: this.eventOf(input.store_id, deposit.id, amount, input.method, input.customer_id, input, input.user_id, refund_bank_account_id),
    };
  }

  /**
   * The leftover stays as customer credit: a `released` row only. The money is
   * already wallet balance on 2805, so no entry and no event are due.
   */
  async releaseInTx(
    tx: Tx,
    input: MoveDepositInput,
  ): Promise<{ created: boolean; deposit: { id: number } | null; amount: number }> {
    const duplicate = await tx.service_deposits.findFirst({
      where: { store_id: input.store_id, request_id: input.request_id },
      select: { id: true, amount: true },
    });
    if (duplicate) return { created: false, deposit: { id: duplicate.id }, amount: Number(duplicate.amount) };

    this.assertTarget(input);
    const held = await this.balanceOfIn(tx, input.store_id, input);
    const cents = this.movableCents(input, held);
    const amount = centsToAmount(cents);
    let wallet_transaction_id: number | null = null;
    const onOrder = await this.hasOnOrderRows(tx, input.store_id, input);
    if (onOrder) {
      // «Saldo a favor» of a deposit paid on the account: it leaves the account and only now reaches the
      // customer's wallet (same 2805, so no entry and no event).
      await this.freeOnOrderCentsInTx(tx, input.store_id, input, cents, toCents(held.balance));
      const wallet = await this.wallets.getOrCreateWallet(input.customer_id);
      const credit = await this.walletBalance.creditInTransaction(tx, wallet.id, amount, {
        reference_type: 'service_deposit',
        reference_id: input.booking_id ?? input.session_id ?? undefined,
        description: this.describe('Saldo a favor del anticipo', input),
        created_by: input.user_id ?? undefined,
      });
      wallet_transaction_id = credit.transaction.id;
    }
    const deposit = await tx.service_deposits.create({
      data: {
        store_id: input.store_id,
        booking_id: input.booking_id ?? null,
        session_id: input.session_id ?? null,
        customer_id: input.customer_id,
        kind: 'released',
        status: 'completed',
        amount,
        request_id: input.request_id,
        created_by_user_id: input.user_id,
        wallet_transaction_id,
        on_order: onOrder,
      },
      select: { id: true },
    });
    return { created: true, deposit, amount };
  }


  // ------------------------------------------------------ deposit on order

  /**
   * Paquete estaciones (cierre): whether a NEW deposit of this target lives on the account. A session decided it
   * when it opened (`deposit_on_order`; sessions opened before keep the wallet until they close). A booking
   * without a session uses the order unless it already holds wallet deposits (received before the change).
   */
  async onOrderModeOf(tx: Tx, store_id: number, target: { booking_id?: number | null; session_id?: number | null }): Promise<boolean> {
    if (target.session_id != null) {
      const session = await tx.service_sessions.findFirst({
        where: { id: target.session_id, store_id },
        select: { deposit_on_order: true },
      });
      return !!session?.deposit_on_order;
    }
    if (target.booking_id != null) return !(await this.bookingHoldsWalletDepositsInTx(tx, store_id, target.booking_id));
    return false;
  }

  /** A booking with wallet deposits (completed or waiting for their payment) keeps the previous flow. */
  async bookingHoldsWalletDepositsInTx(tx: Pick<Tx, 'service_deposits'>, store_id: number, booking_id: number): Promise<boolean> {
    const legacy = await tx.service_deposits.findFirst({
      where: { store_id, booking_id, kind: 'received', on_order: false, status: { in: ['completed', 'pending'] } },
      select: { id: true },
    });
    return !!legacy;
  }

  private async hasOnOrderRows(tx: Pick<Tx, 'service_deposits'>, store_id: number, target: { booking_id?: number | null; session_id?: number | null }): Promise<boolean> {
    const row = await tx.service_deposits.findFirst({
      where: this.targetWhere(store_id, target, { kind: 'received', status: 'completed', on_order: true }),
      select: { id: true },
    });
    return !!row;
  }

  /** Transaction id prefixes of the deposit payments of a target (one per booking and one per session). */
  private advancePrefixes(target: { booking_id?: number | null; session_id?: number | null }): string[] {
    return [
      ...(target.session_id != null ? [`SVC-${target.session_id}-ADVANCE-`] : []),
      ...(target.booking_id != null ? [`RSV-${target.booking_id}-ADVANCE-`] : []),
    ];
  }

  /** Deposit payments still on an order and not yet recognized (no `applied` row), oldest first. */
  private async liveAdvancesInTx(
    client: Pick<Tx, 'payments'>,
    store_id: number,
    target: { booking_id?: number | null; session_id?: number | null },
  ): Promise<Array<{ id: number; order_id: number; cents: number }>> {
    const prefixes = this.advancePrefixes(target);
    if (prefixes.length === 0) return [];
    const rows = await client.payments.findMany({
      where: {
        state: 'succeeded',
        service_deposit: { is: null },
        orders: { store_id },
        OR: prefixes.map((prefix) => ({ transaction_id: { startsWith: prefix } })),
      },
      orderBy: { id: 'asc' },
      select: { id: true, order_id: true, amount: true },
    });
    return rows.map((row) => ({ id: row.id, order_id: row.order_id, cents: toCents(row.amount) })).filter((row) => row.cents > 0);
  }

  /**
   * Deposit still on the account of an order (paid, not yet recognized), in cents. The settlement and «Cobrar»
   * read it to tell the deposit apart from the other payments of the account.
   */
  async onOrderCentsInTx(
    client: Pick<Tx, 'payments'>,
    store_id: number,
    target: { booking_id?: number | null; session_id?: number | null },
    order_id: number,
  ): Promise<number> {
    const advances = await this.liveAdvancesInTx(client, store_id, target);
    return advances.filter((row) => row.order_id === order_id).reduce((sum, row) => sum + row.cents, 0);
  }

  async onOrderCents(target: { bookingId?: number | null; sessionId?: number | null }, order_id: number): Promise<number> {
    const store_id = this.requireStoreId();
    return this.onOrderCentsInTx(this.prisma, store_id, { booking_id: target.bookingId ?? null, session_id: target.sessionId ?? null }, order_id);
  }

  /** Order that holds the deposit of a target: the session's account, else the booking's order, while open. */
  private async targetOrderIdInTx(tx: Tx, store_id: number, target: { booking_id?: number | null; session_id?: number | null }): Promise<number | null> {
    let order_id: number | null = null;
    let onSaleLine = false;
    if (target.session_id != null) {
      const session = await tx.service_sessions.findFirst({ where: { id: target.session_id, store_id }, select: { order_id: true } });
      order_id = session?.order_id ?? null;
    } else if (target.booking_id != null) {
      const booking = await tx.bookings.findFirst({ where: { id: target.booking_id, store_id }, select: { order_id: true, cart_item_id: true } });
      order_id = booking?.order_id ?? null;
      onSaleLine = isOrderLineCartItemId(booking?.cart_item_id);
    }
    if (order_id == null) return null;
    // A booking scheduled on a sale line (`cart-<line>`: POS sale or order editor, with or without a cash register)
    // hangs from the SALE order. A later deposit never attaches to that sale on its own: the POS sale itself
    // attaches the deposit it received when it is only the $0 reservation (`attachSaleDepositsInTx`); otherwise it
    // stays in the ledger and becomes a payment of the attention's account when the station session opens
    // (`moveToOrderInTx`).
    if (onSaleLine) return null;
    const order = await tx.orders.findFirst({ where: { id: order_id, store_id }, select: { state: true } });
    if (!order || !ACCOUNT_ORDER_STATES.includes(order.state)) return null;
    return order_id;
  }

  /**
   * The store payment method chosen for a deposit is the source of truth of its `method`: it must belong to the
   * store and be enabled, and its system type becomes the canonical method (copied onto the order payment, cash
   * movement and ledger row). Without a store method id (or on an internal replay of money already received,
   * `skip_bank_account_check`) `method` stays as sent.
   */
  private async resolveStorePaymentMethodTypeInTx(
    tx: Tx,
    input: {
      store_id: number;
      method: string;
      store_payment_method_id?: number | null;
      skip_bank_account_check?: boolean;
      in_person_only?: boolean;
    },
  ): Promise<string> {
    if (input.store_payment_method_id == null || input.skip_bank_account_check) return input.method;
    const found = await tx.store_payment_methods.findFirst({
      where: { id: input.store_payment_method_id, store_id: input.store_id, state: 'enabled' },
      select: { system_payment_method: { select: { type: true, processing_mode: true } } },
    });
    const type = found?.system_payment_method?.type;
    if (!found || !type) {
      throw new VendixHttpException(
        ErrorCodes.SERVICE_DEPOSIT_014,
        'El método de pago elegido no corresponde a esta tienda o está deshabilitado. Vuelve a elegirlo.',
      );
    }
    // D3: a method settled on delivery never seats a desk deposit, whatever its type (same rule as the POS).
    if (input.in_person_only && found.system_payment_method?.processing_mode === 'ON_DELIVERY') {
      throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_014, NOT_IN_PERSON_DEPOSIT_MESSAGE);
    }
    return type;
  }

  /**
   * QUI-1195: the destination account of a transfer deposit. Same rule as the POS payment
   * (`PaymentGatewayService.resolveAndValidateBankAccount`: exists, active, same organization, available in the
   * store, via the shared availability helper; that service cannot be injected here without a module cycle).
   * Any other method stores no account.
   */
  private async resolveBankAccountInTx(
    tx: Tx,
    input: {
      store_id: number;
      method: string;
      bank_account_id?: number | null;
      store_payment_method_id?: number | null;
      skip_bank_account_check?: boolean;
    },
  ): Promise<number | null> {
    if (input.method !== 'bank_transfer') return null;
    const store = await tx.stores.findUnique({ where: { id: input.store_id }, select: { organization_id: true } });
    if (!store) throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_013);
    // Replay of money already received: the original account is kept as is (it may have been deactivated since).
    if (input.skip_bank_account_check && input.bank_account_id != null) return input.bank_account_id;
    if (input.bank_account_id == null) {
      if (input.skip_bank_account_check || input.store_payment_method_id == null) return null;
      // D4, same rule as the POS collector and the credit initial payment: the account is required only when the
      // chosen transfer method lists real accounts (`custom_config.accounts` with an id) that are usable in the
      // store. A legacy entry without id (or no list) cannot be picked in the modal: the deposit goes without one.
      const method = await tx.store_payment_methods.findFirst({
        where: { id: input.store_payment_method_id, store_id: input.store_id },
        select: { custom_config: true },
      });
      if (hasLegacyBankTransferAccount(method?.custom_config)) return null;
      const ids = collectBankTransferAccountIds(method?.custom_config);
      if (ids.length === 0) return null;
      const available = await tx.bank_accounts.count({
        where: { id: { in: ids }, status: 'active', ...bankAccountAvailableInStoreWhere(input.store_id, store.organization_id) },
      });
      if (available > 0) throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_012);
      return null;
    }
    const account = await tx.bank_accounts.findFirst({
      where: { id: input.bank_account_id },
      include: { store_assignments: { select: { store_id: true } } },
    });
    if (!account || account.status !== 'active' || !isBankAccountAvailableInStore(account, input.store_id, store.organization_id)) {
      throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_013);
    }
    return account.id;
  }

  /** The deposit not on any order yet goes to the target's open order (nothing when it has none). */
  async attachToTargetOrderInTx(tx: Tx, store_id: number, target: { booking_id?: number | null; session_id?: number | null }, user_id: number | null): Promise<void> {
    const order_id = await this.targetOrderIdInTx(tx, store_id, target);
    if (order_id != null) await this.moveToOrderInTx(tx, { store_id, booking_id: target.booking_id, session_id: target.session_id, order_id, user_id });
  }

  /**
   * Every peso of the deposit still held ends on `order_id`: the deposit payments on another order leave it and
   * the free part is paid on this one. Used when the booking deposit reaches the session account.
   */
  async moveToOrderInTx(
    tx: Tx,
    input: { store_id: number; booking_id?: number | null; session_id?: number | null; order_id: number; user_id: number | null },
  ): Promise<void> {
    if (!(await this.hasOnOrderRows(tx, input.store_id, input))) return;
    const advances = await this.liveAdvancesInTx(tx, input.store_id, input);
    await this.detachInTx(tx, advances.filter((row) => row.order_id !== input.order_id), Number.MAX_SAFE_INTEGER);
    const held = await this.balanceOfIn(tx, input.store_id, input);
    const onThis = advances.filter((row) => row.order_id === input.order_id).reduce((sum, row) => sum + row.cents, 0);
    const free = toCents(held.balance) - onThis;
    if (free > 0) await this.createAdvanceInTx(tx, input, free);
  }

  /**
   * QUI-1194: how the money about to be paid on the order came in. The newest received deposits are the free
   * ones, so each chunk takes the method and bank account of its deposit (order, pre-bill and reports show them).
   * Returned oldest first (the order of the payments to create).
   */
  private async advanceTendersInTx(
    tx: Tx,
    store_id: number,
    target: { booking_id?: number | null; session_id?: number | null },
    cents: number,
  ): Promise<Array<{ cents: number; store_payment_method_id: number | null; bank_account_id: number | null; collected_by_user_id: number | null; received: boolean }>> {
    const rows = await tx.service_deposits.findMany({
      where: this.targetWhere(store_id, target, { kind: { in: ['received', 'refunded', 'released', 'applied'] }, status: 'completed', on_order: true }),
      select: { id: true, kind: true, amount: true, store_payment_method_id: true, bank_account_id: true, ...DEPOSIT_COLLECTOR_SELECT },
    });
    // Invariant: the payments of the deposit on the order are created oldest deposit first and everything that
    // leaves the order (`detachInTx`: refund, release) takes the NEWEST payment first, so the free money is always
    // the newest deposits. What already left (refunded, released) is netted from the newest received deposits; a
    // refund first takes the deposits paid with the method it returned through (the refund row carries it).
    const pools = rows
      .filter((row) => row.kind === 'received')
      .sort((a, b) => a.id - b.id)
      .map((row) => ({ ...row, left: toCents(row.amount) }));
    for (const out of rows.filter((row) => row.kind === 'refunded' || row.kind === 'released').sort((a, b) => a.id - b.id)) {
      let owed = toCents(out.amount);
      const sameMethod = out.kind === 'refunded' && out.store_payment_method_id != null ? out.store_payment_method_id : null;
      for (const pass of sameMethod != null ? [true, false] : [false]) {
        for (const pool of [...pools].reverse()) {
          if (owed <= 0) break;
          if (pass && pool.store_payment_method_id !== sameMethod) continue;
          const take = Math.min(pool.left, owed);
          pool.left -= take;
          owed -= take;
        }
      }
    }
    // Recognized money (`applied` rows of payments that stay on the order) and live advances are the money that
    // still pays the order: its payments are the OLDEST ones, never removed by `detachInTx`, so they hold the
    // oldest deposits and the free part is the newest.
    const recognized = rows.filter((row) => row.kind === 'applied').reduce((sum, row) => sum + toCents(row.amount), 0);
    let onOrders = recognized + (await this.liveAdvancesInTx(tx, store_id, target)).reduce((sum, row) => sum + row.cents, 0);
    for (const pool of pools) {
      const take = Math.min(pool.left, onOrders);
      pool.left -= take;
      onOrders -= take;
    }
    const received = pools.filter((pool) => pool.left > 0).map((pool) => ({ ...pool, amount: centsToAmount(pool.left) }));
    const chunks: Array<{ cents: number; store_payment_method_id: number | null; bank_account_id: number | null; collected_by_user_id: number | null; received: boolean }> = [];
    let left = cents;
    for (const row of [...received].sort((a, b) => b.id - a.id)) {
      if (left <= 0) break;
      const take = Math.min(toCents(row.amount), left);
      if (take <= 0) continue;
      const last = chunks[chunks.length - 1];
      const spm = row.store_payment_method_id ?? null;
      const bank = row.bank_account_id ?? null;
      // QUI-1284: deposits received by different people stay apart, so each payment keeps who collected it.
      const by = depositCollectorId(row);
      if (last && last.store_payment_method_id === spm && last.bank_account_id === bank && last.collected_by_user_id === by) last.cents += take;
      else chunks.push({ cents: take, store_payment_method_id: spm, bank_account_id: bank, collected_by_user_id: by, received: true });
      left -= take;
    }
    if (left > 0) chunks.push({ cents: left, store_payment_method_id: null, bank_account_id: null, collected_by_user_id: null, received: false });
    // Payments are created oldest deposit first, so `detachInTx` (newest payment first) takes the newest deposit
    // off the order first and what stays carries the method of the deposits still held.
    return chunks.reverse();
  }

  /**
   * Succeeded payments of the deposit on the order, one per payment tender (no cash movement: the deposit
   * already moved it). They carry the deposit's payment method and bank account.
   */
  private async createAdvanceInTx(
    tx: Tx,
    input: { store_id: number; booking_id?: number | null; session_id?: number | null; order_id: number; user_id: number | null },
    cents: number,
  ): Promise<{ id: number }> {
    const locked: Array<{ id: number }> = await tx.$queryRaw`
      SELECT id FROM orders WHERE id = ${input.order_id} AND store_id = ${input.store_id} FOR UPDATE
    `;
    if (!locked.length) throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_005);
    const order = await tx.orders.findUnique({ where: { id: input.order_id }, select: { customer_id: true, currency: true } });
    const prefix = this.advancePrefixes(input)[0];
    let used = await tx.payments.count({ where: { transaction_id: { startsWith: prefix } } });
    const tenders = await this.advanceTendersInTx(tx, input.store_id, input, cents);
    let payment: { id: number } = { id: 0 };
    for (const tender of tenders) {
      const now = new Date();
      const amount = centsToAmount(tender.cents);
      used += 1;
      payment = await tx.payments.create({
        data: {
          order_id: input.order_id,
          customer_id: order?.customer_id ?? null,
          amount,
          currency: order?.currency ?? 'COP',
          state: 'succeeded',
          paid_at: now,
          transaction_id: `${prefix}${used}`,
          store_payment_method_id: tender.store_payment_method_id,
          bank_account_id: tender.bank_account_id,
          collected_by_user_id: tender.collected_by_user_id,
          gateway_response: {
            service_deposit: {
              booking_id: input.booking_id ?? null,
              session_id: input.session_id ?? null,
              created_by_user_id: input.user_id,
              accounting: 'customer_advance',
              source: 'advance',
              ...(tender.received && tender.collected_by_user_id == null ? { collected_online: true } : {}),
            },
          },
          updated_at: now,
        },
        select: { id: true },
      });
      await this.syncOrderPaidInTx(tx, input.order_id);
      await this.orderHistory.record(tx, {
        orderId: input.order_id,
        storeId: input.store_id,
        type: 'payment_registered',
        paymentId: payment.id,
        amount,
      });
    }
    return payment;
  }

  /**
   * Takes `cents` of the deposit off its orders, newest payment first. Returns what was taken.
   * Advance payments may carry a transfer method + bank account, but bank reconciliation never matches payments
   * to bank movements: `reconciliation-matching` works on bank transactions and journal lines, and the only
   * payment matcher (`DigitalPaymentMatcherService`) is restricted to wompi/nequi/pse and is not wired to any
   * request. Reducing or cancelling an advance here therefore cannot orphan a reconciliation match.
   */
  private async detachInTx(tx: Tx, advances: Array<{ id: number; order_id: number; cents: number }>, cents: number): Promise<number> {
    let left = cents;
    const touched = new Set<number>();
    for (const row of [...advances].reverse()) {
      if (left <= 0) break;
      const take = Math.min(row.cents, left);
      if (take === row.cents) {
        await tx.payments.update({ where: { id: row.id }, data: { state: 'cancelled', updated_at: new Date() } });
      } else {
        await tx.payments.update({ where: { id: row.id }, data: { amount: centsToAmount(row.cents - take), updated_at: new Date() } });
      }
      row.cents -= take;
      left -= take;
      touched.add(row.order_id);
    }
    for (const order_id of touched) await this.syncOrderPaidInTx(tx, order_id);
    return cents === Number.MAX_SAFE_INTEGER ? 0 : cents - left;
  }

  /** Before money leaves the deposit: the part not free (still paying an order) is taken off the order. */
  private async freeOnOrderCentsInTx(
    tx: Tx,
    store_id: number,
    target: { booking_id?: number | null; session_id?: number | null },
    cents: number,
    balanceCents: number,
  ): Promise<void> {
    const advances = await this.liveAdvancesInTx(tx, store_id, target);
    const onOrders = advances.reduce((sum, row) => sum + row.cents, 0);
    const free = Math.max(0, balanceCents - onOrders);
    if (cents > free) await this.detachInTx(tx, advances, cents - free);
  }

  /** `total_paid` / `remaining_balance` from the settled payments (the canonical rule). */
  private async syncOrderPaidInTx(tx: Tx, order_id: number): Promise<void> {
    const order = await tx.orders.findUnique({
      where: { id: order_id },
      select: { grand_total: true, payments: { select: { amount: true, withheld_amount: true, state: true } } },
    });
    if (!order) return;
    const settledCents = toCents(getSettledOrderAmount(order));
    await tx.orders.update({
      where: { id: order_id },
      data: {
        total_paid: centsToAmount(settledCents),
        remaining_balance: centsToAmount(Math.max(0, toCents(order.grand_total) - settledCents)),
        updated_at: new Date(),
      },
    });
  }

  /**
   * Recognition of a deposit paid on the account (the order is final: settle, close, charge, retention). The
   * part the order needs stays on it (moved from another order or from the free part when needed) and gets its
   * `applied` row; what exceeds the order leaves it and stays held for the leftover policy. Each kept payment
   * emits its deferred `payment.received` (wallet method: DR 2805) after commit, with the share of the final sale.
   */
  private async recognizeOnOrderInTx(
    tx: Tx,
    input: ApplyDepositInput,
  ): Promise<{
    applied: boolean;
    amount: number;
    payment_id: number | null;
    deposit_id: number | null;
    payment_received: ServiceDepositPaymentReceived | null;
    payments_received: ServiceDepositPaymentReceived[];
  }> {
    const nothing = { applied: false, amount: 0, payment_id: null, deposit_id: null, payment_received: null, payments_received: [] };
    const locked: Array<{ id: number }> = await tx.$queryRaw`
      SELECT id FROM orders WHERE id = ${input.order_id} AND store_id = ${input.store_id} FOR UPDATE
    `;
    if (!locked.length) throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_005);
    const order = await tx.orders.findUnique({
      where: { id: input.order_id },
      include: { payments: { select: { amount: true, withheld_amount: true, state: true } } },
    });
    if (!order || order.store_id !== input.store_id) throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_005);
    const heldCents = toCents((await this.balanceOfIn(tx, input.store_id, input)).balance);
    const advances = await this.liveAdvancesInTx(tx, input.store_id, input);
    const here = advances.filter((row) => row.order_id === input.order_id);
    const hereCents = here.reduce((sum, row) => sum + row.cents, 0);
    const needCents = toCents(order.grand_total) - (toCents(getSettledOrderAmount(order)) - hereCents);
    const cents = Math.max(0, Math.min(heldCents, needCents));
    if (cents <= 0) {
      if (!input.strict) return nothing;
      if (heldCents <= 0) throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_004);
      throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_005);
    }
    if (hereCents > cents) {
      await this.detachInTx(tx, here, hereCents - cents);
    } else if (hereCents < cents) {
      const onOthers = advances.filter((row) => row.order_id !== input.order_id);
      const free = heldCents - advances.reduce((sum, row) => sum + row.cents, 0);
      const missing = cents - hereCents;
      if (missing > free) await this.detachInTx(tx, onOthers, missing - free);
      await this.createAdvanceInTx(tx, { ...input, order_id: input.order_id }, missing);
    }
    const kept = (await this.liveAdvancesInTx(tx, input.store_id, input)).filter((row) => row.order_id === input.order_id);
    const fresh = await tx.orders.findUniqueOrThrow({ where: { id: input.order_id } });
    const currency = fresh.currency ?? 'COP';
    const received: ServiceDepositPaymentReceived[] = [];
    let firstDeposit: number | null = null;
    for (const row of kept) {
      const amount = centsToAmount(row.cents);
      const deposit = await tx.service_deposits.create({
        data: {
          store_id: input.store_id,
          booking_id: input.booking_id ?? null,
          session_id: input.session_id ?? null,
          customer_id: fresh.customer_id ?? (await this.depositCustomerInTx(tx, input.store_id, input)),
          kind: 'applied',
          status: 'completed',
          amount,
          payment_id: row.id,
          request_id: `apply:${row.id}`,
          created_by_user_id: input.user_id,
          on_order: true,
        },
        select: { id: true },
      });
      firstDeposit = firstDeposit ?? deposit.id;
      const sale_share = await resolvePaymentReceivedSaleFields(tx, { order_id: fresh.id, payment_id: row.id, amount });
      received.push(this.paymentReceivedOf(fresh, row.id, amount, currency, sale_share));
    }
    return {
      applied: received.length > 0,
      amount: centsToAmount(cents),
      payment_id: kept[0]?.id ?? null,
      deposit_id: firstDeposit,
      payment_received: received[0] ?? null,
      payments_received: received,
    };
  }

  async depositCustomerInTx(tx: Tx, store_id: number, target: { booking_id?: number | null; session_id?: number | null }): Promise<number> {
    const row = await tx.service_deposits.findFirst({
      where: this.targetWhere(store_id, target, { kind: 'received' }),
      select: { customer_id: true },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_002);
    return row.customer_id;
  }

  // ---------------------------------------------------------------- events

  /** After the transaction commits, so accounting reads the committed row. */
  announceReceived(event: ServiceDepositReceivedEvent | null | undefined): void {
    if (event) this.eventEmitter.emit('service_deposit.received', event);
  }

  announceRefunded(event: ServiceDepositRefundedEvent | null | undefined): void {
    if (event) this.eventEmitter.emit('service_deposit.refunded', event);
  }

  // --------------------------------------------------------------- helpers

  private async balanceOfIn(
    client: Pick<Tx, 'service_deposits'>,
    store_id: number,
    target: { bookingId?: number | null; sessionId?: number | null; booking_id?: number | null; session_id?: number | null },
  ): Promise<DepositBalance> {
    const booking_id = target.bookingId ?? target.booking_id ?? null;
    const session_id = target.sessionId ?? target.session_id ?? null;
    const either = [
      ...(booking_id != null ? [{ booking_id }] : []),
      ...(session_id != null ? [{ session_id }] : []),
    ];
    if (either.length === 0) return toBalance(depositBalance([]));
    const rows = await client.service_deposits.findMany({
      where: { store_id, OR: either },
      select: { kind: true, status: true, amount: true },
    });
    return toBalance(depositBalance(rows as ServiceDepositRow[]));
  }

  /**
   * Transfer refunds leave from the bank the money came in through: the caller's account, else the account of the
   * newest completed transfer deposit of the target (refunds consume the newest deposits). Null when none.
   */
  private async refundBankAccountInTx(
    tx: Tx,
    input: { store_id: number; method: string; bank_account_id?: number | null; booking_id?: number | null; session_id?: number | null },
  ): Promise<number | null> {
    if (input.method !== 'bank_transfer') return null;
    // A caller-chosen account passes the same validation as a receipt (active, same organization, in the store).
    if (input.bank_account_id != null) {
      return this.resolveBankAccountInTx(tx, { store_id: input.store_id, method: input.method, bank_account_id: input.bank_account_id });
    }
    const rows = await tx.service_deposits.findMany({
      where: this.targetWhere(input.store_id, input, { kind: 'received', status: 'completed', method: 'bank_transfer' }),
      select: { id: true, bank_account_id: true },
    });
    const newest = rows.filter((row) => row.bank_account_id != null).sort((a, b) => b.id - a.id)[0];
    return newest?.bank_account_id ?? null;
  }

  private targetWhere(
    store_id: number,
    target: { booking_id?: number | null; session_id?: number | null },
    extra: Prisma.service_depositsWhereInput = {},
  ): Prisma.service_depositsWhereInput {
    const either = [
      ...(target.booking_id != null ? [{ booking_id: target.booking_id }] : []),
      ...(target.session_id != null ? [{ session_id: target.session_id }] : []),
    ];
    return { store_id, OR: either, ...extra };
  }

  /** Requested amount (default: all) in cents, never above the deposit balance. */
  private movableCents(input: { amount?: number }, held: DepositBalance): number {
    const balance = toCents(held.balance);
    const cents = input.amount == null ? balance : this.assertAmount(input.amount);
    if (cents <= 0 || cents > balance) throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_004);
    return cents;
  }

  private assertAmount(raw: number): number {
    const cents = toCents(raw);
    if (!(cents > 0)) throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_001);
    return cents;
  }

  private assertCustomer(customer_id: number | null | undefined): number {
    if (!customer_id) throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_002);
    return customer_id;
  }

  private assertTarget(target: { booking_id?: number | null; session_id?: number | null }): void {
    if (target.booking_id == null && target.session_id == null) {
      throw new VendixHttpException(ErrorCodes.SERVICE_DEPOSIT_003, 'El anticipo necesita una reserva o una sesión');
    }
  }

  private describe(
    label: string,
    target: { booking_id?: number | null; session_id?: number | null },
    suffix = '',
  ): string {
    const where =
      target.session_id != null ? `sesión ${target.session_id}` : `reserva ${target.booking_id}`;
    return `${label} ${where}${suffix}`;
  }

  private eventOf(
    store_id: number,
    deposit_id: number,
    amount: number,
    method: string,
    customer_id: number,
    target: { booking_id?: number | null; session_id?: number | null },
    user_id: number | null,
    bank_account_id?: number | null,
  ): ServiceDepositReceivedEvent {
    return {
      store_id,
      deposit_id,
      amount,
      payment_method_type: method,
      customer_id,
      booking_id: target.booking_id ?? null,
      session_id: target.session_id ?? null,
      user_id,
      ...(bank_account_id != null && { bank_account_id }),
    };
  }

  /**
   * Staff-recorded money (S14): any method that moves the user's cash flow (`shouldRecordCashMovement`) is
   * registered in the acting user's session, inside the tx. Without a staff user (Wompi webhook, customer
   * pages) nothing is recorded.
   */
  private async recordCash(
    tx: Tx,
    direction: 'in' | 'out',
    user_id: number | null,
    data: { store_id: number; amount: number; method: string; deposit_id: number; reference: string },
  ): Promise<void> {
    if (!user_id) return;
    await this.movements.recordModuleCashMovement(tx, {
      store_id: data.store_id,
      user_id,
      direction,
      amount: data.amount,
      payment_method: data.method,
      include_non_cash: true,
      source_type: SERVICE_DEPOSIT_MOVEMENT_SOURCE,
      source_id: data.deposit_id,
      reference: data.reference,
      notes: direction === 'in' ? 'Anticipo consumible' : 'Devolución de anticipo consumible',
    });
  }

  private requireStoreId(): number {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return store_id;
  }
}
