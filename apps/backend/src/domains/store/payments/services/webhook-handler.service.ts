import { SplitAccountPaymentService } from '../../tables/split-account-payment.service';
import { ErrorCodes } from '../../../../common/errors';
import { fiscalErrorCodeOf } from '../../invoicing/services/invoice-emission-gate.service';
import { addiPaymentState, isLeftUnpaidByAddi, newAddiLateReturn, readAddiAttempt } from '../utils/addi-attempt.util';
import { CREDIT_DISCARD_SOURCE, CREDIT_EXPIRED_SOURCE, LATE_APPROVAL_REASON, readCreditOnlineLeg, wasCreditOnlineApproved } from '../utils/credit-payment-legs.util';
import { lockOrderLifecycle } from '../../orders/order-flow/order-lifecycle-lock.util';
import {
  Injectable,
  Logger,
  Inject,
  forwardRef,
  Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  Prisma,
  order_channel_enum,
  order_delivery_type_enum,
  payments_state_enum,
} from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import * as crypto from 'crypto';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { LATE_PAYMENT_BOOKINGS_EVENT, LATE_REOPEN_CLAIMED_KEY } from '../../reservations/late-payment-bookings.events';
import { WebhookEvent } from '../interfaces';
import { OrderFlowService } from '../../orders/order-flow/order-flow.service';
import { PaymentLinksService } from '../../payment-links/payment-links.service';
import { InvoicingService } from '../../invoicing/invoicing.service';
import { InvoiceFlowService } from '../../invoicing/invoice-flow/invoice-flow.service';
import {
  INVOICE_AUTO_SEND_FAILED_ALERT,
  isPresentialPosSale,
} from '../../invoicing/pos/presential-pos-sale';
import { OrderStockCommitService } from '../../inventory/shared/services/order-stock-commit.service';
import { StockValidatorService } from '../../inventory/shared/services/stock-validator.service';
import { buildOrderSaleTaxPayload } from '../utils/order-sale-tax-payload.util';
import { readReturnedCharge } from '../utils/returned-charge-sale.util';
import {
  type PaymentReceivedSaleFields,
  bookedPaymentAmount,
  readRecognizedSale,
  resolvePaymentReceivedSaleFields,
  saleShareMatches,
  withOverpaidSale,
  withRecognizedSale,
} from '../utils/payment-sale-share.util';
import {
  GATEWAY_TABLE_PAYMENT_EVENT,
  type GatewayTablePaymentEvent,
} from '../../tables/gateway-table-payment.event';
import { requestAutoDelivery } from '../../kitchen-fire/auto-delivery.util';
import { SETTLED_PAYMENT_STATES } from '../../orders/order-flow/order-cancellation-policy.util';
import { DIGITAL_PAYMENT_SALE_NOTE } from '../../orders/shared/booked-sale-cost.util';
import { isEmptiedOrder } from '../../orders/shared/emptied-order.util';
import {
  getCompletedRefundAmount,
  getPaidTowardSale,
  getSettledOrderAmount,
  isOrderFullyPaid,
  refundedBeforeDelivery,
} from './payment-validator.service';
import { COMPLETED_REFUNDS_NET_SELECT } from '../../orders/shared/refund-cancelled-lines.util';
import {
  creditOrderBalanceDue,
  syncOrderBalanceFromPayments,
  tracksCreditDebt,
  withCreditReceivable,
} from '../utils/order-balance-sync.util';
import { bookEmptiedOrderPayment } from '../utils/emptied-order-payment.util';
import {
  knownWompiTransactionId,
  lacksGatewayTransactionId,
  saveWompiTransactionId,
} from '../utils/wompi-transaction-id.util';

interface WebhookPaymentTransition {
  paymentId: number | null;
  orderId: number | null;
  transitioned: boolean;
  shouldConfirmOrder: boolean;
  reconciliationRequired: boolean;
  posReservedPayment?: boolean;
  /** «El pago gana siempre»: this approval won the right to reopen the cancelled order. */
  reopenClaimed?: boolean;
  /**
   * A replayed approval found a reopen claim that never completed (the order
   * is still cancelled and the payment still flagged for reconciliation long
   * after the claim): the admin must be told.
   */
  staleReopenClaim?: boolean;
  /** QUI-1343 — approved gateway payment of a table check. */
  tablePayment?: GatewayTablePaymentEvent;
  /** QUI-1360 — money that stays as balance of the customer of a credit check. */
  customerBalance?: number;
  /** QUI-1311 — the paid order had no active items: its invoice branch is already decided. */
  emptiedOrder?: boolean;
}

/** A reopen claim older than this, with the order still cancelled, is considered abandoned. */
const STALE_REOPEN_CLAIM_MS = 2 * 60 * 1000;
/** Payment states that prove money was (or still is) received on the order. */
const MONEY_RECEIVED_PAYMENT_STATES = ['succeeded', 'captured', 'partially_refunded', 'refunded'] as const;

// States considered terminal for compare-and-swap and idempotency checks.
const PAYMENT_TERMINAL_STATES = [
  'succeeded',
  'captured',
  'failed',
  'cancelled',
  'refunded',
] as const;

// Order states from which we can still transition to paid/cancelled.
const ORDER_OPEN_STATES = ['created', 'pending_payment', 'processing'] as const;

/**
 * QUI-1343 — table orders whose balance nobody else writes when an online
 * payment lands: the open check, and the ones left unpaid after voiding a
 * charge. `pending_payment` and `processing` go through `confirmPayment`.
 */
const TABLE_CHECK_UNPAID_STATES = ['draft', 'created', 'shipped', 'delivered'] as const;

@Injectable()
export class WebhookHandlerService {
  private readonly logger = new Logger(WebhookHandlerService.name);

  constructor(
    private prisma: StorePrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly storeContextRunner: StoreContextRunner,
    @Inject(forwardRef(() => OrderFlowService))
    private orderFlowService: OrderFlowService,
    // A.3 CP-facturacion-fixes: web auto-send on payment confirmation (ADR-03).
    // InvoicingModule exports both; PaymentsModule imports it (no cycle: the
    // invoicing graph never imports payments/orders/tables).
    private readonly invoicing: InvoicingService,
    private readonly invoiceFlow: InvoiceFlowService,
    private readonly orderStockCommit: OrderStockCommitService,
    @Optional()
    @Inject(forwardRef(() => PaymentLinksService))
    private readonly paymentLinksService?: PaymentLinksService,
    @Optional()
    @Inject(forwardRef(() => SplitAccountPaymentService))
    private readonly financialAccounts?: SplitAccountPaymentService,
    // QUI-1365: optional and last only for the specs that build this service by
    // hand; PaymentsModule always provides it.
    @Optional()
    private readonly stockValidator?: StockValidatorService,
  ) {}

  async handleWebhook(event: WebhookEvent): Promise<void> {
    let claimedDedupKey: string | null = null;
    try {
      // Deduplication: INSERT ON CONFLICT DO NOTHING at the start of every
      // webhook handler. If this event was already processed, return 200
      // immediately so the gateway stops retrying.
      const dedupKey = this.extractDedupKey(event);
      if (dedupKey) {
        const inserted = await this.prisma.withoutScope().$executeRaw<number>(
          Prisma.sql`
            INSERT INTO webhook_event_dedup (processor, event_id, event_type, received_at)
            VALUES (${event.processor}, ${dedupKey}, ${event.eventType}, NOW())
            ON CONFLICT (processor, event_id) DO NOTHING
          `,
        );
        if (inserted === 0) {
          this.logger.log(
            `Duplicate webhook detected for ${event.processor}:${dedupKey}, returning 200`,
          );
          return;
        }
      }

      claimedDedupKey = dedupKey;
      this.logger.log(
        `Processing webhook from ${event.processor}: ${event.eventType}`,
      );

      switch (event.processor) {
        case 'stripe':
          await this.handleStripeWebhook(event);
          break;
        case 'paypal':
          await this.handlePaypalWebhook(event);
          break;
        case 'bank_transfer':
          await this.handleBankTransferWebhook(event);
          break;
        case 'wompi':
          await this.handleWompiWebhook(event);
          break;
        default:
          this.logger.warn(`Unknown processor: ${event.processor}`);
      }

      this.logger.log(
        `Webhook processed successfully: ${event.processor}:${event.eventType}`,
      );
    } catch (error) {
      if (claimedDedupKey) {
        await this.prisma.withoutScope().$executeRaw`
          DELETE FROM webhook_event_dedup
          WHERE processor = ${event.processor} AND event_id = ${claimedDedupKey}
        `;
      }
      this.logger.error(
        `Error processing webhook: ${error.message}`,
        error.stack,
      );
      throw error;
    }
  }

  /**
   * Extracts a deterministic deduplication key from a webhook event.
   * Falls back to a SHA-256 hash of the raw body when no canonical id
   * is present.
   */
  private extractDedupKey(event: WebhookEvent): string | null {
    const data = event.data;
    // Wompi sends several statuses for the SAME transaction id.
    if (event.processor === 'wompi' && data?.transaction?.id && data.transaction.status) {
      return `${data.transaction.id}:${data.transaction.status}`;
    }

    if (data?.id && typeof data.id === 'string') {
      return data.id;
    }
    if (data?.transaction?.id && typeof data.transaction.id === 'string') {
      return data.transaction.id;
    }
    if (data?.transactionId && typeof data.transactionId === 'string') {
      return data.transactionId;
    }
    if (data?.resource?.id && typeof data.resource.id === 'string') {
      return data.resource.id;
    }

    // Fallback: hash the raw body so duplicate payloads always match
    if (event.rawBody) {
      return crypto.createHash('sha256').update(event.rawBody).digest('hex');
    }

    return null;
  }

  private async handleStripeWebhook(event: WebhookEvent): Promise<void> {
    const { eventType, data } = event;

    switch (eventType) {
      case 'payment_intent.succeeded':
        await this.updatePaymentStatus(data.payment_intent, 'succeeded', data);
        break;
      case 'payment_intent.payment_failed':
        await this.updatePaymentStatus(data.payment_intent, 'failed', data);
        break;
      case 'payment_intent.canceled':
        await this.updatePaymentStatus(data.payment_intent, 'cancelled', data);
        break;
      case 'charge.dispute.created':
        await this.handleDispute(data.charge, data);
        break;
      default:
        this.logger.log(`Unhandled Stripe event: ${eventType}`);
    }
  }

  private async handlePaypalWebhook(event: WebhookEvent): Promise<void> {
    const { eventType, data } = event;

    switch (eventType) {
      case 'PAYMENT.CAPTURE.COMPLETED':
        await this.updatePaymentStatus(data.resource.id, 'captured', data);
        break;
      case 'PAYMENT.CAPTURE.DENIED':
        await this.updatePaymentStatus(data.resource.id, 'failed', data);
        break;
      case 'PAYMENT.SALE.COMPLETED':
        await this.updatePaymentStatus(data.resource.id, 'succeeded', data);
        break;
      case 'PAYMENT.SALE.DENIED':
        await this.updatePaymentStatus(data.resource.id, 'failed', data);
        break;
      default:
        this.logger.log(`Unhandled PayPal event: ${eventType}`);
    }
  }

