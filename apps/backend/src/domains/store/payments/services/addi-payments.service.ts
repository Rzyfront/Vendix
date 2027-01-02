import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'crypto';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { OrderHistoryService } from '../../orders/order-history/order-history.service';
import { COMPLETED_REFUNDS_NET_SELECT } from '../../orders/shared/refund-cancelled-lines.util';
import { publicApiBaseUrl } from '../../template-flows/email-asset-url.service';
import { refusedByGateway } from '../connectors/payment-gateways';
import {
  type AddiAccount,
  addiAccountOf,
  currentAddiAccount,
  isNoticeOf,
} from '../processors/addi/addi-accounts';
import { AddiApiError, AddiClient } from '../processors/addi/addi.client';
import type { AddiCustomer, AddiItem, AddiNotice } from '../processors/addi/addi.types';
import {
  ADDI_LINK_APPROVED_MESSAGE,
  ADDI_LINK_PREFIX,
  ADDI_REQUEST_LIFE_MS,
  type AddiAttempt,
  type AddiLateReturn,
  DUE_LATE_STATUSES,
  ONLINE_MONEY_ATTENTION_EVENT,
  type OnlineMoneyAttentionEvent,
  addiLateLinksOf,
  addiPaymentState,
  isAddiAttemptAlive,
  isAddiLink,
  isLateReturnDue,
  needsLateAnswer,
  newAddiLateReturn,
  readAddiAttempt,
  readAddiLateReturn,
  readAddiMessage,
} from '../utils/addi-attempt.util';
import { LATE_APPROVAL_REASON } from '../utils/credit-payment-legs.util';
import { syncOrderBalanceFromPayments } from '../utils/order-balance-sync.util';
import {
  resolvePaymentReceivedSaleFields,
  saleShareMatches,
  withOverpaidSale,
  withRecognizedSale,
} from '../utils/payment-sale-share.util';
import { PaymentEncryptionService } from './payment-encryption.service';
import { getPaidTowardSale } from './payment-validator.service';
import { WebhookHandlerService } from './webhook-handler.service';

/** Why Addi cannot be used for a purchase; the page says `message` as it comes. */
export interface AddiAvailability {
  available: boolean;
  message: string | null;
  min_amount: number | null;
  max_amount: number | null;
}

export type AddiNoticeResult = 'applied' | 'ignored' | 'unauthorized';

/** What the store says about a late purchase Addi did not cancel. */
export type AddiLateAnswer = 'returned' | 'paid';

const LATE_ORDER_SELECT = {
  id: true,
  state: true,
  store_id: true,
  order_number: true,
  customer_id: true,
  grand_total: true,
  tip_amount: true,
  payment_form: true,
  refunds: COMPLETED_REFUNDS_NET_SELECT,
  stores: { select: { organization_id: true } },
} satisfies Prisma.ordersSelect;
type LateOrder = Prisma.ordersGetPayload<{ select: typeof LATE_ORDER_SELECT }>;

const LATE_PAYMENT_SELECT = {
  id: true,
  state: true,
  amount: true,
  store_payment_method_id: true,
  gateway_response: true,
} satisfies Prisma.paymentsSelect;
type LatePayment = Prisma.paymentsGetPayload<{ select: typeof LATE_PAYMENT_SELECT }>;

/**
 * Where the money of a late purchase Addi paid ended up:
 *  - `sale`: it pays the order, all or the part it still owed; any rest is given back.
 *  - `surplus`: the order owed nothing; the whole of it has to be given back.
 *  - `credit`: a credit sale; it is balance in favour of the customer.
 *  - `refund`: the order is cancelled; its refund is left pending.
 *  - `held`: another charge in progress decides how much the order still owes.
 */
interface KeptLate {
  how: 'sale' | 'surplus' | 'credit' | 'refund' | 'held';
  message: string;
  /** Pays (part of) the order, even when it could not be booked. */
  counts?: boolean;
}

interface AddiPurchase {
  amount: number;
  shipping_amount: number;
  tax_amount: number;
  items: AddiItem[];
}

/** Longer than a whole call to Addi: a second click meanwhile only waits. */
const STARTING_MS = 45_000;
/**
 * Addi repeats a notice nobody answered every 30 minutes: one retry fits before the
 * request is given up and its inventory released.
 */
const EXPIRY_MARGIN_MS = 35 * 60_000;
const EXPIRY_BATCH = 200;
/** How long a pending correction (a late approval, a cancellation that failed) is looked for. */
const REPAIR_WINDOW_MS = 7 * 24 * 60 * 60_000;

const CLOSED_ORDER_STATES = ['cancelled', 'refunded'];

/** What the customer reads of a late approval. */
const LATE_CUSTOMER_MESSAGE: Record<AddiLateReturn['status'], string> = {
  pending: 'Addi aprobó tu compra cuando este pedido ya estaba cancelado. Vamos a pedirle a Addi que la cancele.',
  asking: 'Addi aprobó tu compra cuando este pedido ya estaba cancelado. Vamos a pedirle a Addi que la cancele.',
  held: 'Addi aprobó tu compra cuando este pedido ya se había cerrado. La tienda está revisando tu dinero.',
  returned: 'Addi aprobó tu compra cuando este pedido ya estaba cancelado. Addi ya canceló esa compra.',
  rejected: 'Addi aprobó tu compra cuando este pedido ya estaba cancelado. La tienda está revisando tu dinero.',
  unconfirmed: 'Addi aprobó tu compra cuando este pedido ya estaba cancelado. La tienda está revisando tu dinero.',
  kept: 'Addi aprobó tu compra cuando este pedido ya se había cerrado. La tienda está revisando tu dinero.',
};

const jsonOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const NOTICE_STATUS: Record<string, 'succeeded' | 'failed' | 'cancelled'> = {
  APPROVED: 'succeeded',
  REJECTED: 'failed',
  DECLINED: 'failed',
  ABANDONED: 'cancelled',
};

const RECEIVED_STATES = ['succeeded', 'captured', 'partially_refunded', 'refunded'];

const ABANDONED_REASON = 'El cliente prefirió pagar de otra forma.';
const CLOSED_MESSAGE: Record<string, string> = {
  REJECTED: 'Addi no aprobó la compra.',
  DECLINED: 'Addi no aprobó la compra.',
  ABANDONED: 'El cliente no terminó la solicitud en Addi.',
};

/** What is saved is written for the store; the customer reads it as said to them. */
const forCustomer = (message: string | null | undefined): string | null => {
  if (message === ABANDONED_REASON) return 'Elegiste pagar de otra forma.';
  if (message === CLOSED_MESSAGE.ABANDONED) return 'No terminaste la solicitud en Addi.';
  return message ?? null;
};

const unavailable = (
  message: string,
  limits: Partial<Pick<AddiAvailability, 'min_amount' | 'max_amount'>> = {},
): AddiAvailability => ({
  available: false,
  message,
  min_amount: null,
  max_amount: null,
  ...limits,
});

const money = (value: number): string => `$${Math.round(value).toLocaleString('es-CO')}`;

/**
 * QUI-1406 · Payments with Addi. The customer leaves for Addi's page and only its
 * notice, signed with the store's own credentials, marks the money as received.
 * Addi publishes no way of asking for the state of a request, so one without a
 * notice expires here.
 */
@Injectable()
export class AddiPaymentsService {
  private readonly logger = new Logger(AddiPaymentsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly encryption: PaymentEncryptionService,
    private readonly webhookHandler: WebhookHandlerService,
    private readonly config: ConfigService,
    private readonly events: EventEmitter2,
    @Optional() private readonly orderHistory?: OrderHistoryService,
  ) {}

  // ------------------------------------------------------------ availability

  /** Whether `amount` can be paid with Addi in this store, asking Addi for its limits. */
  async availability(storeId: number, amount: number, currency = 'COP'): Promise<AddiAvailability> {
    try {
      return await this.availabilityIn(await this.enabledAccount(storeId), amount, currency);
    } catch (error) {
      if (!(error instanceof AddiApiError)) throw error;
      return unavailable('Addi no está disponible en este momento. Elige otro medio de pago.');
    }
  }

