import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'crypto';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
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
  ADDI_LINK_PREFIX,
  ADDI_REQUEST_LIFE_MS,
  type AddiAttempt,
  isAddiAttemptAlive,
  readAddiAttempt,
  readAddiMessage,
} from '../utils/addi-attempt.util';
import { PaymentEncryptionService } from './payment-encryption.service';
import { WebhookHandlerService } from './webhook-handler.service';

/** Why Addi cannot be used for a purchase; the page says `message` as it comes. */
export interface AddiAvailability {
  available: boolean;
  message: string | null;
  min_amount: number | null;
  max_amount: number | null;
}

export type AddiNoticeResult = 'applied' | 'ignored' | 'unauthorized';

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

const NOTICE_STATUS: Record<string, 'succeeded' | 'failed' | 'cancelled'> = {
  APPROVED: 'succeeded',
  REJECTED: 'failed',
  DECLINED: 'failed',
  ABANDONED: 'cancelled',
};

const CLOSED_MESSAGE: Record<string, string> = {
  REJECTED: 'Addi no aprobó la compra.',
  DECLINED: 'Addi no aprobó la compra.',
  ABANDONED: 'El cliente no terminó la solicitud en Addi.',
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
  ) {}

  // ------------------------------------------------------------ availability

  /** Whether `amount` can be paid with Addi in this store, asking Addi for its limits. */
  async availability(storeId: number, amount: number, currency = 'COP'): Promise<AddiAvailability> {
    return this.availabilityIn(await this.enabledAccount(storeId), amount, currency);
  }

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
  } | null> {
    const payment = await this.orderPayment(orderId);
    if (!payment) return null;
    if (payment.state !== 'pending') {
      const received = ['succeeded', 'captured', 'partially_refunded', 'refunded'].includes(payment.state);
      return received
        ? { status: 'approved', message: null, checkout_url: null }
        : {
            status: 'closed',
            message: readAddiMessage(payment.gateway_response) ?? 'El pedido se cerró sin pagarse.',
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

  /** The customer prefers to pay another way: closes the order and frees its inventory. */
  async abandonOrder(orderId: number): Promise<void> {
    const payment = await this.orderPayment(orderId);
    if (payment?.state !== 'pending') return;
    const attempt = readAddiAttempt(payment.gateway_response);
    if (attempt?.review) throw new VendixHttpException(ErrorCodes.PAY_ADDI_CLOSED_001);
    await this.closeOrderPayment(
      payment.id, attempt, 'cancelled', 'ABANDONED', 'El cliente prefirió pagar de otra forma.',
    );
  }

  // --------------------------------------------------------- payment requests

  /** Same as `startOrder` for a payment page; its attempt lives in `payment_links`. */
  async startPaymentRequest(input: {
    storeId: number;
    request: { id: number; amount: unknown; currency: string; description: string };
    customer: AddiCustomer;
    redirectUrl: string;
  }): Promise<{ checkout_url: string; expires_at: string }> {
    const { storeId, request } = input;
    const account = await this.enabledAccount(storeId);
    const amount = Number(request.amount);
    const db = this.prisma.withoutScope();

    const claim = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM payment_requests WHERE id = ${request.id} FOR UPDATE`;
      const last = await tx.payment_links.findFirst({
        where: this.openLinksOf(storeId, request.id),
        orderBy: { id: 'desc' },
      });
      const saved = readAddiAttempt(last?.wompi_response);
      if (saved?.review) throw new VendixHttpException(ErrorCodes.PAY_ADDI_CLOSED_001);
      // A payment page outlives its Addi request: once that one expires, it opens another.
      const open = saved && isAddiAttemptAlive(saved) ? last : null;
      const suffix = randomBytes(7).toString('hex');
      const { attempt, alive } = this.claimAttempt(
        open ? saved : null,
        account,
        `addi_${storeId}_L${suffix}`,
      );
      if (open && alive) return { linkId: open.id, attempt, alive };
      const wompi_response = {
        payment_request_id: request.id,
        addi: attempt,
      } as unknown as Prisma.InputJsonObject;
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
          wompi_response: {
            payment_request_id: request.id,
            addi: attempt,
          } as unknown as Prisma.InputJsonObject,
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
  } | null> {
    const link = await this.prisma.withoutScope().payment_links.findFirst({
      where: { ...this.openLinksOf(storeId, requestId), status: undefined },
      orderBy: { id: 'desc' },
      select: { status: true, wompi_response: true },
    });
    const attempt = readAddiAttempt(link?.wompi_response);
    if (!link || !attempt || link.status === 'paid') return null;
    // Addi approved it for another amount: nobody pays again until the store looks at it.
    const review = attempt.review === true && link.status !== 'cancelled';
    const open = link.status === 'active' && isAddiAttemptAlive(attempt);
    return {
      waiting: open || review,
      message: open ? null : (attempt.message ?? null),
      checkout_url: open ? (attempt.checkout_url ?? null) : null,
    };
  }

  async abandonPaymentRequest(storeId: number, requestId: number): Promise<void> {
    const last = await this.prisma.withoutScope().payment_links.findFirst({
      where: this.openLinksOf(storeId, requestId),
      orderBy: { id: 'desc' },
      select: { wompi_response: true },
    });
    if (readAddiAttempt(last?.wompi_response)?.review) {
      throw new VendixHttpException(ErrorCodes.PAY_ADDI_CLOSED_001);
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
      await db.payments.updateMany({
        where: { id: payment!.id, state: 'pending' },
        data: {
          gateway_response: { addi: known } as unknown as Prisma.InputJsonObject,
          updated_at: new Date(),
        },
      });
    }
    return 'applied';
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
    if (status === 'succeeded') await this.emptyCart(payment.order_id);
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
    const wompi_response = {
      payment_request_id: requestId,
      addi: attempt,
    } as unknown as Prisma.InputJsonObject;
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
      const { count } = await tx.payment_requests.updateMany({
        where: {
          id: requestId,
          store_id: link.store_id,
          OR: [
            { status: { in: ['pending', 'awaiting_confirmation', 'expired'] } },
            { payment_link_id: link.id },
          ],
        },
        data: { payment_link_id: link.id, updated_at: new Date() },
      });
      return count === 1;
    });
    if (!settles) {
      this.logger.error(
        `Addi approved ${attempt.reference} but payment request ${requestId} was already closed: the money must be returned or applied by hand`,
      );
      return;
    }
    // Settled by the same listener as every other link; a repeated notice changes nothing.
    this.events.emit('payment_link.paid', { payment_link_id: link.id, store_id: link.store_id });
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
      await db.payment_links.updateMany({
        where: {
          status: 'active',
          wompi_link_id: { startsWith: ADDI_LINK_PREFIX },
          expires_at: { lt: new Date(now - EXPIRY_MARGIN_MS) },
        },
        data: { status: 'expired', updated_at: new Date() },
      });
    } catch (error) {
      this.logger.error(`Expiring Addi requests failed: ${(error as Error).message}`);
    }
    return expired;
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
    save: (attempt: AddiAttempt) => Promise<unknown>;
    refuse: (attempt: AddiAttempt, message: string) => Promise<unknown>;
  }): Promise<{ checkout_url: string; expires_at: string }> {
    const { account, attempt, purchase } = input;
    const limits = await this.availabilityIn(account, purchase.amount, input.currency);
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
      // It may have been received: the next try goes with the same reference.
      await input.save({ ...attempt, starting_at: new Date(0).toISOString() });
      throw new VendixHttpException(ErrorCodes.PAY_ADDI_UNREACHABLE_001);
    }
    const opened = { ...attempt, checkout_url };
    await input.save(opened);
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