  private async handleBankTransferWebhook(event: WebhookEvent): Promise<void> {
    const { eventType, data } = event;

    switch (eventType) {
      case 'transfer.confirmed':
        await this.updatePaymentStatus(data.transactionId, 'succeeded', data);
        break;
      case 'transfer.failed':
        await this.updatePaymentStatus(data.transactionId, 'failed', data);
        break;
      default:
        this.logger.log(`Unhandled bank transfer event: ${eventType}`);
    }
  }

  /**
   * Generic, atomic, idempotent payment-state transition. Used by Stripe,
   * PayPal, bank transfer webhooks AND by the Wompi flow (via
   * `applyWompiTransaction` -> `handleWompiPaymentLookup`) so the compare-and-swap
   * logic lives in exactly one place.
   *
   * Atomicity strategy:
   *  - Wraps the entire payment lookup + update + (optional) order transition
   *    in a single `prisma.withoutScope().$transaction()` so two concurrent
   *    webhooks (or webhook + force-confirm) racing on the same row can't
   *    both write conflicting state.
   *  - Uses `tx.payments.updateMany({ where: { id, state: NOT IN terminal } })`
   *    as the compare-and-swap. If `count === 0` the row was finalized by
   *    another transaction in flight — we log and bail out without touching
   *    the order (the other tx already drove the order transition).
   *
   * Order-state transition (succeeded/captured) is handled in the SAME
   * transaction via `updateOrderStatus(orderId, tx)`.
   * Order-cancellation (failed/cancelled) is handled OUTSIDE the tx because
   * `OrderFlowService.cancelOrder` runs its own tx + audit + stock release
   * (compare-and-swap on order state still applies inside `cancelOrder`).
   */
  private async updatePaymentStatus(
    transactionId: string,
    status: string,
    gatewayResponse: any,
    options?: {
      matchedPayment?: any;
      extraUpdate?: Record<string, any>;
      /** What the gateway says it really charged. */
      chargedAmount?: number;
      /** QUI-1406 — Addi: a late approval is given back (`returnLateApprovals`), never sold. */
      addi?: boolean;
    },
  ): Promise<WebhookPaymentTransition> {
    const client = this.prisma.withoutScope();
    const initial = options?.matchedPayment ??
      await client.payments.findFirst({ where: { gateway_reference: transactionId } }) ??
      await client.payments.findFirst({ where: { transaction_id: transactionId } });
    const noChange = { paymentId: null as number | null, orderId: null as number | null,
      transitioned: false, shouldConfirmOrder: false, reconciliationRequired: false };
    if (!initial) return noChange;
    const order = await client.orders.findUnique({ where: { id: initial.order_id } });
    if (!order) return noChange;
    // QUI-1287: el tramo en línea de un abono a crédito tiene su propio cierre.
    // El camino general confirmaría la venta completa o la cancelaría al fallar.
    if (readCreditOnlineLeg(initial) &&
        (status === 'succeeded' || status === 'captured' || status === 'failed' || status === 'cancelled')) {
      const settled = await this.storeContextRunner.runInStoreContext(order.store_id, () =>
        this.orderFlowService.settleOnlineCreditPayment({
          paymentId: initial.id, orderId: order.id, storeId: order.store_id,
          status, gatewayResponse, extraUpdate: options?.extraUpdate,
        }));
      return { ...noChange, paymentId: initial.id, orderId: order.id,
        transitioned: settled.transitioned, reconciliationRequired: settled.reconciliationRequired };
    }
    const approved = status === 'succeeded' || status === 'captured';
    const result = await this.storeContextRunner.runInStoreContext<WebhookPaymentTransition>(order.store_id, () =>
      this.prisma.$transaction(async (tx) => {
        const locked = await lockOrderLifecycle(tx, order.id, order.store_id);
        // matchedPayment and the initial lookup are hints, NOT authority after
        // waiting for an order lock. In particular cancelPayment may have won.
        const payment = await tx.payments.findFirst({
          where: { id: initial.id, order_id: order.id },
        });
        if (!payment) return noChange;
        const base = { ...noChange, paymentId: payment.id, orderId: payment.order_id };
        const prior = payment.gateway_response;
        // QUI-1406 — Addi approved another amount after this closing read the payment:
        // it stays open until the store looks at it.
        if (options?.addi && !approved && readAddiAttempt(prior)?.review &&
            !readAddiAttempt(gatewayResponse)?.review) {
          return base;
        }
        const reservedWompi = payment.gateway_reference ===
          `vendix_${order.store_id}_${order.id}_${payment.id}`;
        const reservedWallet = payment.gateway_reference ===
          `pos_wallet_${order.store_id}_${order.id}_${payment.id}`;
        const posReservedPayment =
          (prior as Record<string, unknown> | null)?.pos_reserved_payment === true &&
          (reservedWompi || reservedWallet);
        // QUI-1361 — ese dinero ya se había recibido y después se anuló o se
        // devolvió: que la pasarela repita su aprobación no lo trae otra vez.
        if (approved && (['refunded', 'partially_refunded'].includes(payment.state) ||
            (payment.state === 'cancelled' && wasCreditOnlineApproved(payment)))) {
          return base;
        }
        const lateApproval = approved && (payment.state === 'cancelled' ||
          ['cancelled', 'refunded'].includes(locked.state) ||
          // QUI-1406 — Addi may approve what was closed as failed, with the order open again.
          ((posReservedPayment || options?.addi) && payment.state === 'failed'));
        // QUI-1406 — Addi repeats its notices for a day: money that already came in once
        // (and was given back with the cancelled order) does not come in again.
        if (options?.addi && lateApproval && payment.paid_at) return base;
        const priorMarker = prior && typeof prior === 'object' && !Array.isArray(prior)
          ? prior as Record<string, unknown> : {};
        // A second approval of a payment whose late reopen was already claimed
        // (concurrent webhook + checkout return) does nothing: the first one owns it.
        if (lateApproval && ['succeeded', 'captured'].includes(payment.state) &&
            priorMarker[LATE_REOPEN_CLAIMED_KEY] === true) {
          // Unless the first one died between its claim and the reopen: then
          // the payment is stuck for reconciliation and the admin is alerted.
          const claimedAt = payment.updated_at ? new Date(payment.updated_at).getTime() : Date.now();
          return { ...base, staleReopenClaim: locked.state === 'cancelled' &&
            priorMarker.reconciliation_required === true &&
            Date.now() - claimedAt > STALE_REOPEN_CLAIM_MS };
        }
        if ((PAYMENT_TERMINAL_STATES as readonly string[]).includes(payment.state) &&
            !lateApproval) {
          // Resume a failed post-commit stock step on replay, without emitting
          // a second monetary receipt. Never reopen a terminal order.
          const needsReconciliation = (payment.gateway_response as Record<string, unknown> | null)?.reconciliation_required === true;
          const resume = approved && !needsReconciliation && ['succeeded', 'captured'].includes(payment.state) &&
            ['pending_payment', 'processing'].includes(locked.state);
          return { ...base, shouldConfirmOrder: resume &&
            await this.isOrderFullyPaid(tx, payment.order_id) };
        }
        if (posReservedPayment && reservedWallet && ['failed', 'cancelled'].includes(status)) {
          const debit = await tx.wallet_transactions.findFirst({
            where: { reference_type: 'payment', reference_id: payment.id,
              type: 'debit', state: 'completed' },
            select: { id: true },
          });
          if (debit) return base;
        }
        // Claimed under the order lock: only one approval may reopen the order.
        // With Addi never: the customer keeps the cart and may have paid another order.
        const reopenClaimed = lateApproval && locked.state === 'cancelled' && !posReservedPayment &&
          !options?.addi &&
          !(MONEY_RECEIVED_PAYMENT_STATES as readonly string[]).includes(payment.state) &&
          await this.isReopenableBookingOrder(tx, order.store_id, order.id, payment.id);
        // QUI-1406 — nobody knows yet whether Addi pays it or cancels it: it is not money
        // of the order until `AddiPaymentsService` settles it.
        const addiLate = options?.addi && lateApproval ? newAddiLateReturn() : null;
        const response = addiLate ? {
          ...priorMarker,
          gateway_event: gatewayResponse,
          late_return: addiLate,
          previous_payment_state: payment.state,
          order_state: locked.state,
        } : lateApproval ? {
          ...priorMarker,
          gateway_event: gatewayResponse,
          reconciliation_required: true,
          reconciliation_reason: LATE_APPROVAL_REASON,
          previous_payment_state: payment.state,
          order_state: locked.state,
          ...(reopenClaimed ? { [LATE_REOPEN_CLAIMED_KEY]: true } : {}),
        } : posReservedPayment ? {
          ...(gatewayResponse && typeof gatewayResponse === 'object' ? gatewayResponse : { gateway_event: gatewayResponse }),
          pos_reserved_payment: true,
          // The wallet id belongs to the server-owned reservation marker, not
          // to the provider response. Keep it for an idempotent retry after a
          // successful debit (settleReservedWalletPayment rechecks the ledger).
          ...(reservedWallet && typeof (prior as Record<string, unknown>).wallet_id === 'number'
            ? { wallet_id: (prior as Record<string, unknown>).wallet_id }
            : {}),
        } : payment.financial_account_id ? {
          ...(gatewayResponse && typeof gatewayResponse === 'object' ? gatewayResponse : { gateway_event: gatewayResponse }),
          financial_request: (prior as any)?.financial_request,
        } : gatewayResponse;
        const tableSession = approved && !payment.financial_account_id
          ? await tx.table_sessions.findFirst({
              where: { store_id: order.store_id, order_id: payment.order_id },
              orderBy: { id: 'desc' },
              select: { id: true },
            })
          : null;
        const chargedAmount = tableSession && !posReservedPayment
          ? this.tableAmountToCorrect(payment, options?.chargedAmount)
          : null;
        const receivedAmount = chargedAmount ?? Number(payment.amount);
        const orderClosed = ['cancelled', 'refunded'].includes(locked.state);
        // QUI-1343 — money that enters now, after its charge was voided. A
        // replayed approval of money already received announces nothing.
        const lateTableMoney = tableSession != null && lateApproval && !addiLate &&
          !(MONEY_RECEIVED_PAYMENT_STATES as readonly string[]).includes(payment.state);
        const exceededBalance = tableSession != null &&
          (!lateApproval || (lateTableMoney && !orderClosed))
          ? await this.exceededTableBalance(tx, payment, receivedAmount) : null;
        const tableOverpaid = exceededBalance != null && !lateApproval;
        const isCredit = order.payment_form === '2';
        // QUI-1360 — late money of a credit check is not an abono either: all of it
        // is customer balance in the books, to be returned or applied from the app.
        const lateCreditMoney = lateTableMoney && isCredit && !reopenClaimed;
        const finalResponse = lateCreditMoney ? { ...response, applied_amount: 0 } : tableOverpaid ? {
          ...(response && typeof response === 'object' && !Array.isArray(response) ? response : { gateway_event: response }),
          reconciliation_required: true,
          reconciliation_reason: 'table_overpaid',
        } : response;
        const cas = await tx.payments.updateMany({
          where: { id: payment.id, order_id: order.id,
            state: lateApproval ? payment.state : { notIn: [...PAYMENT_TERMINAL_STATES] } },
          data: { state: addiLate ? addiPaymentState(addiLate, !orderClosed) : status,
            gateway_response: finalResponse, updated_at: new Date(),
            ...(approved ? { paid_at: new Date() } : {}), ...(options?.extraUpdate ?? {}),
            ...(chargedAmount != null ? { amount: chargedAmount } : {}) },
        });
        if (cas.count === 0) return base;
        // QUI-1360 — surplus of a credit check: customer balance in the books.
        const creditSurplus = tableOverpaid && isCredit
          ? Math.round((receivedAmount - exceededBalance) * 100) / 100 : 0;
        const customerBalance = lateCreditMoney ? receivedAmount : creditSurplus;
        // A late approval is never booked: finance reconciles it by hand.
        let bookedAmount = lateTableMoney ? 0 : receivedAmount;
        let emptiedOrder = false;
        if (lateTableMoney) {
          // Cuentas por cobrar is not told about this money either, so a credit
          // order keeps the same debt there and here until it is reconciled. A
          // closed order keeps the balance its cancellation left.
          if (!orderClosed && !isCredit) {
            await syncOrderBalanceFromPayments(tx, order.id);
          }
        } else if (tableOverpaid) {
          bookedAmount = isCredit
            ? await this.applyOwedCreditPart(tx, payment, exceededBalance, receivedAmount, finalResponse)
            : await this.recognizeOwedPart(tx, payment, exceededBalance, receivedAmount, finalResponse);
          // The money did enter: the order shows it, so it can be refunded.
          await syncOrderBalanceFromPayments(tx, order.id);
        } else if (tableSession && !lateApproval && (isCredit
          // QUI-1360 — a credit check owes money in any state.
          ? !posReservedPayment
          : (TABLE_CHECK_UNPAID_STATES as readonly string[]).includes(locked.state))) {
          await this.settleOpenTableCheck(tx, { ...payment, amount: receivedAmount }, response);
        } else if (approved && !tableSession && !lateApproval && !payment.financial_account_id) {
          // QUI-1311 — the charge was still open when the last item was cancelled.
          const emptied = await bookEmptiedOrderPayment(tx, this.prisma, {
            id: payment.id, order_id: order.id, amount: receivedAmount, gateway_response: finalResponse,
          });
          emptiedOrder = emptied != null;
          if (emptied) await syncOrderBalanceFromPayments(tx, order.id);
        }
        if (posReservedPayment && ['failed', 'cancelled'].includes(status)) {
          // An adopted table/order was promoted before this attempt. A declined
          // digital charge must not cancel it or release its stock/KDS work.
          await tx.orders.updateMany({
            where: { id: order.id, store_id: order.store_id, state: 'pending_payment' },
            data: { state: 'created', updated_at: new Date() },
          });
        }
        return { ...base, transitioned: true, reconciliationRequired: lateApproval,
          posReservedPayment, reopenClaimed, customerBalance, emptiedOrder,
          ...(tableSession && (!lateApproval || lateTableMoney) ? { tablePayment: {
            store_id: order.store_id, order_id: order.id, order_number: order.order_number ?? null,
            table_session_id: tableSession.id, payment_id: payment.id,
            // The surplus of a credit check has its own notice (see below).
            amount: receivedAmount, overpaid: exceededBalance != null && creditSurplus === 0,
            ...(lateTableMoney ? { late: orderClosed ? 'order_closed' as const : 'charge_voided' as const } : {}),
            overpaid_amount: exceededBalance != null && creditSurplus === 0
              ? Math.round((receivedAmount - exceededBalance) * 100) / 100 : 0,
            // QUI-1360 — late money of a credit check is booked: as customer balance.
            unbooked_amount: lateCreditMoney ? 0 : Math.round((receivedAmount - bookedAmount) * 100) / 100,
            ...(lateCreditMoney ? { customer_balance: receivedAmount } : {}),
          } } : {}),
          shouldConfirmOrder: approved && !lateApproval &&
            ['pending_payment', 'processing'].includes(locked.state) &&
            await this.isOrderFullyPaid(tx, payment.order_id) };
      }),
    );
    // «El pago gana siempre»: an approval on a cancelled order that holds
    // service bookings reopens it (audited) and follows the normal paid flow.
    const reopened = result.transitioned && approved && result.reopenClaimed === true &&
      result.orderId != null && result.paymentId != null &&
      await this.reopenCancelledBookingOrder(result.orderId, result.paymentId);
    const moneyEntersSale = result.transitioned && approved && (!result.reconciliationRequired || reopened);
    // Money is recorded independently from delivery. An approval after a local
    // cancellation needs reconciliation, NOT the regular sale-revenue event.
    // QUI-1343 — of a payment above what the table owed, only the owed part is
    // booked: the rest of the sale is already booked by the other payment.
    const nothingToBook = !reopened && result.tablePayment != null &&
      result.tablePayment.unbooked_amount >= result.tablePayment.amount;
    // QUI-1360 — same notice and entry (customer balance) as the surplus of an
    // online abono to a credit sale.
    if (result.customerBalance && result.tablePayment) {
      this.eventEmitter.emit('credit.online_payment_unapplied', {
        store_id: order.store_id,
        organization_id: null,
        store_payment_method_id: initial.store_payment_method_id ?? null,
        customer_id: order.customer_id ?? null,
        order_id: order.id,
        order_number: order.order_number ?? null,
        payment_id: result.tablePayment.payment_id,
        amount: result.tablePayment.amount,
        unapplied_amount: result.customerBalance,
        // Its late arrival is already told by the notice of the table payment.
        ...(result.tablePayment.late ? { already_noticed: true } : {}),
      });
    }
    if (moneyEntersSale && result.paymentId && !nothingToBook) {
      await this.emitPaymentReceivedAccounting(result.paymentId, result.emptiedOrder);
    }
    // A reopened order follows the normal paid flow: nothing to reconcile.
    if (result.tablePayment && !reopened) {
      this.eventEmitter.emit(GATEWAY_TABLE_PAYMENT_EVENT, result.tablePayment);
      // QUI-1458: an open check paid online from the table QR stays in `draft`, so
      // no state change tells it was charged (`confirmOrderPaid` tells the rest).
      if (!result.tablePayment.late && !result.shouldConfirmOrder) {
        requestAutoDelivery(this.eventEmitter, {
          store_id: order.store_id,
          order_id: order.id,
          trigger: 'added',
          whole_order: true,
          only_if_paid: true,
        });
      }
    }
    if (result.orderId && (result.shouldConfirmOrder ||
        (reopened && await this.isOrderFullyPaid(this.prisma.withoutScope() as unknown as Prisma.TransactionClient, result.orderId)))) {
      await this.confirmOrderPaid(result.orderId);
    } else if (result.transitioned && result.orderId && !result.posReservedPayment && ['failed', 'cancelled'].includes(status)) {
      await this.cancelOrderIfOpen(result.orderId, status, gatewayResponse, options?.addi);
    }
    // Only the transition that won the CAS announces the failure, so a replayed
    // webhook never repeats it. Fire-and-forget: it must not alter the payment flow.
    if (result.transitioned && status === 'failed' && result.orderId && result.paymentId) {
      this.emitPaymentFailed(order, initial, result.paymentId, gatewayResponse);
    }
    // Released bookings of a paid order come back (or the admin is alerted).
    // Only the approval that won the payment CAS gets here: a repeated
    // webhook never duplicates bookings, seats or alerts.
    // A late approval of Addi has its own notice, which says what Addi did with the money.
    const toldByAddi = options?.addi === true && result.reconciliationRequired;
    if (result.transitioned && approved && result.orderId && result.paymentId && !toldByAddi) {
      await this.announceLatePaymentBookings(result.orderId, result.paymentId, moneyEntersSale);
    } else if (result.staleReopenClaim && result.orderId && result.paymentId) {
      this.logger.warn(`Late payment ${result.paymentId}: reopen of order ${result.orderId} was claimed but never completed`);
      await this.announceLatePaymentBookings(result.orderId, result.paymentId, false);
    }
    return result;
  }