  /** Throws `AddiApiError` when Addi did not answer: that says nothing about the purchase. */
  private async availabilityIn(
    account: AddiAccount | null,
    amount: number,
    currency: string,
  ): Promise<AddiAvailability> {
    if (!account) return unavailable('Esta tienda no tiene Addi activo.');
    if (currency !== 'COP') return unavailable('Addi solo recibe compras en pesos colombianos.');
    let limits: { minAmount?: number; maxAmount?: number; isActiveAlly?: boolean };
    try {
      limits = await this.client(account).getAllyConfig(amount);
    } catch (error) {
      this.logger.warn(`Addi limits could not be read: ${(error as Error).message}`);
      if (!refusedByGateway(error)) throw error;
      return unavailable('Addi no está disponible en este momento. Elige otro medio de pago.');
    }
    const min_amount = Number(limits.minAmount);
    const max_amount = Number(limits.maxAmount);
    if (limits.isActiveAlly === false || !(min_amount >= 0) || !(max_amount > 0)) {
      return unavailable('Addi no está disponible en este momento. Elige otro medio de pago.');
    }
    if (amount < min_amount) {
      return unavailable(`Addi recibe compras desde ${money(min_amount)}.`, { min_amount, max_amount });
    }
    if (amount > max_amount) {
      return unavailable(`Addi recibe compras hasta ${money(max_amount)}.`, { min_amount, max_amount });
    }
    return { available: true, message: null, min_amount, max_amount };
  }

  // ------------------------------------------------------------------ orders