  /**
   * QUI-1343 — a table check may grow between opening the online payment and
   * paying it. The money that counts is what the gateway charged: returns it
   * when the payment row says something else, or null when nothing changes.
   */
  private tableAmountToCorrect(
    payment: { id: number; amount: unknown },
    charged: number | undefined,
  ): number | null {
    if (charged == null || !(charged > 0)) return null;
    if (Math.round(charged * 100) === Math.round(Number(payment.amount) * 100)) return null;
    this.logger.warn(
      `Payment ${payment.id}: the gateway charged ${charged}, the row had ${Number(payment.amount)}; recording what was charged`,
    );
    return charged;
  }

  /**
   * QUI-1343 — the check may have been paid some other way (cash, another
   * diner's online payment) while this one was in progress at the gateway.
   * Returns what the check owed when the payment exceeds it, or null when it
   * fits. The caller holds the order lock. QUI-1360 — a credit order owes its
   * current debt, net of the abonos from Cuentas por cobrar.
   */
  private async exceededTableBalance(
    tx: Prisma.TransactionClient,
    payment: { id: number; order_id: number },
    amount: number,
  ): Promise<number | null> {
    const row = await tx.orders.findUnique({
      where: { id: payment.order_id },
      select: {
        id: true, store_id: true, grand_total: true, payment_form: true,
        total_paid: true, remaining_balance: true, tip_amount: true,
        refunds: COMPLETED_REFUNDS_NET_SELECT,
      },
    });
    if (!row) return null;
    const order = await withCreditReceivable(tx, row);
    const others = await tx.payments.findMany({
      where: {
        order_id: payment.order_id,
        id: { not: payment.id },
        state: { in: [...SETTLED_PAYMENT_STATES] as payments_state_enum[] },
      },
      select: {
        id: true, state: true, amount: true, withheld_amount: true, paid_at: true, gateway_response: true,
      },
    });
    const owed = tracksCreditDebt(order)
      ? creditOrderBalanceDue(order, others)
      : Math.max(
          Number(order.grand_total ?? 0) - getPaidTowardSale({ ...order, payments: others }).toNumber(),
          0,
        );
    if (amount <= owed + 0.01) return null;
    this.logger.warn(
      `Payment ${payment.id}: received ${amount} but table order ${payment.order_id} only owed ${owed}; marked for reconciliation`,
    );
    return Math.round(owed * 100) / 100;
  }

  /**
   * QUI-1343 — of a payment above the balance, keeps the sale of the part that
   * was owed. Returns what will be booked: 0 when nothing was owed or when the
   * share does not add up (booking the order totals would repeat the sale).
   */
  private async recognizeOwedPart(
    tx: Prisma.TransactionClient,
    payment: { id: number; order_id: number },
    owed: number,
    received: number,
    response: unknown,
  ): Promise<number> {
    if (!(owed > 0)) return 0;
    const sale = await resolvePaymentReceivedSaleFields(tx, {
      order_id: payment.order_id,
      payment_id: payment.id,
      amount: owed,
    });
    if (!saleShareMatches(sale, owed)) return 0;
    await tx.payments.update({
      where: { id: payment.id },
      data: {
        gateway_response: withOverpaidSale(response, sale, Math.round((received - owed) * 100) / 100),
      },
    });
    return owed;
  }

  /**
   * QUI-1360 — same for a credit check, whose sale is already booked against
   * the receivable: the owed part lowers the debt (`applied_amount`, as in an
   * online abono) and the rest is left to reconcile.
   */
  private async applyOwedCreditPart(
    tx: Prisma.TransactionClient,
    payment: { id: number; order_id: number },
    owed: number,
    received: number,
    response: unknown,
  ): Promise<number> {
    const sale = await resolvePaymentReceivedSaleFields(tx, {
      order_id: payment.order_id,
      payment_id: payment.id,
      amount: owed,
    });
    await tx.payments.update({
      where: { id: payment.id },
      data: {
        gateway_response: {
          ...withOverpaidSale(response, sale, Math.round((received - owed) * 100) / 100),
          applied_amount: owed,
        },
      },
    });
    return owed;
  }

  /**
   * QUI-1343 — a gateway payment leaves the table check open, so the check may
   * still grow. Under the same order lock: keep what THIS payment
   * recognizes, so a later balance only recognizes what is missing, and write
   * the balance, so the order never shows a debt that was already paid.
   */
  private async settleOpenTableCheck(
    tx: Prisma.TransactionClient,
    payment: { id: number; order_id: number; amount: unknown },
    response: unknown,
  ): Promise<void> {
    const sale = await resolvePaymentReceivedSaleFields(tx, {
      order_id: payment.order_id,
      payment_id: payment.id,
      amount: Number(payment.amount),
    });
    await tx.payments.update({
      where: { id: payment.id },
      data: { gateway_response: withRecognizedSale(response, sale) },
    });
    await syncOrderBalanceFromPayments(tx, payment.order_id);
  }

  /** Announces a payment declined by the gateway (`payment.failed`). Never throws. */
  private emitPaymentFailed(
    order: { id: number; store_id: number; order_number?: string | null; customer_id?: number | null },
    payment: { amount?: unknown },
    paymentId: number,
    gatewayResponse: unknown,
  ): void {
    try {
      const raw = gatewayResponse as Record<string, any> | null;
      const candidates = [
        raw?.transaction?.status_message,
        raw?.status_message,
        raw?.message,
        raw?.error?.message,
      ];
      const reason = candidates.find((c) => typeof c === 'string' && c.trim() !== '') ?? null;
      this.eventEmitter.emit('payment.failed', {
        store_id: order.store_id,
        order_id: order.id,
        order_number: order.order_number ?? null,
        payment_id: paymentId,
        amount: payment.amount != null ? Number(payment.amount) : null,
        reason,
        customer_id: order.customer_id ?? null,
      });
    } catch (error) {
      this.logger.warn(`payment.failed emit failed for payment ${paymentId}: ${(error as Error).message}`);
    }
  }

  /**
   * «El pago gana siempre» only reopens an order that the payment flow itself
   * cancelled and that never received money:
   *  - its LAST cancellation was the automatic one on a failed/declined
   *    payment (`bookings_auto_released` with reason `payment_*`, written in the
   *    same transaction, after its `state_changed → cancelled`). An order the
   *    team cancelled stays cancelled and the payment goes to reconciliation,
   *    with an alert to the admin.
   *  - no refund, no payment that is or was received (`succeeded`, `captured`,
   *    `partially_refunded`, `refunded`, or any `paid_at`), and no
   *    `payment_registered`/`refund_created` history: a charged-then-cancelled
   *    order would otherwise record its revenue twice.
   *  - it still has service bookings.
   */
  private async isReopenableBookingOrder(
    tx: Prisma.TransactionClient,
    storeId: number,
    orderId: number,
    paymentId: number,
  ): Promise<boolean> {
    const lastCancel = await tx.order_events.findFirst({
      where: { store_id: storeId, order_id: orderId, event_type: 'state_changed', to_state: 'cancelled' },
      orderBy: { id: 'desc' },
      select: { id: true },
    });
    const lastAutoRelease = await tx.order_events.findFirst({
      where: { store_id: storeId, order_id: orderId, event_type: 'bookings_auto_released' },
      orderBy: { id: 'desc' },
      select: { id: true, payload: true },
    });
    const reason = lastAutoRelease?.payload && typeof lastAutoRelease.payload === 'object' &&
      !Array.isArray(lastAutoRelease.payload)
      ? (lastAutoRelease.payload as Record<string, unknown>).reason : null;
    const automaticCancel = lastAutoRelease != null && typeof reason === 'string' &&
      reason.startsWith('payment_') && (lastCancel == null || lastAutoRelease.id > lastCancel.id);
    if (!automaticCancel) return false;
    const moneyReceived = await tx.payments.count({
      where: {
        order_id: orderId,
        orders: { store_id: storeId },
        OR: [
          { id: { not: paymentId }, state: { in: [...MONEY_RECEIVED_PAYMENT_STATES] } },
          { paid_at: { not: null } },
        ],
      },
    });
    if (moneyReceived > 0) return false;
    const refunds = await tx.refunds.count({ where: { order_id: orderId, orders: { store_id: storeId } } });
    if (refunds > 0) return false;
    const moneyHistory = await tx.order_events.count({
      where: { store_id: storeId, order_id: orderId, event_type: { in: ['payment_registered', 'refund_created'] } },
    });
    if (moneyHistory > 0) return false;
    return (await tx.bookings.count({ where: { store_id: storeId, order_id: orderId } })) > 0;
  }

  /**
   * «El pago gana siempre» (#1512): a gateway approval on a `cancelled` order
   * with service bookings reopens it through the audited `reactivateOrder`
   * instead of leaving the money for reconciliation. Only when no other
   * payment was settled on it (that money is the desk's) and not on refunded
   * orders. The payment drops its reconciliation flag so a replay resumes the
   * normal confirmation. Never throws: on failure the payment keeps its
   * reconciliation flag and the admin is alerted by the bookings listener.
   */
  private async reopenCancelledBookingOrder(orderId: number, paymentId: number): Promise<boolean> {
    const client = this.prisma.withoutScope();
    try {
      const order = await client.orders.findUnique({ where: { id: orderId }, select: { store_id: true, state: true } });
      if (!order || order.state !== 'cancelled') return false;
      await this.storeContextRunner.runInStoreContext(order.store_id, () =>
        this.orderFlowService.reactivateOrder(orderId, {
          reason: `Pago en línea aprobado después de cancelar el pedido (pago #${paymentId})`,
        }),
      );
      const payment = await client.payments.findUnique({ where: { id: paymentId }, select: { gateway_response: true } });
      const prior = payment?.gateway_response && typeof payment.gateway_response === 'object' &&
        !Array.isArray(payment.gateway_response) ? payment.gateway_response as Record<string, unknown> : {};
      await client.payments.updateMany({
        where: { id: paymentId, state: { in: ['succeeded', 'captured'] } },
        data: {
          gateway_response: { ...prior, reconciliation_required: false,
            reconciliation_resolution: 'order_reopened_by_late_payment' } as Prisma.InputJsonValue,
          updated_at: new Date(),
        },
      });
      this.logger.log(`Late payment ${paymentId}: cancelled order ${orderId} reopened`);
      return true;
    } catch (error: unknown) {
      this.logger.error(
        `Late payment ${paymentId}: order ${orderId} could not be reopened, kept for reconciliation: ${
          error instanceof Error ? error.message : error
        }`,
      );
      return false;
    }
  }