  /**
   * Opens the Addi request of an order and returns the page to finish it. An order
   * has ONE request for its whole life: a repeated click, or coming back after
   * losing the connection, returns the same page, and Addi never charges the same
   * reference twice.
   */
  async startOrder(input: {
    storeId: number;
    orderId: number;
    customer: AddiCustomer;
    redirectUrl: string;
  }): Promise<{ checkout_url: string; expires_at: string }> {
    const db = this.prisma.withoutScope();
    const order = await db.orders.findFirst({
      where: { id: input.orderId, store_id: input.storeId },
      select: {
        id: true,
        state: true,
        currency: true,
        shipping_cost: true,
        tax_amount: true,
        order_items: {
          where: { cancelled_at: null },
          select: {
            id: true,
            product_name: true,
            variant_sku: true,
            quantity: true,
            unit_price: true,
            tax_amount_item: true,
          },
        },
      },
    });
    const payment = order && (await this.orderPayment(order.id));
    if (!order || !payment) throw new VendixHttpException(ErrorCodes.PAY_FIND_001);
    if (payment.state !== 'pending' || order.state !== 'pending_payment') {
      throw new VendixHttpException(ErrorCodes.PAY_ADDI_CLOSED_001);
    }
    const account = await this.enabledAccount(input.storeId);
    const amount = Number(payment.amount);

    const claim = await this.prisma.withoutScope().$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM payments WHERE id = ${payment.id} FOR UPDATE`;
      const fresh = await tx.payments.findUnique({
        where: { id: payment.id },
        select: { state: true, gateway_reference: true, gateway_response: true },
      });
      if (fresh?.state !== 'pending') throw new VendixHttpException(ErrorCodes.PAY_ADDI_CLOSED_001);
      const { attempt, alive } = this.claimAttempt(
        readAddiAttempt(fresh.gateway_response),
        account,
        `addi_${input.storeId}_${input.orderId}_${randomBytes(6).toString('hex')}`,
      );
      if (!alive) {
        await tx.payments.update({
          where: { id: payment.id },
          data: {
            gateway_reference: attempt.reference,
            gateway_response: { addi: attempt } as unknown as Prisma.InputJsonObject,
            updated_at: new Date(),
          },
        });
      }
      return { attempt, alive };
    });
    if (claim.alive) return this.pageOf(claim.attempt);

    const save = (attempt: AddiAttempt) =>
      db.payments.updateMany({
        where: { id: payment.id, state: 'pending', gateway_reference: attempt.reference },
        data: {
          gateway_response: { addi: attempt } as unknown as Prisma.InputJsonObject,
          updated_at: new Date(),
        },
      });
    return this.openRequest({
      account: account!,
      attempt: claim.attempt,
      currency: order.currency ?? 'COP',
      customer: input.customer,
      redirectUrl: input.redirectUrl,
      purchase: {
        amount,
        shipping_amount: Number(order.shipping_cost ?? 0),
        tax_amount: Number(order.tax_amount ?? 0),
        items: order.order_items.map((item) => ({
          sku: item.variant_sku || String(item.id),
          name: item.product_name,
          quantity: item.quantity,
          unit_price: Number(item.unit_price),
          tax: Number(item.tax_amount_item ?? 0),
        })),
      },
      save,
      // Nothing was asked for: the order is closed and the customer still has the cart.
      refuse: (attempt, message) =>
        this.closeOrderPayment(payment.id, attempt, 'failed', 'REFUSED', message),
    });
  }

  /** How the Addi payment of an order is, for the page that waits for it. */
  async orderStatus(orderId: number): Promise<{
    status: 'waiting' | 'approved' | 'closed';
    message: string | null;
    checkout_url: string | null;
    /** Addi did approve it, but the order is closed: nobody can say that nothing was charged. */
    late?: boolean;
    /** The store opened that order again: only the money Addi still has is told. */
    reopened?: boolean;
  } | null> {
    const payment = await this.orderPayment(orderId);
    if (!payment) return null;
    if (payment.state !== 'pending') {
      const { open, reopened } = await this.orderOpening(orderId);
      const saved = jsonOf(payment.gateway_response);
      const late = readAddiLateReturn(saved)?.status;
      // Paid by Addi and part of the order: from there it is a payment like any other,
      // except while some of it has to be given back.
      if (late && (late !== 'kept' || saved.reconciliation_required === true)) {
        // Addi gave it back and the order goes on: the order itself says what is left to pay.
        if (open && late === 'returned') return null;
        return {
          status: 'closed',
          // An open order is never asked back to Addi: the store decides.
          message: LATE_CUSTOMER_MESSAGE[open && (late === 'asking' || late === 'pending') ? 'held' : late],
          checkout_url: null,
          late: true,
          ...(open ? { reopened: true } : {}),
        };
      }
      const received = RECEIVED_STATES.includes(payment.state);
      // Closed after Addi approved another amount: nobody can say that nothing was charged.
      if (!received && readAddiAttempt(saved)?.review) {
        return {
          status: 'closed',
          message: 'Addi aprobó un valor distinto al de la compra. La tienda está revisando tu dinero.',
          checkout_url: null,
          late: true,
          ...(reopened ? { reopened: true } : {}),
        };
      }
      if (!received && reopened) return null;
      if (!received && payment.paid_at) return this.cancelledAfterPaying(orderId, payment.id);
      return received
        ? { status: 'approved', message: null, checkout_url: null }
        : {
            status: 'closed',
            message: forCustomer(readAddiMessage(payment.gateway_response)) ?? 'El pedido se cerró sin pagarse.',
            checkout_url: null,
          };
    }
    const attempt = readAddiAttempt(payment.gateway_response);
    return {
      status: 'waiting',
      message: attempt?.review ? (attempt.message ?? null) : null,
      checkout_url: attempt && isAddiAttemptAlive(attempt) ? (attempt.checkout_url ?? null) : null,
    };
  }

  /**
   * `open`: the order is not cancelled nor refunded. `reopened`: besides, it was cancelled
   * before or already went on. One whose payment just closed waits a moment to be cancelled:
   * that one is open, and its customer still has to read why.
   */
  private async orderOpening(orderId: number): Promise<{ open: boolean; reopened: boolean }> {
    const order = await this.prisma.withoutScope().orders.findUnique({
      where: { id: orderId },
      select: {
        state: true,
        order_events: {
          where: { event_type: 'state_changed', to_state: 'cancelled' },
          select: { id: true },
          take: 1,
        },
      },
    });
    const open = !!order && !CLOSED_ORDER_STATES.includes(order.state);
    return { open, reopened: open && (order.state !== 'pending_payment' || order.order_events.length > 0) };
  }

  /** Addi was paid and the store cancelled the order: what happened with that money. */
  private async cancelledAfterPaying(orderId: number, paymentId: number) {
    const db = this.prisma.withoutScope();
    const order = await db.orders.findUnique({ where: { id: orderId }, select: { state: true } });
    // Open again: the order itself says what is left to pay.
    if (!order || !CLOSED_ORDER_STATES.includes(order.state)) return null;
    const refund = await db.refunds.findFirst({
      where: { order_id: orderId, payment_id: paymentId, state: { not: 'cancelled' } },
      orderBy: { id: 'desc' },
      select: { state: true },
    });
    return {
      status: 'closed' as const,
      message:
        refund?.state === 'completed'
          ? 'La tienda canceló este pedido y ya registró la devolución de tu dinero.'
          : 'La tienda canceló este pedido. La devolución de tu compra con Addi está en trámite: si Addi te sigue cobrando las cuotas, escríbele a la tienda.',
      checkout_url: null,
      late: true,
    };
  }

  /** The customer prefers to pay another way: closes the order and frees its inventory. */
  async abandonOrder(orderId: number): Promise<void> {
    const payment = await this.orderPayment(orderId);
    if (payment?.state !== 'pending') return;
    const attempt = readAddiAttempt(payment.gateway_response);
    if (attempt?.review) throw new VendixHttpException(ErrorCodes.PAY_ADDI_REVIEW_001);
    await this.closeOrderPayment(payment.id, attempt, 'cancelled', 'ABANDONED', ABANDONED_REASON);
  }

  /**
   * A customer buying again: what still waited for Addi is the same cart, so it is
   * closed first. Two orders of one purchase are never left to be paid.
   */
  async closeWaitingOrders(storeId: number, customerId: number): Promise<void> {
    const waiting = await this.prisma.withoutScope().payments.findMany({
      where: {
        state: 'pending',
        store_payment_method: { system_payment_method: { type: 'addi' } },
        orders: { store_id: storeId, customer_id: customerId, state: 'pending_payment' },
      },
      select: { order_id: true, gateway_response: true },
    });
    for (const { order_id, gateway_response } of waiting) {
      // Approved for another amount: the store is looking at it.
      if (readAddiAttempt(gateway_response)?.review) continue;
      await this.abandonOrder(order_id);
      // Addi approved it just before it was closed: that purchase is already paid.
      if (RECEIVED_STATES.includes((await this.orderPayment(order_id))?.state ?? '')) {
        throw new VendixHttpException(ErrorCodes.PAY_ADDI_APPROVED_001);
      }
    }
  }

  // --------------------------------------------------------- payment requests

  /** Same as `startOrder` for a payment page; its attempt lives in `payment_links`. */
  async startPaymentRequest(input: {
    storeId: number;
    request: { id: number; amount: unknown; currency: string; description: string };
    customer: AddiCustomer;
    redirectUrl: string;
    /** Wompi link this page had: if it is paid anyway, it is still known what it was for. */
    replacesLinkId?: number | null;
  }): Promise<{ checkout_url: string; expires_at: string }> {
    const { storeId, request } = input;
    const origin = {
      payment_request_id: request.id,
      ...(input.replacesLinkId ? { replaces_link_id: input.replacesLinkId } : {}),
    };
    const account = await this.enabledAccount(storeId);
    const amount = Number(request.amount);
    const db = this.prisma.withoutScope();

    const claim = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM payment_requests WHERE id = ${request.id} FOR UPDATE`;
      if (await this.hasApprovedLink(tx, storeId, request.id)) {
        throw new VendixHttpException(ErrorCodes.PAY_ADDI_APPROVED_001, ADDI_LINK_APPROVED_MESSAGE);
      }
      if (await this.hasReviewLink(tx, storeId, request.id)) {
        throw new VendixHttpException(ErrorCodes.PAY_ADDI_REVIEW_001);
      }
      const last = await tx.payment_links.findFirst({
        where: this.openLinksOf(storeId, request.id),
        orderBy: { id: 'desc' },
      });
      const saved = readAddiAttempt(last?.wompi_response);
      // A payment page outlives its Addi request: once that one expires, it opens another.
      const open = saved && isAddiAttemptAlive(saved) ? last : null;
      const suffix = randomBytes(7).toString('hex');
      const { attempt, alive } = this.claimAttempt(
        open ? saved : null,
        account,
        `addi_${storeId}_L${suffix}`,
      );
      if (open && alive) return { linkId: open.id, attempt, alive };
      const wompi_response = { ...origin, addi: attempt } as unknown as Prisma.InputJsonObject;
      const link = open
        ? await tx.payment_links.update({ where: { id: open.id }, data: { wompi_response } })
        : await tx.payment_links.create({
            data: {
              store_id: storeId,
              wompi_link_id: `${ADDI_LINK_PREFIX}${suffix}`,
              name: request.description.slice(0, 255),
              description: request.description,
              amount_in_cents: Math.round(amount * 100),
              currency: request.currency,
              single_use: true,
              checkout_url: '',
              status: 'active',
              expires_at: new Date(attempt.expires_at),
              wompi_response,
            },
          });
      return { linkId: link.id, attempt, alive };
    });
    if (claim.alive) return this.pageOf(claim.attempt);

    const saveAs = (status: 'active' | 'cancelled') => (attempt: AddiAttempt) =>
      db.payment_links.updateMany({
        where: { id: claim.linkId, status: 'active' },
        data: {
          status,
          checkout_url: attempt.checkout_url ?? '',
          wompi_response: { ...origin, addi: attempt } as unknown as Prisma.InputJsonObject,
          updated_at: new Date(),
        },
      });
    return this.openRequest({
      account: account!,
      attempt: claim.attempt,
      currency: request.currency,
      customer: input.customer,
      redirectUrl: input.redirectUrl,
      purchase: {
        amount,
        shipping_amount: 0,
        tax_amount: 0,
        items: [
          { sku: `PR-${request.id}`, name: request.description, quantity: 1, unit_price: amount, tax: 0 },
        ],
      },
      save: saveAs('active'),
      refuse: (attempt, message) => saveAs('cancelled')({ ...attempt, message }),
    });
  }

  /** Last Addi attempt of a payment page: the one still waiting, or why it closed. */
  async paymentRequestAttempt(storeId: number, requestId: number): Promise<{
    waiting: boolean;
    message: string | null;
    checkout_url: string | null;
    /** Addi approved it and its request is still about to be settled: nothing else is charged. */
    approved?: boolean;
    /** Addi approved another amount: nothing else is charged until the store looks at it. */
    review?: boolean;
  } | null> {
    const db = this.prisma.withoutScope();
    if (await this.hasApprovedLink(db, storeId, requestId)) {
      return { waiting: true, message: null, checkout_url: null, approved: true };
    }
    // Of any attempt, also one already closed: same as the payment of an order.
    if (await this.hasReviewLink(db, storeId, requestId)) {
      return {
        waiting: true,
        message: 'Addi aprobó un valor distinto al de la compra.',
        checkout_url: null,
        review: true,
      };
    }
    const link = await db.payment_links.findFirst({
      where: { ...this.openLinksOf(storeId, requestId), status: undefined },
      orderBy: { id: 'desc' },
      select: { status: true, wompi_response: true },
    });
    const attempt = readAddiAttempt(link?.wompi_response);
    if (!link || !attempt || link.status === 'paid' || jsonOf(link.wompi_response).unapplied === true) {
      return null;
    }
    const open = link.status === 'active' && isAddiAttemptAlive(attempt);
    return {
      waiting: open,
      message: open ? null : forCustomer(attempt.message),
      checkout_url: open ? (attempt.checkout_url ?? null) : null,
    };
  }

  /** Whether Addi approved one of the attempts of this payment, except those given back. */
  private async hasApprovedLink(
    db: Pick<Prisma.TransactionClient, 'payment_links'>,
    storeId: number,
    requestId: number,
  ): Promise<boolean> {
    const paid = await db.payment_links.findMany({
      where: { ...this.openLinksOf(storeId, requestId), status: 'paid' },
      select: { wompi_response: true },
    });
    return paid.some(({ wompi_response }) => jsonOf(wompi_response).unapplied !== true);
  }

  /** Whether Addi approved another amount in any of the attempts of this payment. */
  private async hasReviewLink(
    db: Pick<Prisma.TransactionClient, 'payment_links'>,
    storeId: number,
    requestId: number,
  ): Promise<boolean> {
    const review = await db.payment_links.findFirst({
      where: {
        ...this.openLinksOf(storeId, requestId),
        status: undefined,
        AND: [{ wompi_response: { path: ['addi', 'review'], equals: true } }],
      },
      select: { id: true },
    });
    return !!review;
  }

  /** Addi approved a payment page that was already closed: its money goes back. */
  async paymentRequestLateMessage(storeId: number, requestId: number): Promise<string | null> {
    const link = await this.prisma.withoutScope().payment_links.findFirst({
      where: addiLateLinksOf(storeId, requestId),
      orderBy: { id: 'desc' },
      select: { wompi_response: true },
    });
    if (!link) return null;
    return readAddiLateReturn(link.wompi_response)?.status === 'returned'
      ? 'Addi aprobó una compra para este pago cuando ya no hacía falta. Addi ya la canceló.'
      : 'Addi aprobó una compra para este pago cuando ya no hacía falta. La tienda está revisando ese dinero.';
  }

  async abandonPaymentRequest(storeId: number, requestId: number): Promise<void> {
    if (await this.hasReviewLink(this.prisma.withoutScope(), storeId, requestId)) {
      throw new VendixHttpException(ErrorCodes.PAY_ADDI_REVIEW_001);
    }
    await this.prisma.withoutScope().payment_links.updateMany({
      where: this.openLinksOf(storeId, requestId),
      data: { status: 'cancelled', updated_at: new Date() },
    });
  }

  private openLinksOf(storeId: number, requestId: number): Prisma.payment_linksWhereInput {
    return {
      store_id: storeId,
      status: 'active',
      wompi_link_id: { startsWith: ADDI_LINK_PREFIX },
      wompi_response: { path: ['payment_request_id'], equals: requestId },
    };
  }

  // ----------------------------------------------------------------- notices

  /**
   * Addi's notice. It only counts with the credentials of the very account the
   * payment was asked to: those of another store, or none, change nothing.
   * Throws when it could not be saved, so Addi repeats it.
   */
  async applyNotice(
    notice: AddiNotice | null | undefined,
    authorization: string | undefined,
  ): Promise<AddiNoticeResult> {
    const reference = typeof notice?.orderId === 'string' ? notice.orderId : '';
    const [, store, target] = /^addi_(\d+)_(L[0-9a-f]+|\d+_[0-9a-f]+)$/.exec(reference) ?? [];
    if (!notice || !store) return 'unauthorized';
    const storeId = Number(store);
    const db = this.prisma.withoutScope();
    const link = target.startsWith('L')
      ? await db.payment_links.findFirst({
          where: { wompi_link_id: `${ADDI_LINK_PREFIX}${target.slice(1)}`, store_id: storeId },
        })
      : null;
    const payment = target.startsWith('L')
      ? null
      : await db.payments.findFirst({
          where: { gateway_reference: reference, orders: { store_id: storeId } },
        });
    const attempt = readAddiAttempt(link?.wompi_response ?? payment?.gateway_response);
    if (!attempt || attempt.reference !== reference) return 'unauthorized';
    const account = await this.accountOf(storeId, attempt.account);
    if (!account || !isNoticeOf(account, authorization)) {
      this.logger.warn(`Addi notice of ${reference} refused: its credentials are not the store's`);
      return 'unauthorized';
    }

    // Already known as late, resolved or not: a repeated notice changes nothing.
    if (link && jsonOf(link.wompi_response).unapplied === true) return 'applied';
    if (payment && readAddiLateReturn(payment.gateway_response)) return 'applied';

    const status = String(notice.status ?? '').toUpperCase();
    const outcome = NOTICE_STATUS[status];
    if (!outcome) {
      this.logger.log(`Addi notice of ${reference}: ${status || 'no status'} is not final`);
      return 'ignored';
    }
    const known: AddiAttempt = {
      ...attempt,
      notice: {
        application_id: notice.applicationId ? String(notice.applicationId) : null,
        status,
        approved_amount: notice.approvedAmount == null ? null : String(notice.approvedAmount),
        received_at: new Date().toISOString(),
      },
      message: CLOSED_MESSAGE[status] ?? null,
    };
    const expected = link ? Number(link.amount_in_cents) / 100 : Number(payment!.amount);
    const matches =
      outcome !== 'succeeded' ||
      (Math.abs(Number(notice.approvedAmount) - expected) < 1 && (notice.currency ?? 'COP') === 'COP');
    if (!matches) {
      // Never taken as paid, nor given up: a person has to look at it with Addi.
      this.logger.error(
        `Addi approved ${notice.approvedAmount} ${notice.currency} for ${reference}, which was ${expected}: left to review`,
      );
      known.review = true;
      known.message = 'Addi aprobó un valor distinto al de la compra.';
    }
    if (link) await this.applyToLink(link, known, matches ? outcome : null);
    else if (matches) await this.applyToPayment(payment!, known, outcome);
    else {
      const { count } = await db.$transaction(async (tx) => {
        // Same lock as what closes the payment: neither one erases the other.
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${payment!.order_id} FOR UPDATE`;
        return tx.payments.updateMany({
          // Also when it was already closed: Addi did approve something for this customer.
          where: { id: payment!.id, state: { in: ['pending', 'failed', 'cancelled'] } },
          data: {
            gateway_response: {
              ...jsonOf(payment!.gateway_response),
              addi: known,
            } as unknown as Prisma.InputJsonObject,
            updated_at: new Date(),
          },
        });
      });
      // It was already received: nothing changed, and the store is not told that it was not paid.
      if (count === 0) return 'applied';
    }
    if (known.review && !attempt.review) {
      this.tellStore({
        store_id: storeId,
        title: 'Addi aprobó otro valor',
        body: `Addi aprobó ${money(Number(notice.approvedAmount) || 0)} para ${
          payment ? `el pedido #${payment.order_id}` : `«${link!.name}»`
        }, que era de ${money(expected)}. No se dio por pagado: revísalo con Addi (soporte_aliados@addi.com).${
          link ? ' Ese enlace no recibe otro pago: si hay que cobrar de nuevo, cancélalo y crea otro.' : ''
        }`,
        amount: expected,
        reason: 'addi_amount_mismatch',
        order_id: payment?.order_id ?? null,
        payment_id: payment?.id ?? null,
      });
    }
    return 'applied';
  }

  private tellStore(event: OnlineMoneyAttentionEvent): void {
    this.events.emit(ONLINE_MONEY_ATTENTION_EVENT, event);
  }

  private async applyToPayment(
    payment: { id: number; order_id: number | null; transaction_id: string | null },
    attempt: AddiAttempt,
    status: 'succeeded' | 'failed' | 'cancelled',
  ): Promise<void> {
    let transaction_id: string | undefined;
    if (status === 'succeeded' && !payment.transaction_id) {
      // The column is unique: an id of another payment never stops this approval.
      const id = attempt.notice?.application_id || attempt.reference;
      const owner = await this.prisma.withoutScope().payments.findFirst({
        where: { transaction_id: id },
        select: { id: true },
      });
      transaction_id = owner ? attempt.reference : id;
    }
    await this.webhookHandler.applyAddiPayment(payment.id, status, {
      addi: attempt,
      ...(attempt.message ? { transaction: { status_message: attempt.message } } : {}),
    }, transaction_id);
    if (status === 'succeeded' && (await this.paidTheSale(payment.id))) {
      await this.emptyCart(payment.order_id);
    }
  }

  /** A late approval bought nothing: that customer keeps the cart. */
  private async paidTheSale(paymentId: number): Promise<boolean> {
    const saved = await this.prisma.withoutScope().payments.findUnique({
      where: { id: paymentId },
      select: { state: true, gateway_response: true },
    });
    return (
      ['succeeded', 'captured'].includes(saved?.state ?? '') &&
      jsonOf(saved?.gateway_response).reconciliation_required !== true
    );
  }

  /**
   * The checkout leaves the cart as it is until Addi approves. Only the cart that
   * was bought is emptied: what the customer changed afterwards is another purchase.
   */
  private async emptyCart(orderId: number | null): Promise<void> {
    if (!orderId) return;
    try {
      const db = this.prisma.withoutScope();
      const order = await db.orders.findUnique({
        where: { id: orderId },
        select: { store_id: true, customer_id: true, created_at: true },
      });
      if (!order?.customer_id || !order.created_at) return;
      const cart = await db.carts.findFirst({
        where: {
          store_id: order.store_id,
          user_id: order.customer_id,
          OR: [{ last_activity_at: null }, { last_activity_at: { lte: order.created_at } }],
        },
        select: { id: true },
      });
      if (!cart) return;
      await db.$transaction([
        db.cart_items.deleteMany({ where: { cart_id: cart.id } }),
        db.carts.update({
          where: { id: cart.id },
          data: {
            subtotal: 0,
            state: 'converted',
            converted_order_id: orderId,
            converted_at: new Date(),
          },
        }),
      ]);
    } catch (error) {
      // The payment is already saved: a full cart never undoes it.
      this.logger.warn(`Cart of order ${orderId} not emptied: ${(error as Error).message}`);
    }
  }

  private async applyToLink(
    link: { id: number; store_id: number; wompi_response: unknown },
    attempt: AddiAttempt,
    outcome: 'succeeded' | 'failed' | 'cancelled' | null,
  ): Promise<void> {
    const db = this.prisma.withoutScope();
    const requestId = Number(
      (link.wompi_response as { payment_request_id?: unknown } | null)?.payment_request_id,
    );
    const saved = { ...jsonOf(link.wompi_response), addi: attempt };
    const wompi_response = saved as unknown as Prisma.InputJsonObject;
    if (outcome !== 'succeeded') {
      await db.payment_links.updateMany({
        where: { id: link.id, status: { not: 'paid' } },
        data: {
          ...(outcome ? { status: 'cancelled' as const } : {}),
          wompi_response,
          updated_at: new Date(),
        },
      });
      return;
    }
    const settles = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM payment_requests WHERE id = ${requestId} FOR UPDATE`;
      const request = await tx.payment_requests.findFirst({
        where: { id: requestId, store_id: link.store_id },
        select: { payment_link_id: true },
      });
      const otherId =
        request?.payment_link_id && request.payment_link_id !== link.id ? request.payment_link_id : null;
      // Locked: that page may be getting its own payment right now.
      if (otherId) await tx.$queryRaw`SELECT id FROM payment_links WHERE id = ${otherId} FOR UPDATE`;
      const other = otherId
        ? await tx.payment_links.findFirst({
            where: { id: otherId },
            select: { id: true, status: true, wompi_link_id: true },
          })
        : null;
      // Paid through its other page, although the request does not say so yet.
      const paidElsewhere = other?.status === 'paid';
      // Wompi's page opened after this request: it stays open in Wompi, so if it is paid
      // anyway `PaymentRequestsService` still has to know what it was for.
      const displaced = other && !paidElsewhere && !isAddiLink(other) ? other.id : null;
      const wompi_response = {
        ...saved,
        ...(displaced ? { displaced_link_id: displaced } : {}),
      } as unknown as Prisma.InputJsonObject;
      await tx.payment_links.updateMany({
        where: { id: link.id, status: { not: 'paid' } },
        data: {
          status: 'paid',
          transaction_id: attempt.notice?.application_id || attempt.reference,
          paid_at: new Date(),
          wompi_response,
          updated_at: new Date(),
        },
      });
      const { count } = paidElsewhere
        ? { count: 0 }
        : await tx.payment_requests.updateMany({
            where: {
              id: requestId,
              store_id: link.store_id,
              OR: [
                // With a transfer receipt in review the customer already paid another way.
                { status: { in: ['pending', 'expired'] } },
                // Repeated because the first notice did not finish; cancelled meanwhile, it goes back.
                { payment_link_id: link.id, status: { not: 'cancelled' } },
              ],
            },
            data: { payment_link_id: link.id, updated_at: new Date() },
          });
      if (count === 1) {
        if (displaced) {
          await tx.payment_links.updateMany({
            where: { id: displaced, status: 'active' },
            data: { status: 'cancelled', updated_at: new Date() },
          });
        }
        return true;
      }
      await tx.payment_links.updateMany({
        where: { id: link.id },
        data: {
          // Same rule as the payment of an order: it is not money until it is settled.
          status: 'cancelled',
          wompi_response: {
            ...jsonOf(wompi_response),
            unapplied: true,
            late_return: newAddiLateReturn(),
          } as unknown as Prisma.InputJsonObject,
        },
      });
      return false;
    });
    if (!settles) {
      // `returnLateApprovals` gives it back and tells the store.
      this.logger.warn(
        `Addi approved ${attempt.reference} but payment request ${requestId} was already closed`,
      );
      return;
    }
    // Settled by the same listener as every other link; a repeated notice changes nothing.
    await this.events.emitAsync('payment_link.paid', { payment_link_id: link.id, store_id: link.store_id });
    // That listener never throws: only the request says whether it was settled. If it was
    // not, the notice fails and Addi repeats it.
    const settled = await db.payment_requests.findFirst({
      where: { id: requestId, store_id: link.store_id },
      select: { status: true },
    });
    if (settled?.status !== 'paid') {
      throw new Error(`Payment request ${requestId} was not settled with Addi's ${attempt.reference}`);
    }
  }

  // ------------------------------------------------------------------ expiry

  /** Requests nobody finished: the order is closed and its inventory released. */
  @Cron('*/10 * * * *')
  async expireUnfinished(now = Date.now()): Promise<number> {
    const limit = now - ADDI_REQUEST_LIFE_MS - EXPIRY_MARGIN_MS;
    let expired = 0;
    try {
      const db = this.prisma.withoutScope();
      const rows = await db.payments.findMany({
        where: {
          state: 'pending',
          created_at: { lt: new Date(limit) },
          store_payment_method: { system_payment_method: { type: 'addi' } },
        },
        select: { id: true, gateway_response: true },
        // Newest first: the ones left to review never fill the batch.
        orderBy: { created_at: 'desc' },
        take: EXPIRY_BATCH,
      });
      for (const row of rows) {
        const attempt = readAddiAttempt(row.gateway_response);
        if (attempt?.review) continue;
        if (attempt && Date.parse(attempt.requested_at) > limit) continue;
        try {
          await this.closeOrderPayment(
            row.id, attempt, 'cancelled', 'EXPIRED', 'La solicitud de Addi venció sin terminarse.',
          );
          expired++;
        } catch (error) {
          // One order never stops the others.
          this.logger.error(`Addi payment ${row.id} could not expire: ${(error as Error).message}`);
        }
      }
      const overdue = {
        status: 'active' as const,
        wompi_link_id: { startsWith: ADDI_LINK_PREFIX },
        expires_at: { lt: new Date(now - EXPIRY_MARGIN_MS) },
      };
      // Approved for another amount: it stays open until the store looks at it. Asked apart
      // because a negated JSON filter also drops the rows without that key.
      const inReview = await db.payment_links.findMany({
        where: { ...overdue, wompi_response: { path: ['addi', 'review'], equals: true } },
        select: { id: true },
      });
      await db.payment_links.updateMany({
        where: { ...overdue, id: { notIn: inReview.map(({ id }) => id) } },
        data: { status: 'expired', updated_at: new Date() },
      });
    } catch (error) {
      this.logger.error(`Expiring Addi requests failed: ${(error as Error).message}`);
    }
    return expired;
  }

  /**
   * An order whose payment closed but could not be cancelled keeps its inventory
   * apart. Only one that was NEVER cancelled nor charged another way: a person may
   * have opened it again, voided its payment or taken part of the money.
   */
  @Cron('*/10 * * * *')
  async cancelUnreleasedOrders(now = Date.now()): Promise<void> {
    try {
      const rows = await this.prisma.withoutScope().payments.findMany({
        where: {
          state: { in: ['failed', 'cancelled'] },
          updated_at: { gt: new Date(now - REPAIR_WINDOW_MS), lt: new Date(now - 2 * 60_000) },
          store_payment_method: { system_payment_method: { type: 'addi' } },
          orders: {
            state: 'pending_payment',
            payments: { none: { state: { notIn: ['failed', 'cancelled'] } } },
            order_events: {
              none: {
                OR: [
                  { event_type: 'state_changed', to_state: 'cancelled' },
                  { event_type: 'payment_cancelled' },
                ],
              },
            },
          },
        },
        select: { order_id: true, state: true, gateway_response: true },
        take: EXPIRY_BATCH,
      });
      for (const row of rows) {
        await this.webhookHandler.cancelUnpaidAddiOrder(
          row.order_id, row.state === 'failed' ? 'failed' : 'cancelled', row.gateway_response,
        );
      }
    } catch (error) {
      this.logger.error(`Releasing Addi orders failed: ${(error as Error).message}`);
    }
  }

  // ---------------------------------------------------------- late approvals

  /**
   * Addi approved something that was already closed here (paid another way, cancelled
   * or expired). Nothing was sold, so Addi is asked to cancel the whole purchase, once,
   * and the store is told how it ended.
   */
  @Cron('*/5 * * * *')
  async returnLateApprovals(now = Date.now()): Promise<void> {
    const attend = async (kind: string, id: number, work: () => Promise<void>) => {
      try {
        await work();
      } catch (error) {
        this.logger.error(`Late Addi ${kind} ${id} not attended: ${(error as Error).message}`);
      }
    };
    try {
      const db = this.prisma.withoutScope();
      const payments = await db.payments.findMany({
        where: {
          store_payment_method: { system_payment_method: { type: 'addi' } },
          OR: DUE_LATE_STATUSES.map((status) => ({
            gateway_response: { path: ['late_return', 'status'], equals: status },
          })),
        },
        select: { id: true, order_id: true, gateway_response: true },
        orderBy: { id: 'desc' },
        take: EXPIRY_BATCH,
      });
      for (const row of payments) {
        if (!isLateReturnDue(row.gateway_response, now)) continue;
        await attend('payment', row.id, () => this.returnLatePayment(row.id, row.order_id, now));
      }
      const links = await db.payment_links.findMany({
        where: {
          wompi_link_id: { startsWith: ADDI_LINK_PREFIX },
          OR: DUE_LATE_STATUSES.map((status) => ({
            wompi_response: { path: ['late_return', 'status'], equals: status },
          })),
        },
        select: { id: true, wompi_response: true },
        orderBy: { id: 'desc' },
        take: EXPIRY_BATCH,
      });
      for (const row of links) {
        if (!isLateReturnDue(row.wompi_response, now)) continue;
        await attend('link', row.id, () => this.returnLateLink(row.id, now));
      }
    } catch (error) {
      this.logger.error(`Attending late Addi approvals failed: ${(error as Error).message}`);
    }
  }

  /** The late payment and its order, under the lock every change of the order takes. */
  private async lockLatePayment(
    tx: Prisma.TransactionClient,
    paymentId: number,
    orderId: number,
  ): Promise<{ order: LateOrder; payment: LatePayment; late: AddiLateReturn; attempt: AddiAttempt } | null> {
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;
    const order = await tx.orders.findUnique({ where: { id: orderId }, select: LATE_ORDER_SELECT });
    const payment = await tx.payments.findUnique({ where: { id: paymentId }, select: LATE_PAYMENT_SELECT });
    const late = readAddiLateReturn(payment?.gateway_response);
    const attempt = readAddiAttempt(payment?.gateway_response);
    return order && payment && late && attempt ? { order, payment, late, attempt } : null;
  }

  private async returnLatePayment(paymentId: number, orderId: number, now: number): Promise<void> {
    const claim = await this.prisma.withoutScope().$transaction(async (tx) => {
      const row = await this.lockLatePayment(tx, paymentId, orderId);
      if (!row || !isLateReturnDue(row.payment.gateway_response, now)) return null;
      const { order, payment, late } = row;
      // Addi was already asked to cancel it and may have done so: it is never kept after that.
      if (!CLOSED_ORDER_STATES.includes(order.state) && late.status !== 'asking') {
        const kept = await this.keepLatePayment(tx, order, payment);
        // It was already waiting for the other charge, and still is.
        return kept.how === 'held' && late.status === 'held' ? null : { ...row, kept };
      }
      await this.saveLate(tx, order, payment, {
        status: 'asking',
        at: new Date(now).toISOString(),
        message: 'Se le está pidiendo a Addi que cancele esta compra.',
      });
      return { ...row, kept: null };
    });
    if (!claim) return;
    const { order, attempt, kept } = claim;
    const amount = Number(claim.payment.amount);
    const label = `el pedido ${order.order_number ?? `#${orderId}`}`;
    const about = { amount, order_id: orderId, payment_id: paymentId };
    if (kept) {
      await this.bookKept(order, claim.payment, kept);
      this.tellStore({
        ...about,
        store_id: order.store_id,
        title: 'Pago tardío con Addi',
        body: `Addi aprobó ${money(amount)} de ${label} después de cerrarse su pago. ${kept.message}`,
        reason: 'addi_late_kept',
      });
      return;
    }
    const late_return = await this.askLateReturn(order.store_id, attempt, amount);
    const after = await this.saveLateReturn(paymentId, orderId, late_return);
    if (!after) return;
    if (after.unpaid) {
      this.tellStore({
        ...about,
        store_id: order.store_id,
        title: 'Pedido abierto sin pago',
        body: `Addi canceló la compra de ${money(amount)} de ${label}, pero ese pedido está abierto otra vez y quedó sin pago. Cóbralo de nuevo o cancélalo; no lo entregues sin cobrar.`,
        reason: 'addi_late_unpaid',
      });
      return;
    }
    this.tellLateReturn(
      order.store_id,
      `${label}, que ${after.open ? 'está abierto otra vez' : 'ya estaba cancelado'}`,
      late_return,
      about,
    );
  }

  /** Writes how a late purchase is; its state always comes from `addiPaymentState`. */
  private async saveLate(
    tx: Prisma.TransactionClient,
    order: Pick<LateOrder, 'state'>,
    payment: Pick<LatePayment, 'id' | 'gateway_response'>,
    late_return: AddiLateReturn,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    await tx.payments.update({
      where: { id: payment.id },
      data: {
        // `cancelled`, not `refunded`: that one counts as money received whose way out is in
        // `refunds`, and this never entered a sale. `paid_at` stays, so a repeated notice
        // does not bring it back.
        state: addiPaymentState(late_return, !CLOSED_ORDER_STATES.includes(order.state)),
        gateway_response: {
          ...jsonOf(payment.gateway_response),
          ...extra,
          late_return,
        } as unknown as Prisma.InputJsonObject,
        updated_at: new Date(),
      },
    });
  }

  /** Saves what Addi answered, unless somebody settled it meanwhile. */
  private async saveLateReturn(
    paymentId: number,
    orderId: number,
    late_return: AddiLateReturn,
  ): Promise<{ open: boolean; unpaid: boolean } | null> {
    return this.prisma.withoutScope().$transaction(async (tx) => {
      const row = await this.lockLatePayment(tx, paymentId, orderId);
      if (row?.late.status !== 'asking') return null;
      const { order, payment } = row;
      await this.saveLate(tx, order, payment, late_return);
      if (CLOSED_ORDER_STATES.includes(order.state)) return { open: false, unpaid: false };
      const paid = await syncOrderBalanceFromPayments(tx, orderId);
      return {
        open: true,
        unpaid: late_return.status === 'returned' && paid < Number(order.grand_total) - 0.01,
      };
    });
  }

  /**
   * Addi paid a late purchase: under the lock of its order, its money goes where it
   * belongs. It never pays more than what the order owes; the rest is left to be given
   * back, so a purchase charged twice loses neither payment.
   */
  private async keepLatePayment(
    tx: Prisma.TransactionClient,
    order: LateOrder,
    payment: LatePayment,
    /** Who said that Addi paid it; without it, the order was open when it arrived. */
    answeredBy?: number | null,
  ): Promise<KeptLate> {
    const amount = Number(payment.amount);
    const save = async (
      how: KeptLate['how'],
      message: string,
      extra: Record<string, unknown> = {},
    ): Promise<KeptLate> => {
      const late_return: AddiLateReturn = {
        status: how === 'held' ? 'held' : 'kept',
        at: new Date().toISOString(),
        message,
        ...(answeredBy ? { answered_by_user_id: answeredBy } : {}),
      };
      await this.saveLate(tx, order, payment, late_return, extra);
      return { how, message };
    };
    if (CLOSED_ORDER_STATES.includes(order.state)) {
      const kept = await save(
        'refund',
        'Addi pagó esta compra y el pedido está cancelado. Devuélvele el dinero al cliente y cierra la devolución en el pedido.',
      );
      await this.webhookHandler.recordLateAddiRefund(tx, {
        order_id: order.id,
        payment_id: payment.id,
        amount: payment.amount,
      });
      return kept;
    }
    const toReconcile = { reconciliation_required: true, reconciliation_reason: LATE_APPROVAL_REASON };
    if (order.payment_form === '2') {
      return save(
        'credit',
        'Addi pagó esta compra y el pedido se vendió a crédito: quedó como saldo a favor del cliente. Devuélvelo o abónalo a su deuda.',
        { ...toReconcile, applied_amount: 0 },
      );
    }
    const others = await tx.payments.findMany({
      where: { order_id: order.id, id: { not: payment.id } },
      select: {
        id: true,
        state: true,
        amount: true,
        withheld_amount: true,
        paid_at: true,
        gateway_response: true,
      },
    });
    if (others.some(({ state }) => ['pending', 'authorized'].includes(state))) {
      // The person ends that charge and answers again.
      if (answeredBy !== undefined) throw new VendixHttpException(ErrorCodes.PAY_ADDI_LATE_CHARGE_001);
      return save(
        'held',
        'Este pedido tiene otro cobro en curso. Confírmalo o anúlalo, y Vendix decide solo si este pago de Addi cuenta o se devuelve.',
      );
    }
    const paid = getPaidTowardSale({ ...order, payments: others }).toNumber();
    const owed = Math.max(Math.round((Number(order.grand_total) - paid) * 100) / 100, 0);
    const applied = Math.min(owed, amount);
    // The only payment of the whole order books its totals, like any other one.
    const whole = Math.abs(Number(order.grand_total) - amount) < 0.01 && Math.abs(owed - amount) < 0.01;
    const sale = applied > 0 && !whole
      ? await resolvePaymentReceivedSaleFields(tx, {
          order_id: order.id,
          payment_id: payment.id,
          amount: applied,
        })
      : null;
    // Without a share that adds up nothing is booked: a person reconciles it.
    if (applied <= 0 || (sale && !saleShareMatches(sale, applied))) {
      const kept = await save(
        'surplus',
        applied > 0
          ? 'Addi pagó esta compra y cuenta en el pedido, pero no se sumó a la contabilidad: regístrala a mano.'
          : 'Addi pagó esta compra y el pedido ya estaba pagado. Devuélvele este dinero al cliente: no se sumó a la contabilidad.',
        toReconcile,
      );
      await syncOrderBalanceFromPayments(tx, order.id);
      return { ...kept, counts: applied > 0 };
    }
    const surplus = Math.round((amount - applied) * 100) / 100;
    const left = Math.round((owed - applied) * 100) / 100;
    const waits = ['created', 'pending_payment'].includes(order.state);
    const kept = await save(
      'sale',
      surplus > 0
        ? `Addi pagó esta compra. ${money(applied)} completaron el pago del pedido y sobran ${money(surplus)}: devuélveselos al cliente.`
        : left > 0.01
          ? `Addi pagó esta compra y ya cuenta en este pedido. Todavía faltan ${money(left)} por cobrar.`
          : `Addi lo aprobó después de cerrarse el pago y ya cuenta como pago de este pedido.${
              waits ? ' Confírmalo para entregarlo o cancélalo para devolver el dinero.' : ''
            }`,
      {
        ...(sale
          ? surplus > 0
            ? withOverpaidSale(null, sale, surplus)
            : withRecognizedSale(null, sale)
          : {}),
        ...(surplus > 0
          ? toReconcile
          : { reconciliation_required: false, reconciliation_resolution: 'kept_in_order' }),
      },
    );
    await syncOrderBalanceFromPayments(tx, order.id);
    kept.counts = true;
    if (left <= 0.01 && order.state === 'created') {
      // The store had voided this payment. Paid and `created`, nothing would let it go on:
      // «Confirmar pago» is offered while it waits for its payment.
      await tx.orders.update({
        where: { id: order.id },
        data: { state: 'pending_payment', updated_at: new Date() },
      });
      await this.orderHistory?.record(tx, {
        orderId: order.id,
        storeId: order.store_id,
        organizationId: order.stores?.organization_id,
        type: 'state_changed',
        fromState: 'created',
        toState: 'pending_payment',
        source: 'system',
      });
    }
    return kept;
  }

  /** Once saved: only what pays the sale is income; of a credit sale, customer balance. */
  private async bookKept(order: LateOrder, payment: LatePayment, kept: KeptLate): Promise<void> {
    if (kept.how === 'sale') await this.webhookHandler.bookKeptAddiPayment(payment.id);
    if (kept.how !== 'credit') return;
    this.events.emit('credit.online_payment_unapplied', {
      store_id: order.store_id,
      organization_id: order.stores?.organization_id ?? null,
      store_payment_method_id: payment.store_payment_method_id ?? null,
      customer_id: order.customer_id ?? null,
      order_id: order.id,
      order_number: order.order_number ?? null,
      payment_id: payment.id,
      amount: Number(payment.amount),
      unapplied_amount: Number(payment.amount),
      // Whoever has to know is told apart, as a late payment of Addi.
      already_noticed: true,
    });
  }

  /** What stops the store from answering now; `false` when that answer was already given. */
  private assertAnswerable(late: AddiLateReturn, answer: AddiLateAnswer): boolean {
    const target: AddiLateReturn['status'] = answer === 'paid' ? 'kept' : 'returned';
    if (late.status === target) return false;
    if (late.status === 'kept' || late.status === 'returned') {
      throw new VendixHttpException(ErrorCodes.PAY_ADDI_LATE_RESOLVED_001);
    }
    if (late.status === 'held') throw new VendixHttpException(ErrorCodes.PAY_ADDI_LATE_CHARGE_001);
    if (!needsLateAnswer(late)) throw new VendixHttpException(ErrorCodes.PAY_ADDI_RETURNING_001);
    return true;
  }

  /**
   * The store says how a late purchase ended when Addi did not: it cancelled it, or paid
   * it. The same answer again changes nothing; the opposite one is refused.
   * `payment_applied` says whether this answer paid the order.
   */
  async answerLatePayment(
    storeId: number,
    paymentId: number,
    answer: AddiLateAnswer,
    userId: number | null,
  ): Promise<{
    status: AddiLateReturn['status'];
    message: string;
    order_id: number;
    payment_id: number;
    payment_applied: boolean;
  }> {
    const db = this.prisma.withoutScope();
    const found = await db.payments.findFirst({
      where: { id: paymentId, orders: { store_id: storeId } },
      select: { order_id: true },
    });
    if (!found) throw new VendixHttpException(ErrorCodes.PAY_FIND_001);
    const result = await db.$transaction(async (tx) => {
      const row = await this.lockLatePayment(tx, paymentId, found.order_id);
      if (!row) throw new VendixHttpException(ErrorCodes.PAY_FIND_001);
      const { order, payment, late } = row;
      if (!this.assertAnswerable(late, answer)) return { ...row, kept: null, message: late.message };
      if (answer === 'returned') {
        const returned = this.returnedByStore(userId);
        await this.saveLate(tx, order, payment, returned);
        return { ...row, kept: null, message: returned.message };
      }
      const kept = await this.keepLatePayment(tx, order, payment, userId);
      return { ...row, kept, message: kept.message };
    });
    if (result.kept) await this.bookKept(result.order, result.payment, result.kept);
    return {
      status: answer === 'paid' ? 'kept' : 'returned',
      message: result.message,
      order_id: found.order_id,
      payment_id: paymentId,
      payment_applied: result.kept?.counts === true,
    };
  }

  /** Same as `answerLatePayment` for a payment page. */
  async answerLateRequest(
    storeId: number,
    requestId: number,
    answer: AddiLateAnswer,
    userId: number | null,
  ): Promise<{ status: AddiLateReturn['status']; message: string }> {
    return this.prisma.withoutScope().$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM payment_requests WHERE id = ${requestId} FOR UPDATE`;
      const links = await tx.payment_links.findMany({
        where: addiLateLinksOf(storeId, requestId),
        orderBy: { id: 'desc' },
        select: { id: true, wompi_response: true },
      });
      // The one that waits for the answer; without any, the last one says how it ended.
      const link = links.find((row) => needsLateAnswer(readAddiLateReturn(row.wompi_response))) ?? links[0];
      const late = readAddiLateReturn(link?.wompi_response);
      if (!link || !late) throw new VendixHttpException(ErrorCodes.PAY_FIND_001);
      if (!this.assertAnswerable(late, answer)) return { status: late.status, message: late.message };
      const late_return: AddiLateReturn =
        answer === 'returned'
          ? this.returnedByStore(userId)
          : {
              status: 'kept',
              at: new Date().toISOString(),
              message: 'Addi pagó esta compra, que no se sumó a esta solicitud ni a la contabilidad. Devuélvele el dinero al cliente.',
              ...(userId ? { answered_by_user_id: userId } : {}),
            };
      await tx.payment_links.update({
        where: { id: link.id },
        data: {
          status: answer === 'paid' ? 'paid' : 'cancelled',
          wompi_response: { ...jsonOf(link.wompi_response), late_return } as unknown as Prisma.InputJsonObject,
          updated_at: new Date(),
        },
      });
      return { status: late_return.status, message: late_return.message };
    });
  }

  private returnedByStore(userId: number | null): AddiLateReturn {
    return {
      status: 'returned',
      at: new Date().toISOString(),
      message: 'La tienda confirmó que Addi ya canceló esta compra. No devuelvas este dinero otra vez.',
      ...(userId ? { answered_by_user_id: userId } : {}),
    };
  }

  private async returnLateLink(linkId: number, now: number): Promise<void> {
    const db = this.prisma.withoutScope();
    const claim = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM payment_links WHERE id = ${linkId} FOR UPDATE`;
      const link = await tx.payment_links.findFirst({ where: { id: linkId } });
      const saved = jsonOf(link?.wompi_response);
      const attempt = readAddiAttempt(saved);
      if (!link || !attempt || saved.unapplied !== true || !isLateReturnDue(saved, now)) return null;
      const asking: AddiLateReturn = {
        status: 'asking',
        at: new Date(now).toISOString(),
        message: 'Se le está pidiendo a Addi que cancele esta compra.',
      };
      await tx.payment_links.update({
        where: { id: linkId },
        data: {
          wompi_response: { ...saved, late_return: asking } as unknown as Prisma.InputJsonObject,
          updated_at: new Date(),
        },
      });
      return { link, saved, attempt };
    });
    if (!claim) return;
    const { link, saved, attempt } = claim;
    const amount = Number(link.amount_in_cents) / 100;
    const late_return = await this.askLateReturn(link.store_id, attempt, amount);
    // Nobody answers while Addi is being asked, so what was read is still what is saved.
    await db.payment_links.updateMany({
      where: { id: linkId },
      data: {
        wompi_response: { ...saved, late_return } as unknown as Prisma.InputJsonObject,
        updated_at: new Date(),
      },
    });
    this.tellLateReturn(link.store_id, `«${link.name}», que ya se había pagado o cancelado`, late_return, {
      amount,
      payment_request_id: Number(saved.payment_request_id) || null,
    });
  }

  private async askLateReturn(
    storeId: number,
    attempt: AddiAttempt,
    amount: number,
  ): Promise<AddiLateReturn> {
    const answer = (status: AddiLateReturn['status'], message: string): AddiLateReturn => ({
      status,
      at: new Date().toISOString(),
      message,
    });
    const account = await this.accountOf(storeId, attempt.account);
    if (!account?.config.client_secret) {
      return answer('rejected', 'La tienda ya no tiene las llaves de Addi: cancela esta compra en su portal de aliados.');
    }
    try {
      await this.client(account).cancel(attempt.reference, amount);
      return answer('returned', 'Llegó tarde y Addi ya canceló esta compra. No devuelvas este dinero otra vez.');
    } catch (error) {
      this.logger.error(`Late Addi purchase ${attempt.reference} not cancelled: ${(error as Error).message}`);
      // 409 does not say whether an earlier request already cancelled it.
      const refused = refusedByGateway(error) && (error as AddiApiError).statusCode !== 409;
      return refused
        ? answer('rejected', 'Addi no aceptó cancelar esta compra: cancélala en su portal de aliados.')
        : answer('unconfirmed', 'Addi no confirmó si canceló esta compra: revísala en su portal de aliados.');
    }
  }

  private tellLateReturn(
    store_id: number,
    label: string,
    { status }: AddiLateReturn,
    about: Pick<OnlineMoneyAttentionEvent, 'amount' | 'order_id' | 'payment_id' | 'payment_request_id'>,
  ): void {
    const next =
      status === 'returned'
        ? 'Vendix le pidió a Addi cancelar esa compra y Addi la canceló: no devuelvas ese dinero otra vez.'
        : status === 'rejected'
          ? 'Vendix no pudo cancelar esa compra en Addi: cancélala en el portal de aliados de Addi para que el cliente no la pague.'
          : 'Addi todavía no confirma si canceló esa compra: revísala en el portal de aliados de Addi antes de devolver algo.';
    const where = about.order_id ? 'en ese pago del pedido' : 'en Solicitudes de pago';
    const answer =
      status === 'returned' ? '' : ` Cuando sepas cómo quedó, dilo ${where}: mientras tanto no cuenta como dinero recibido.`;
    this.tellStore({
      ...about,
      store_id,
      title: status === 'returned' ? 'Addi canceló una compra tardía' : 'Compra tardía de Addi por revisar',
      body: `Addi aprobó ${money(about.amount)} para ${label}. ${next}${answer}`,
      reason: `addi_late_${status}`,
    });
  }

  // ----------------------------------------------------------------- helpers

  private client(account: AddiAccount): AddiClient {
    return new AddiClient(account.config);
  }

  private methodOf(storeId: number, enabledOnly: boolean) {
    return this.prisma.withoutScope().store_payment_methods.findFirst({
      where: {
        store_id: storeId,
        system_payment_method: { type: 'addi', ...(enabledOnly ? { is_active: true } : {}) },
        ...(enabledOnly ? { state: 'enabled' as const } : {}),
      },
      select: { custom_config: true },
    });
  }

  private async enabledAccount(storeId: number): Promise<AddiAccount | null> {
    const method = await this.methodOf(storeId, true);
    return currentAddiAccount(method?.custom_config, this.encryption);
  }

  /** Also with the method turned off: what was asked before still has to be confirmed. */
  private async accountOf(storeId: number, accountId: string): Promise<AddiAccount | null> {
    const method = await this.methodOf(storeId, false);
    return addiAccountOf(method?.custom_config, this.encryption, accountId);
  }

  private orderPayment(orderId: number) {
    return this.prisma.withoutScope().payments.findFirst({
      where: {
        order_id: orderId,
        store_payment_method: { system_payment_method: { type: 'addi' } },
      },
      orderBy: { id: 'desc' },
    });
  }

  private pageOf(attempt: AddiAttempt): { checkout_url: string; expires_at: string } {
    return { checkout_url: attempt.checkout_url!, expires_at: attempt.expires_at };
  }

  /**
   * Under the caller's lock: the attempt to use. `alive`, it already has its page;
   * otherwise it is this caller who has to ask for it.
   */
  private claimAttempt(
    saved: AddiAttempt | null,
    account: AddiAccount | null,
    reference: string,
  ): { attempt: AddiAttempt; alive: boolean } {
    if (saved) {
      if (!isAddiAttemptAlive(saved)) throw new VendixHttpException(ErrorCodes.PAY_ADDI_EXPIRED_001);
      if (saved.checkout_url) return { attempt: saved, alive: true };
      if (Date.now() - Date.parse(saved.starting_at) < STARTING_MS) {
        throw new VendixHttpException(ErrorCodes.PAY_ADDI_STARTING_001);
      }
    }
    if (!account || (saved && saved.account !== account.id)) {
      throw new VendixHttpException(ErrorCodes.PAY_ADDI_UNAVAILABLE_001);
    }
    const now = Date.now();
    const starting_at = new Date(now).toISOString();
    return {
      alive: false,
      // An unanswered attempt keeps its reference: Addi may have received it.
      attempt: saved
        ? { ...saved, starting_at }
        : {
            reference,
            account: account.id,
            starting_at,
            requested_at: starting_at,
            expires_at: new Date(now + ADDI_REQUEST_LIFE_MS).toISOString(),
          },
    };
  }

  private async openRequest(input: {
    account: AddiAccount;
    attempt: AddiAttempt;
    currency: string;
    customer: AddiCustomer;
    redirectUrl: string;
    purchase: AddiPurchase;
    save: (attempt: AddiAttempt) => Promise<{ count: number }>;
    refuse: (attempt: AddiAttempt, message: string) => Promise<unknown>;
  }): Promise<{ checkout_url: string; expires_at: string }> {
    const { account, attempt, purchase } = input;
    // Addi may have received it: the next try goes with the same reference.
    const retryLater = async (): Promise<never> => {
      await input.save({ ...attempt, starting_at: new Date(0).toISOString() });
      throw new VendixHttpException(ErrorCodes.PAY_ADDI_UNREACHABLE_001);
    };
    let limits: AddiAvailability;
    try {
      limits = await this.availabilityIn(account, purchase.amount, input.currency);
    } catch {
      return retryLater();
    }
    if (!limits.available) {
      const message = limits.message ?? ErrorCodes.PAY_ADDI_UNAVAILABLE_001.devMessage;
      await input.refuse(attempt, message);
      throw new VendixHttpException(ErrorCodes.PAY_ADDI_REFUSED_001, message);
    }
    let checkout_url: string;
    try {
      checkout_url = await this.client(account).createApplication({
        reference: attempt.reference,
        ...purchase,
        customer: input.customer,
        callback_url: `${publicApiBaseUrl(this.config)}/store/webhooks/addi`,
        redirect_url: input.redirectUrl,
      });
    } catch (error) {
      const status = error instanceof AddiApiError ? error.statusCode : undefined;
      this.logger.warn(`Addi request ${attempt.reference} not opened: ${(error as Error).message}`);
      if (error instanceof AddiApiError && refusedByGateway(error)) {
        const message =
          status === 409
            ? 'Ya tienes una solicitud o un crédito activo con Addi. Elige otro medio de pago.'
            : 'Addi no pudo recibir la solicitud. Revisa tus datos o elige otro medio de pago.';
        await input.refuse(attempt, message);
        throw new VendixHttpException(ErrorCodes.PAY_ADDI_REFUSED_001, message);
      }
      return retryLater();
    }
    const opened = { ...attempt, checkout_url };
    // Closed while Addi answered: the customer is not sent to pay something closed.
    const { count } = await input.save(opened);
    if (count !== 1) throw new VendixHttpException(ErrorCodes.PAY_ADDI_CLOSED_001);
    return this.pageOf(opened);
  }

  private async closeOrderPayment(
    paymentId: number,
    attempt: AddiAttempt | null,
    status: 'failed' | 'cancelled',
    reason: string,
    message: string,
  ): Promise<void> {
    await this.webhookHandler.applyAddiPayment(paymentId, status, {
      addi: { ...(attempt ?? {}), closed_as: reason, message },
      transaction: { status_message: message },
    });
  }
}