  /**
   * Hands an approved order with released bookings to the reservations domain:
   * a fully paid order gets its bookings back (or the admin is alerted); a
   * payment left on an order that is still cancelled (cancelled by the team,
   * already charged, or a reopen that failed) alerts the admin.
   */
  private async announceLatePaymentBookings(orderId: number, paymentId: number, moneyEntersSale: boolean): Promise<void> {
    try {
      const client = this.prisma.withoutScope();
      const order = await client.orders.findUnique({ where: { id: orderId }, select: { store_id: true, state: true } });
      if (!order) return;
      const stillCancelled = order.state === 'cancelled';
      if (!stillCancelled && !moneyEntersSale) return;
      // A partial payment (deposit/abono) does not bring bookings back: only
      // an order that ended fully paid gets its released bookings again.
      if (!stillCancelled &&
          !(await this.isOrderFullyPaid(client as unknown as Prisma.TransactionClient, orderId))) return;
      const bookings = await client.bookings.count({
        where: stillCancelled
          ? { store_id: order.store_id, order_id: orderId }
          : { store_id: order.store_id, order_id: orderId, status: 'cancelled' },
      });
      if (bookings === 0) return;
      this.eventEmitter.emit(LATE_PAYMENT_BOOKINGS_EVENT, {
        store_id: order.store_id,
        order_id: orderId,
        payment_id: paymentId,
        order_reopened: !stillCancelled,
      });
    } catch (error: unknown) {
      this.logger.error(
        `Late payment ${paymentId}: announcing order ${orderId} bookings failed: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  /** Internal settlement of an idempotent wallet ledger debit tied to one reserved payment. */
  async settleReservedWalletPayment(paymentId: number, transactionId: string): Promise<void> {
    const client = this.prisma.withoutScope();
    const payment = await client.payments.findUnique({
      where: { id: paymentId },
      include: { orders: true, store_payment_method: { include: { system_payment_method: true } } },
    });
    const marker = payment?.gateway_response as Record<string, unknown> | null;
    const walletTx = await client.wallet_transactions.findFirst({
      where: { reference_type: 'payment', reference_id: paymentId, type: 'debit', state: 'completed' },
      include: { wallet: true },
    });
    if (!payment || !walletTx || payment.store_payment_method?.system_payment_method?.type !== 'wallet' ||
        marker?.pos_reserved_payment !== true || marker?.wallet_id !== walletTx.wallet_id ||
        payment.gateway_reference !== `pos_wallet_${payment.orders.store_id}_${payment.order_id}_${payment.id}` ||
        walletTx.wallet.store_id !== payment.orders.store_id ||
        walletTx.wallet.customer_id !== payment.orders.customer_id ||
        !walletTx.amount.equals(payment.amount) || transactionId !== `wallet_${walletTx.id}`) {
      throw new Error('Wallet ledger does not match this reserved POS payment');
    }
    await this.updatePaymentStatus(payment.gateway_reference, 'succeeded', {
      wallet_transaction_id: walletTx.id,
      balance_after: walletTx.balance_after.toString(),
    }, { matchedPayment: payment, extraUpdate: { transaction_id: transactionId } });
  }

  /** A pre-debit validation rejection may reopen a reservation only if no wallet ledger exists. */
  async rejectReservedWalletPayment(paymentId: number, reason: string): Promise<void> {
    const client = this.prisma.withoutScope();
    const payment = await client.payments.findUnique({
      where: { id: paymentId },
      include: { orders: true, store_payment_method: { include: { system_payment_method: true } } },
    });
    if (!payment || payment.store_payment_method?.system_payment_method?.type !== 'wallet' ||
        (payment.gateway_response as Record<string, unknown> | null)?.pos_reserved_payment !== true ||
        payment.gateway_reference !== `pos_wallet_${payment.orders.store_id}_${payment.order_id}_${payment.id}`) {
      throw new Error('Not a reserved POS wallet payment');
    }
    await this.updatePaymentStatus(payment.gateway_reference, 'failed',
      { rejection_reason: reason, pos_reserved_payment: true },
      { matchedPayment: payment });
  }

  /**
   * `countReturnedCharges`: a charge given back without its products still counts
   * as paid. Only to decide whether a declined attempt may cancel the order.
   */
  private async isOrderFullyPaid(
    tx: Prisma.TransactionClient,
    orderId: number,
    { countReturnedCharges = false } = {},
  ): Promise<boolean> {
    const row = await tx.orders.findUnique({
      where: { id: orderId },
      include: {
        payments: true,
        refunds: COMPLETED_REFUNDS_NET_SELECT,
      },
    });
    if (!row || row.active_financial_split_id) return false;
    const order = await withCreditReceivable(tx, row);
    // QUI-1360 — the abonos from Cuentas por cobrar are not in `payments`.
    if (tracksCreditDebt(order)) return creditOrderBalanceDue(order, order.payments) <= 0.01;
    if (!countReturnedCharges) return isOrderFullyPaid(order);
    // What went back with its products counts too, once: lines that left before
    // delivery already lowered the total.
    const withProducts = { refunds: (order.refunds ?? []).filter((refund) => refund.refund_items?.length) };
    const { refunded } = refundedBeforeDelivery(withProducts.refunds);
    return isOrderFullyPaid(
      order,
      getSettledOrderAmount(order)
        .plus(getCompletedRefundAmount(withProducts))
        .minus(refunded.times(2)),
    );
  }

  /**
   * Cancels the order (releases stock, fires events, audit log) only if it's
   * in an open state. Compare-and-swap on order state lives inside
   * `OrderFlowService.cancelOrder`. Wrapped in store context because that
   * service expects tenant context for scoped queries.
   */
  private async cancelOrderIfOpen(
    orderId: number,
    paymentStatus: string,
    gatewayResponse: any,
    addi = false,
  ): Promise<void> {
    try {
      const client = this.prisma.withoutScope();
      const order = await client.orders.findUnique({
        where: { id: orderId },
        include: {
          payments: { select: { state: true, gateway_response: true } },
          order_items: { select: { cancelled_at: true, quantity: true, refunded_qty: true } },
        },
      });
      if (!order || order.active_financial_split_id) return;
      // QUI-1311 — una orden sin ítems activos no se cierra sola: la persona
      // elige entre cancelarla y seguir vendiendo.
      if (isEmptiedOrder(order)) return;
      if (!(ORDER_OPEN_STATES as readonly string[]).includes(order.state)) {
        return;
      }

      // QUI-1406 — un abono u otro cobro pendiente: la orden sigue viva y la decide
      // la tienda. Con la orden bloqueada se mira otra vez.
      if (addi && !isLeftUnpaidByAddi(order)) return;

      // Otro pago ya la cubre: cancelarla le devolvería al cliente un cobro bueno.
      if (await this.isOrderFullyPaid(client as unknown as Prisma.TransactionClient, orderId,
        { countReturnedCharges: true })) return;

      const reason =
        gatewayResponse?.transaction?.status_message ||
        `Payment ${paymentStatus}`;

      await this.storeContextRunner.runInStoreContext(
        order.store_id,
        async () => {
          await this.orderFlowService.cancelOrder(orderId, { reason }, false, {
            autoReleaseReason: `payment_${paymentStatus}`,
            ...(addi
              ? {
                  assertStillCancelable: (fresh: Parameters<typeof isLeftUnpaidByAddi>[0]) => {
                    if (!isLeftUnpaidByAddi(fresh)) throw new Error('it has another payment now');
                  },
                }
              : {}),
          });
        },
      );
      this.logger.log(
        `Order ${orderId} auto-cancelled via OrderFlowService due to payment ${paymentStatus}`,
      );
    } catch (cancelErr) {
      this.logger.warn(
        `Failed to auto-cancel order ${orderId}: ${cancelErr.message}`,
      );
    }
  }

  /**
   * C4 — emits `payment.received` for the accounting pipeline after a
   * webhook-driven payment transition to a successful state.
   *
   * Closes the gap that payments confirmed by webhook (Wompi ecommerce,
   * Stripe, PayPal, bank transfer) never emitted `payment.received`, so no
   * auto-entry was created for those sales. The POS path
   * (`payments.service.ts`) and the dispatch-route cash-settlement path
   * (`cash-settlement.service.ts`) already emit it — this brings webhooks in
   * line.
   *
   * Idempotency:
   *   - Caller-side: the compare-and-swap in `updatePaymentStatus` ensures
   *     we only call this helper once per payment state transition. A second
   *     concurrent webhook will hit `cas.count === 0` and return
   *     `transitioned: false` before reaching this code path.
   *   - Accounting-service-side: `createAutoEntry` has its own
   *     application-level duplicate guard keyed by
   *     `(organization_id, source_type='payment.received',
   *     source_id=payment_id, accounting_entity_id)`. A misbehaving caller
   *     that invokes the emit twice would resolve to the existing entry
   *     instead of creating a duplicate (race-susceptible under heavy
   *     concurrency but safe under our CAS + single-webhook semantics).
   *
   * Wompi payments never touch the physical cash register
   * (`cash_register_movements` is left untouched) — the auto-entry mapping
   * resolves via `resolveCashBankKey` to `payment.received.bank` (PUC 1110),
   * not `payment.received.cash` (PUC 1105).
   *
   * Errors are caught locally so a malformed payment row (missing order,
   * missing `system_payment_method`, transient Prisma failure) cannot poison
   * the webhook response — the gateway would otherwise retry, and the
   * accounting service's race-susceptible duplicate guard could
   * theoretically let a second entry slip through.
   */
  private async emitPaymentReceivedAccounting(paymentId: number, emptiedOrder = false): Promise<void> {
    let financial = false;
    let reservedPos = false;
    try {
      const client = this.prisma.withoutScope();
      const payment = await client.payments.findUnique({
        where: { id: paymentId },
        include: {
          store_payment_method: {
            include: { system_payment_method: true },
          },
          orders: {
            include: {
              stores: { select: { organization_id: true } },
            },
          },
        },
      });

      if (!payment || !payment.orders) {
        this.logger.warn(
          `Cannot emit payment.received: payment ${paymentId} or its order not found`,
        );
        return;
      }

      const order = payment.orders;
      const storeId = order.store_id;
      if (payment.financial_account_id) {
        financial = true;
        if (!this.financialAccounts) throw new Error('Financial account reconciliation provider unavailable');
        await this.storeContextRunner.runInStoreContext(storeId, () => this.financialAccounts!.reconcilePayment(payment.id));
        return;
      }

      // Tax breakdown (typed per fiscal type so accounting posts one journal
      // line per type: IVA → 2408, INC → 2436, ICA → 241205). Mirrors the
      // POS path in `payments.service.ts` so the listener payload is
      // shape-compatible regardless of origin.
      //
      // F-111 (CP-pos-exclusive-tax-double-charge) — mismo tratamiento que
      // `payments.service.ts`: se trae `total_price` de la línea y
      // `tax_rate` (ya fracción, `Decimal(6,5)`, no dividir) de cada
      // impuesto para que `buildTaxBreakdown` pueda armar la compuerta de
      // detección de `AutoEntryService.resolveTaxLines`.
      const orderItemsWithTaxes = await client.order_items.findMany({
        // Cancelled lines keep their tax rows, but the order totals exclude them.
        where: { order_id: order.id, cancelled_at: null },
        select: {
          total_price: true,
          // Descuento de orden: ver `buildOrderSaleTaxPayload`.
          discount_amount: true,
          quantity: true,
          tax_amount_item: true,
          weight: true,
          price_unit_quantity: true,
          // `is_inclusive` no se lee: `total_price` ya es el NETO en
          // ambas ramas del escritor. Ver el comentario extenso en
          // `payments.service.ts`.
          order_item_taxes: {
            select: { tax_type: true, tax_amount: true, tax_rate: true },
          },
        },
      });
      // Impuesto del envío (copia congelada en la orden): el helper
      // compartido con el POS separa el flete NETO (414505) del impuesto
      // (2408/2436) y lo suma al desglose. Antes este emisor omitía
      // `shipping_amount`: el asiento de una orden con envío no cuadraba.
      const sale_tax = buildOrderSaleTaxPayload({
        product_tax_rows: orderItemsWithTaxes.flatMap((item) =>
          (item.order_item_taxes || []).map((tax) => ({
            ...tax,
            // F-111 — misma regla documentada en `payments.service.ts`: la
            // base de cada impuesto de la línea es el `total_price` completo
            // de esa línea.
            taxable_amount: Number(item.total_price || 0),
          })),
        ),
        order,
        order_items: orderItemsWithTaxes,
      });
      reservedPos =
        (payment.gateway_response as Record<string, unknown> | null)?.pos_reserved_payment === true;
      // QUI-1343 — a table check already stored, under the order lock, what this
      // payment recognizes: the entry must say exactly the same.
      const recognized = readRecognizedSale(payment.gateway_response, Number(payment.amount));
      const booked = bookedPaymentAmount(payment.gateway_response, Number(payment.amount));
      // QUI-1397 — paga otra vez una parte devuelta: asienta solo esa parte.
      const again =
        recognized || reservedPos
          ? null
          : await this.returnedSaleShare(
              client, order.id, payment.id, booked, booked >= Number(order.grand_total),
            );
      const saleShare = recognized
        ? {
            ...recognized,
            tax_breakdown:
              Math.round(recognized.tax_amount * 100) === Math.round(sale_tax.tax_amount * 100)
                ? sale_tax.tax_breakdown
                : (recognized.tax_breakdown ?? []),
          }
        : reservedPos
        ? await resolvePaymentReceivedSaleFields(client, {
            order_id: order.id,
            payment_id: payment.id,
            amount: Number(payment.amount),
          })
        : again;
      if (saleShare && !recognized && !again) {
        const shareCents = Math.round((
          saleShare.subtotal_amount - saleShare.discount_amount +
          saleShare.tax_amount + (saleShare.shipping_amount ?? 0) + saleShare.tip_amount
        ) * 100);
        if (shareCents !== Math.round(Number(payment.amount) * 100) ||
            (saleShare.tax_amount > 0 && sale_tax.tax_breakdown.length > 0 &&
              !saleShare.tax_breakdown?.length &&
              Number(payment.amount) < Number(order.grand_total))) {
          throw new Error(`Reserved POS payment ${payment.id} has an unreconciled sale share`);
        }
      }

      const systemPaymentMethod =
        payment.store_payment_method?.system_payment_method;
      const paymentMethodLabel =
        systemPaymentMethod?.display_name ||
        systemPaymentMethod?.type ||
        (payment.store_payment_method_id
          ? `method_${payment.store_payment_method_id}`
          : 'webhook');

      this.eventEmitter.emit('payment.received', {
        payment_id: payment.id,
        store_id: storeId,
        organization_id: order.stores?.organization_id,
        order_id: order.id,
        order_number: order.order_number,
        amount: booked,
        ...(booked !== Number(payment.amount) ? { received_amount: Number(payment.amount) } : {}),
        ...(emptiedOrder ? { emptied_order: true } : {}),
        subtotal_amount: saleShare?.subtotal_amount ?? Number(order.subtotal_amount || 0),
        tax_amount: saleShare?.tax_amount ?? sale_tax.tax_amount,
        shipping_amount: saleShare?.shipping_amount ?? sale_tax.shipping_amount,
        tax_breakdown: saleShare?.tax_breakdown ?? sale_tax.tax_breakdown,
        // Webhooks do not compute suffered withholding on the fly (the POS
        // path resolves it via `WithholdingFlow.resolveSuffered` inside its
        // transaction). Leave the breakdown empty; the listener + auto-entry
        // handle `undefined` / `[]` as "no withholding lines".
        withholding_breakdown: [],
        // Parte de BASE del descuento de orden (impuesto neto proyectado).
        discount_amount: saleShare?.discount_amount ?? sale_tax.discount_amount,
        tip_amount: saleShare?.tip_amount ?? Number(order.tip_amount || 0),
        currency: payment.currency || order.currency || 'COP',
        payment_method: paymentMethodLabel,
        // Webhooks have no end-user context (no JWT user, no POS cashier).
        // `user_id` stays undefined intentionally — the auto-entry service
        // stores `null` in `accounting_entries.created_by_user_id`.
        customer: order.customer_id
          ? { id: Number(order.customer_id) }
          : undefined,
      });

      this.logger.log(
        `payment.received emitted for webhook payment ${payment.id} (order ${order.id}, method=${paymentMethodLabel})`,
      );
    } catch (error) {
      if (financial) throw error;
      if (reservedPos) {
        // Money may already be captured. Do not emit a false ledger entry;
        // leave a durable reconciliation flag for finance/support instead.
        try {
          await this.prisma.withoutScope().$executeRaw`
            UPDATE payments
            SET gateway_response = COALESCE(gateway_response, '{}'::jsonb) ||
              '{"reconciliation_required":true,"reconciliation_reason":"pos_reserved_sale_share"}'::jsonb
            WHERE id = ${paymentId}
          `;
        } catch (markError) {
          this.logger.error(`Could not mark payment ${paymentId} for accounting reconciliation: ${String(markError)}`);
        }
      }
      this.logger.error(
        `Failed to emit payment.received for webhook payment ${paymentId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  /**
   * QUI-1397 — parte de la venta que cobra un pago menor que la orden, cuando la
   * orden devolvió antes un cobro sin productos y volvió a deberlo o lo dejó como
   * descuento. En ese último caso también aplica a un pago igual al total (`whole`): el
   * cobro devuelto ya asentó su propina y su envío. `null` = asienta lo de siempre.
   */
  private async returnedSaleShare(
    client: Prisma.TransactionClient | ReturnType<StorePrismaService['withoutScope']>,
    order_id: number,
    payment_id: number,
    amount: number,
    whole: boolean,
  ): Promise<PaymentReceivedSaleFields | null> {
    const refunds = await client.refunds?.findMany({
      where: { order_id, state: 'completed' },
      select: { gateway_response: true, order_discount_amount: true },
    });
    const applies = refunds?.some(
      (row) =>
        Number(row.order_discount_amount ?? 0) > 0 ||
        (!whole && readReturnedCharge(row.gateway_response)?.left_debt),
    );
    if (!applies) return null;
    const sale = await resolvePaymentReceivedSaleFields(client, { order_id, payment_id, amount });
    return saleShareMatches(sale, amount) && (!sale.tax_amount || sale.tax_breakdown?.length)
      ? sale
      : null;
  }

  /**
   * Reads the order + its payments and, if total paid >= grand_total AND the
   * order is still in `pending_payment`, drives the order to its paid state
   * via `OrderFlowService.confirmPayment`.
   *
   * `tx` (optional) is the Prisma transaction client. When passed we use it
   * for the payment-aggregate read so the read sees the just-updated payment
   * row within the same snapshot. `OrderFlowService.confirmPayment` ALWAYS
   * runs outside this tx (it manages its own tx + events + audit), so we
   * never nest transactions and never deadlock on row locks.
   *
   * Returns `true` when confirmPayment was invoked (caller may want to log).
   */
  private async updateOrderStatus(
    orderId: number,
    tx?: Prisma.TransactionClient,
  ): Promise<boolean> {
    try {
      const client = tx ?? this.prisma.withoutScope();
      const order = await client.orders.findUnique({
        where: { id: orderId },
        include: {
          payments: true,
        },
      });

      if (!order) {
        return false;
      }

      const totalPaid = order.payments
        .filter((p: any) => p.state === 'succeeded' || p.state === 'captured')
        .reduce((sum: number, p: any) => sum + Number(p.amount), 0);

      if (totalPaid < Number(order.grand_total)) {
        return false;
      }

      if (order.state !== 'pending_payment') {
        return false;
      }

      // IMPORTANT: do NOT call OrderFlowService.confirmPayment from inside
      // an open `$transaction`. confirmPayment opens its own tx and would
      // deadlock against the row locks we hold on the payment row. Instead,
      // when `tx` is provided, we return `true` and let the caller invoke
      // confirmPayment after the tx commits.
      if (tx) {
        return true;
      }

      // No outer tx — safe to invoke OrderFlowService directly.
      await this.storeContextRunner.runInStoreContext(
        order.store_id,
        async () => {
          await this.orderFlowService.confirmPayment(orderId, {
            source: 'webhook',
          });
        },
      );
      this.logger.log(
        `Order ${orderId} payment confirmed via OrderFlowService`,
      );
      return true;
    } catch (error) {
      this.logger.error(
        `Error updating order status: ${error.message}`,
        error.stack,
      );
      return false;
    }
  }

  /**
   * Invokes OrderFlowService.confirmPayment in store context. Used after
   * the payment-update tx commits so we don't nest transactions.
   */
  private async confirmOrderPaid(orderId: number): Promise<void> {
    try {
      const client = this.prisma.withoutScope();
      const order = await client.orders.findUnique({ where: { id: orderId } });
      if (!order) return;
      if (!['pending_payment', 'processing'].includes(order.state)) return;

      await this.storeContextRunner.runInStoreContext(
        order.store_id,
        async () => {
          // OrderFlow owns the post-commit table projection, including repair
          // on a processing-state replay. Let its failure reach handleWebhook
          // so dedup is released; the terminal payment CAS prevents a second
          // monetary receipt when the gateway retries.
          const confirmed = await this.orderFlowService.confirmPayment(
            orderId,
            { source: 'webhook' },
          );
          if (!confirmed || !['processing', 'shipped'].includes(confirmed.state)) return;

          // El dinero acaba de ENTRAR: éste es el punto donde el inventario
          // del carril digital diferido puede salir. Ver
          // `commitConfirmedPosStock`. Va inmediatamente después de
          // `confirmPayment` (el pago ya es `succeeded` y la orden dejó
          // `pending_payment`) y antes de cerrar la mesa o mandar la factura,
          // porque el movimiento de stock es el hecho económico y esos dos son
          // consecuencias. Un fallo de entrega no deshace el dinero recibido.
          await this.commitConfirmedPosStock(orderId);

          // Venta presencial (POS o mesa QR `dine_in`, ver `isPresentialPosSale`)
          // con confirmación aplicada: `confirmPayment` ya disparó
          // `POS_SALE_COMPLETED_EVENT` con la MISMA compuerta y
          // `PosSaleCompletedListener` es el único dueño de su emisión
          // (crea/valida/transmite respetando `invoicing.pos.auto_emit`, y marca
          // `fiscal_alert_code` si falla). Enviar aquí también la misma factura
          // correría en paralelo con el listener: `InvoiceFlowService.send`
          // no tiene CAS y la transmitiría dos veces.
          if (
            isPresentialPosSale(order) &&
            (confirmed as any).payment_confirmation_applied === true
          ) {
            return;
          }

          // A.3 CP-facturacion-fixes (ADR-03): web auto-send on payment
          // confirmation, parity with POS auto_emit. Best-effort inside the
          // store context: never throws into the confirmation path.
          await this.autoSendOrderInvoice(
            orderId,
            order.channel,
            order.delivery_type,
          );
        },
      );
      this.logger.log(
        `Order ${orderId} payment confirmed via OrderFlowService`,
      );
    } catch (err) {
      this.logger.error(
        `Failed to confirm order ${orderId} after payment: ${err.message}`,
        err.stack,
      );
      throw err;
    }
  }

  /**
   * Ancla del consumo de stock para el carril de pago DIFERIDO a pasarela.
   *
   * `PaymentsService.processPosPayment` ya no descuenta stock cuando el método
   * es digital (`wompi` / `wallet`): en ese momento el pago sólo está
   * PROMETIDO y la orden queda en `pending_payment`. El inventario sale aquí,
   * cuando el gateway confirma el cargo — un solo hecho económico, un solo
   * movimiento.
   *
   * La compuerta reproduce, contra la orden PERSISTIDA, el mismo predicado que
   * el POS evaluaba al cobrar (`isDirectDeliveryFinished`):
   *
   *  - `channel = 'pos'` — sólo el mostrador da por entregada la mercancía al
   *    cobrar. Una orden de ecommerce conserva su reserva hasta que el flujo
   *    de orden llega a `finished`; consumirla aquí sería adelantar la salida
   *    de un pedido que todavía no se despachó.
   *  - `delivery_type ≠ home_delivery` — el domicilio difiere la entrega al
   *    despacho.
   *  - sin líneas serializadas (QUI-431) — el serializado se cobra pero se
   *    entrega por remisión, con su propio ciclo de seriales.
   *
   * `requires_payment` no se reevalúa: un pago digital sólo existe si era
   * verdadero (ver `isDeferredDigitalMethod`, que devuelve `false` sin él).
   *
   * Idempotente por construcción: `commitOrderDelivery` reclama cada línea con
   * un UPDATE condicional sobre `order_items.inventory_committed`, así que ni
   * un webhook repetido, ni una orden que más tarde alcance `finished`, ni una
   * orden legada que ya descontó al cobrar vuelven a mover stock.
   *
   * `blockOnInsufficient: false` — a diferencia del cobro en banda, aquí el
   * dinero YA entró y la transacción del pago ya commiteó: lanzar
   * `INV_STOCK_002` no desharía el cargo, sólo dejaría el libro peor (plata
   * adentro, mercancía sin mover). Con «Permitir sobreventa» el faltante deja
   * el físico en negativo, igual que los demás cobros (QUI-1365); sin ella se
   * descuenta con piso 0 y queda logueado como alerta para conciliar. En el
   * caso normal no hay faltante: la reserva creada al cobrar sigue activa y
   * `commitOrderDelivery` la libera antes de asignar.
   *
   * Un fallo se registra para conciliación y se propaga al llamador. La
   * pasarela puede recibir ACK según su controlador; esto no promete retry
   * automático. Un replay puede reanudar sin duplicar el cobro ni el claim.
   */
  private async commitConfirmedPosStock(orderId: number): Promise<void> {
    try {
      const order = await this.prisma.withoutScope().orders.findUnique({
        where: { id: orderId },
        select: {
          id: true,
          store_id: true,
          channel: true,
          delivery_type: true,
          order_items: {
            select: {
              products: { select: { requires_serial_numbers: true } },
            },
          },
        },
      });
      if (!order) return;

      if (order.channel !== order_channel_enum.pos) return;
      if (order.delivery_type === order_delivery_type_enum.home_delivery) {
        return;
      }
      const hasSerialized = (order.order_items ?? []).some(
        (item) => item.products?.requires_serial_numbers === true,
      );
      if (hasSerialized) return;

      const policy = await this.stockValidator?.resolveInventoryPolicy(order.store_id);
      const allowOversell = policy?.allowOversell === true;

      const commit = await this.orderStockCommit.commitOrderDelivery(orderId, {
        movementType: 'sale',
        blockOnInsufficient: false,
        allowNegativeOnShortfall: allowOversell,
        consumeSerials: true,
        reason: DIGITAL_PAYMENT_SALE_NOTE,
        onShortfall: (item) => {
          const detail =
            `${item.product_name} (producto ${item.product_id}, variante ${item.product_variant_id ?? 'base'}): ` +
            `requerido ${item.requested}, disponible ${item.available}.`;
          if (allowOversell) {
            this.logger.warn(`Order ${orderId}: sobreventa permitida al confirmar pago digital — ${detail}`);
            return;
          }
          this.logger.error(
            `Order ${orderId}: faltante al confirmar pago digital — ${detail} Conciliar inventario.`,
          );
        },
      });

      await this.recordStockReconciliation(orderId, null);
      if (commit.committedItemCount > 0) {
        this.logger.log(
          `Order ${orderId}: stock consumido tras confirmación del gateway — ` +
            `${commit.committedItemCount} línea(s), costo ${commit.totalCost}`,
        );
      }
    } catch (err: any) {
      await this.recordStockReconciliation(orderId, err.message);
      this.logger.error(
        `Order ${orderId}: falló el consumo de stock tras confirmar el pago digital: ${err.message}`,
        err.stack,
      );
      throw err;
    }
  }

  /** Persistent, order-scoped recovery signal; a warning alone is not a queue. */
  private async recordStockReconciliation(orderId: number, error: string | null): Promise<void> {
    try {
      await this.prisma.$transaction(async (tx) => {
        const initial = await tx.orders.findFirst({ where: { id: orderId }, select: { store_id: true } });
        if (!initial) return;
        await lockOrderLifecycle(tx, orderId, initial.store_id);
        const order = await tx.orders.findFirst({ where: { id: orderId }, select: { internal_notes: true } });
        let notes: Record<string, any> = {};
        try { notes = order?.internal_notes ? JSON.parse(order.internal_notes) : {}; }
        catch { notes = { notes: order?.internal_notes ?? '' }; }
        if (!notes || typeof notes !== 'object' || Array.isArray(notes)) notes = { notes: order?.internal_notes ?? '' };
        const metadata = notes._flow_metadata ?? {};
        if (error === null && !metadata.stock_reconciliation_required) return;
        await tx.orders.updateMany({
          where: { id: orderId, store_id: initial.store_id },
          data: { internal_notes: JSON.stringify({ ...notes, _flow_metadata: {
            ...metadata, stock_reconciliation_required: error !== null,
            stock_reconciliation_error: error, stock_reconciliation_at: new Date().toISOString(),
          } }) },
        });
      });
    } catch (recordError) {
      this.logger.error(`Order ${orderId}: failed to persist stock reconciliation: ${(recordError as Error).message}`);
    }
  }

  /**
   * A.3 CP-facturacion-fixes (ADR-03) — best-effort DIAN auto-send for the order
   * invoice once its payment is confirmed. Runs inside the store context, AFTER
   * `confirmPayment`, and NEVER throws: every failure lands on
   * `orders.fiscal_alert_code` (null = clean) plus a warn log.
   *
   * Safety notes: only the CAS-winning webhook reaches here (single owner);
   * `validate()` assigns the consecutive (A.1), so unpaid orders still burn
   * nothing; on any error the invoice is reread — a concurrent manual send that
   * accepted it meanwhile clears the flag instead of raising a false alarm.
   */
  private async autoSendOrderInvoice(
    orderId: number,
    channel: order_channel_enum,
    deliveryType: order_delivery_type_enum,
  ): Promise<void> {
    try {
      const invoice = await this.prisma.invoices.findFirst({
        where: { order_id: orderId, invoice_type: 'sales_invoice' },
        orderBy: { id: 'desc' },
        select: { id: true, status: true },
      });
      if (!invoice) return;
      if (invoice.status === 'accepted') {
        await this.clearFiscalAlert(orderId);
        return;
      }

      // Compuerta de auto-emisión: el carril lo decide DÓNDE se consume la
      // venta, no el medio de pago ni el tipo de pedido. Definición única en
      // `isPresentialPosSale` (pos, o mesa QR ecommerce + dine_in): sin la
      // mitad `dine_in`, apagar "tienda en línea" dejaría sin facturar las
      // mesas de un restaurante entero.
      const isCounterLane = isPresentialPosSale({
        channel,
        delivery_type: deliveryType,
      });
      const invoicingSettings = isCounterLane
        ? await this.invoicing.getPosInvoicingSettings()
        : await this.invoicing.getEcommerceInvoicingSettings();

      if (!invoicingSettings.auto_emit) {
        // Apagado a propósito por el comerciante: no es un fallo, así que NO
        // se marca fiscal_alert_code. La factura queda en draft, disponible
        // para envío manual desde Facturación Electrónica.
        this.logger.log(
          `Orden ${orderId}: envío automático de factura omitido (carril ${
            isCounterLane ? 'mostrador' : 'tienda en línea'
          }, invoicing.${
            isCounterLane ? 'pos' : 'ecommerce'
          }.auto_emit=false); factura #${invoice.id} queda en borrador para envío manual.`,
        );
        return;
      }

      const eligibility =
        await this.invoicing.getElectronicEmissionEligibility();
      if (!eligibility.eligible) {
        // F2 (DT-44): sin marca, igual que antes. El código del primer candado
        // que falla (plan → área → habilitación) queda en el log; con el área
        // activa es un pendiente real y se registra como error (DT-34).
        const line = `Order ${orderId}: store not eligible to emit [${eligibility.code ?? 'n/a'}] (${eligibility.reason}); draft kept for manual send`;
        if (eligibility.alert) this.logger.error(line);
        else this.logger.log(line);
        return;
      }
      if (invoice.status === 'draft') {
        await this.invoiceFlow.validate(invoice.id);
      }
      await this.invoiceFlow.send(invoice.id);
      await this.clearFiscalAlert(orderId);
      this.logger.log(
        `Order ${orderId}: invoice #${invoice.id} auto-sent after payment confirmation`,
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error ?? 'unknown');
      const code = fiscalErrorCodeOf(error);
      // F2-R10 (DT-44): plan sin emisión o área sin activar no son fallos de
      // la venta: sin marca «Factura sin emitir», pero con el código en el log.
      if (
        code === ErrorCodes.PLAN_MODULE_NOT_INCLUDED.code ||
        code === ErrorCodes.INVOICING_AREA_001.code
      ) {
        this.logger.error(
          `Order ${orderId}: invoice auto-send blocked [${code}] (${message}); draft kept, no fiscal alert`,
        );
        return;
      }
      try {
        const current = await this.prisma.invoices.findFirst({
          where: { order_id: orderId, invoice_type: 'sales_invoice' },
          orderBy: { id: 'desc' },
          select: { status: true },
        });
        if (current?.status === 'accepted') {
          await this.clearFiscalAlert(orderId);
          return;
        }
        await this.prisma.orders.update({
          where: { id: orderId },
          data: { fiscal_alert_code: INVOICE_AUTO_SEND_FAILED_ALERT },
        });
      } catch (flagErr) {
        this.logger.warn(
          `Order ${orderId}: could not persist fiscal alert: ${(flagErr as Error)?.message}`,
        );
      }
      this.logger.error(
        `Order ${orderId}: invoice auto-send failed [${code ?? 'n/a'}] (${message}); flagged for manual send`,
      );
    }
  }

  private async clearFiscalAlert(orderId: number): Promise<void> {
    try {
      await this.prisma.orders.update({
        where: { id: orderId },
        data: { fiscal_alert_code: null },
      });
    } catch (error) {
      this.logger.warn(
        `Order ${orderId}: could not clear fiscal alert: ${(error as Error)?.message}`,
      );
    }
  }

  private async handleWompiWebhook(event: WebhookEvent): Promise<void> {
    const { eventType, data } = event;

    switch (eventType) {
      case 'transaction.updated': {
        const txn = data?.transaction;
        if (!txn?.id) {
          this.logger.warn('Wompi webhook missing transaction data');
          return;
        }

        await this.applyWompiTransaction(txn, data);
        break;
      }
      default:
        this.logger.log(`Unhandled Wompi event: ${eventType}`);
    }
  }

  /**
   * Public, reusable handler that applies a Wompi transaction object to the
   * local payment + order state. Same shape as `data.transaction` from the
   * `transaction.updated` webhook event. Used by:
   *   1. Webhook arrivals (`handleWompiWebhook`)
   *   2. Frontend-driven force-confirm flow (`CheckoutService.confirmWompiPayment`)
   *      that polls Wompi directly when the user returns from the widget.
   *
   * `gatewayResponse` defaults to `{ transaction: txn }` so callers from a
   * polled flow don't need to fabricate an event envelope.
   *
   * Returns the mapped payment state once applied, or `null` when the
   * transaction is still PENDING / unmappable. Idempotent: running twice on
   * the same final-state transaction is safe.
   */
  async applyWompiTransaction(
    txn: any,
    gatewayResponse?: any,
  ): Promise<string | null> {
    if (!txn?.id) {
      this.logger.warn('applyWompiTransaction called without txn.id');
      return null;
    }

    const statusMap: Record<string, string> = {
      APPROVED: 'succeeded',
      DECLINED: 'failed',
      VOIDED: 'cancelled',
      ERROR: 'failed',
    };

    const mappedStatus = statusMap[txn.status];
    if (!mappedStatus) {
      this.logger.log(
        `Wompi transaction ${txn.id} still PENDING (status=${txn.status})`,
      );
      return null;
    }

    const payload = gatewayResponse ?? { transaction: txn };

    // Wompi sends BOTH:
    //   - txn.reference: Vendix-generated `vendix_<storeId>_<orderId>_<ts>`
    //   - txn.id: Wompi's real transaction id
    // We persist `reference` in `payments.gateway_reference` and update
    // `payments.transaction_id` to the real Wompi id once we find the row.
    //
    // Delegating to `updatePaymentStatus` (the unified atomic CAS path) means
    // Wompi shares the exact same atomic state machine + post-commit
    // confirm/cancel orchestration as Stripe / PayPal / bank transfer.
    await this.handleWompiPaymentLookup(txn, mappedStatus, payload);

    // Check if this transaction is linked to a payment link.
    const paymentLinkId = txn.payment_link_id;
    if (paymentLinkId && mappedStatus === 'succeeded') {
      try {
        await this.paymentLinksService?.handlePaymentCompleted(
          paymentLinkId,
          txn,
        );
      } catch (error) {
        this.logger.warn(`Failed to update payment link: ${error.message}`);
      }
    }

    return mappedStatus;
  }

  /**
   * QUI-1406: what Addi decided about a payment (`AddiPaymentsService` already
   * checked who says it and how much). Same atomic path as the other gateways: a
   * repeated notice changes nothing.
   */
  async applyAddiPayment(
    paymentId: number,
    status: 'succeeded' | 'failed' | 'cancelled',
    gatewayResponse: Record<string, unknown>,
    transactionId?: string,
  ): Promise<void> {
    const payment = await this.prisma
      .withoutScope()
      .payments.findUnique({ where: { id: paymentId } });
    if (!payment) return;
    await this.updatePaymentStatus(`addi-${paymentId}`, status, gatewayResponse, {
      matchedPayment: payment,
      addi: true,
      ...(transactionId ? { extraUpdate: { transaction_id: transactionId } } : {}),
    });
  }

  /** QUI-1406: a late approval that ended up paying its order is income like any other. */
  async bookKeptAddiPayment(paymentId: number): Promise<void> {
    await this.emitPaymentReceivedAccounting(paymentId);
  }

  /** QUI-1406: Addi paid a purchase whose order is cancelled; its refund is left pending. */
  async recordLateAddiRefund(
    tx: Prisma.TransactionClient,
    input: { order_id: number; payment_id: number; amount: Prisma.Decimal },
  ): Promise<void> {
    await this.orderFlowService.recordLateMoneyRefund(tx, { ...input, method_type: 'addi' });
  }

  /** QUI-1406: again, the cancellation that failed after closing its Addi payment. */
  async cancelUnpaidAddiOrder(
    orderId: number,
    status: 'failed' | 'cancelled',
    gatewayResponse: unknown,
  ): Promise<void> {
    await this.cancelOrderIfOpen(orderId, status, gatewayResponse, true);
  }

  /**
   * QUI-1287: cierra como fallido el tramo en línea de un abono que nunca se
   * pagó, para devolver su cupo al saldo. Si Wompi lo aprueba después, el aviso
   * igual se aplica.
   */
  async expireCreditOnlinePayment(payment: { id: number }): Promise<boolean> {
    const result = await this.updatePaymentStatus(
      `credit-online-expired-${payment.id}`,
      'failed',
      { source: CREDIT_EXPIRED_SOURCE, message: 'El pago en línea venció sin confirmarse.' },
      { matchedPayment: payment },
    );
    return result.transitioned;
  }

  /**
   * QUI-1287: el personal descarta el pago en línea pendiente de un abono para
   * volver a usar su monto. Mismo cierre que un vencimiento: si Wompi lo aprueba
   * después, se aplica hasta donde alcance el saldo.
   */
  async discardCreditOnlinePayment(
    payment: { id: number },
    userId: number | null,
  ): Promise<boolean> {
    const result = await this.updatePaymentStatus(
      `credit-online-discarded-${payment.id}`,
      'failed',
      {
        source: CREDIT_DISCARD_SOURCE,
        message: 'La tienda descartó el pago en línea.',
        discarded_by_user_id: userId,
        discarded_at: new Date().toISOString(),
      },
      { matchedPayment: payment },
    );
    return result.transitioned;
  }

  /**
   * Wompi-specific payment lookup with 3-level priority:
   *   1. PRIMARY: gateway_reference == txn.reference  (the canonical match)
   *   2. FALLBACK: transaction_id == txn.id           (real Wompi id, set on prior webhook)
   *   3. LAST RESORT: transaction_id == txn.reference (legacy rows pre-gateway_reference)
   */
  private async findWompiPayment(txn: any): Promise<any | null> {
    const client = this.prisma.withoutScope();

    if (txn?.reference) {
      const byRef = await client.payments.findFirst({
        where: { gateway_reference: String(txn.reference) },
      });
      if (byRef) return byRef;
    }

    if (txn?.id) {
      const byId = await client.payments.findFirst({
        where: { transaction_id: String(txn.id) },
      });
      if (byId) return byId;
    }

    if (txn?.reference) {
      const legacyByRef = await client.payments.findFirst({
        where: { transaction_id: String(txn.reference) },
      });
      if (legacyByRef) return legacyByRef;
    }

    return null;
  }

  /**
   * Look up the Wompi payment row using the 3-level priority, compute
   * Wompi-specific extra fields (transaction_id backfill, gateway_reference
   * fill on legacy rows), then delegate to the unified atomic
   * `updatePaymentStatus` so Wompi shares the same compare-and-swap +
   * post-commit confirm/cancel logic as the other processors.
   */
  private async handleWompiPaymentLookup(
    txn: any,
    status: string,
    gatewayResponse: any,
  ): Promise<void> {
    const payment = await this.findWompiPayment(txn);
    if (!payment) {
      this.logger.warn(
        `Wompi payment not found. reference=${txn?.reference} id=${txn?.id}`,
      );
      return;
    }

    if (txn.status === 'VOIDED' && (await this.noteWompiVoid(payment, txn))) return;

    // Wompi-specific patches that don't apply to other processors:
    const extraUpdate: Record<string, any> = {};

    // Backfill the real Wompi transaction id when our row still has the
    // placeholder created in `createPaymentRecord` (matches `<type>_<ts>_<rand>`).
    const placeholderRe = /^[a-z_]+_\d{10,}_[a-z0-9]+$/i;
    // QUI-1359: online checkout creates the payment without any id and other flows
    // with a `TXN-` one. Those only take the id of the approved attempt: the same
    // reference may be declined first and approved later.
    const takesId =
      (!!payment.transaction_id && placeholderRe.test(payment.transaction_id)) ||
      (txn?.status === 'APPROVED' && lacksGatewayTransactionId(payment.transaction_id));
    if (txn?.id && takesId && payment.transaction_id !== String(txn.id)) {
      // The column is unique: an id that belongs to another payment must not make
      // this approval fail.
      const owner = await this.prisma.withoutScope().payments.findFirst({
        where: { transaction_id: String(txn.id) },
        select: { id: true },
      });
      if (!owner || owner.id === payment.id) extraUpdate.transaction_id = String(txn.id);
    }

    // Make sure gateway_reference is set even on legacy rows we matched via fallback
    if (txn?.reference && !payment.gateway_reference) {
      extraUpdate.gateway_reference = String(txn.reference);
    }

    // Use the canonical (Vendix) reference as the lookup key, falling back to
    // the Wompi id. The `matchedPayment` option short-circuits the lookup
    // inside `updatePaymentStatus` so we hit the exact row resolved by the
    // Wompi 3-level priority.
    const lookupKey = txn?.reference
      ? String(txn.reference)
      : String(txn?.id ?? '');

    await this.updatePaymentStatus(lookupKey, status, gatewayResponse, {
      matchedPayment: payment,
      extraUpdate:
        Object.keys(extraUpdate).length > 0 ? extraUpdate : undefined,
      chargedAmount:
        txn?.amount_in_cents != null ? Number(txn.amount_in_cents) / 100 : undefined,
    });
  }

  /**
   * QUI-1359 — Wompi anuló un pago que Vendix ya recibió. El aviso no cambia el pago,
   * la orden, el inventario ni los asientos: queda como constancia en el reembolso de
   * ese pago y se le avisa a la tienda. `false`: el pago no se había recibido y sigue
   * el camino normal.
   */
  private async noteWompiVoid(
    payment: {
      id: number; order_id: number; state: string; transaction_id?: string | null;
      gateway_reference?: string | null; gateway_response?: unknown; paid_at?: Date | null;
    },
    txn: { id?: unknown },
  ): Promise<boolean> {
    // Cancelar la orden deja `cancelled` un pago que sí se recibió (conserva `paid_at`) y
    // su reembolso puede seguir pendiente: también cuenta.
    const received =
      (MONEY_RECEIVED_PAYMENT_STATES as readonly string[]).includes(payment.state) ||
      (payment.state === 'cancelled' && payment.paid_at != null);
    if (!received) return false;
    // Una misma referencia puede tener varios intentos: solo cuenta el que se cobró.
    // Sin identificador guardado basta la referencia, si el pago se cobró por Wompi:
    // solo se anula una transacción que se había aprobado.
    const known = knownWompiTransactionId(payment);
    if (known ? known !== String(txn.id) : !(await this.wasChargedByWompi(payment.id))) {
      this.logger.warn(`Payment ${payment.id}: VOIDED notice of another transaction (${txn.id}), ignored`);
      return true;
    }
    await saveWompiTransactionId(this.prisma.withoutScope(), payment, String(txn.id));
    const order = await this.prisma.withoutScope().orders.findUnique({
      where: { id: payment.order_id },
      select: { store_id: true },
    });
    if (order) {
      await this.storeContextRunner.runInStoreContext(order.store_id, () =>
        this.orderFlowService.recordGatewayVoid({
          paymentId: payment.id, orderId: payment.order_id, storeId: order.store_id,
        }));
    }
    return true;
  }

  /** El personal pudo registrar por otro medio un pago que empezó en línea. */
  private async wasChargedByWompi(paymentId: number): Promise<boolean> {
    const row = await this.prisma.withoutScope().payments.findUnique({
      where: { id: paymentId },
      select: {
        store_payment_method: { select: { system_payment_method: { select: { type: true } } } },
      },
    });
    return row?.store_payment_method?.system_payment_method?.type === 'wompi';
  }

  private async handleDispute(
    chargeId: string,
    disputeData: any,
  ): Promise<void> {
    try {
      // Use unscoped client because this is called from webhook context
      const client = this.prisma.withoutScope();
      const payment = await client.payments.findFirst({
        where: {
          gateway_response: {
            path: ['charge'],
            equals: chargeId,
          },
        },
      });

      if (payment) {
        this.logger.warn(
          `Dispute created for payment ${payment.id}: ${chargeId}`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Error handling dispute: ${error.message}`,
        error.stack,
      );
    }
  }
}
