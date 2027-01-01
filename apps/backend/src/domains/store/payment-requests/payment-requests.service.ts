import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { createHash, randomBytes } from 'crypto';
import { RequestContextService } from '@common/context/request-context.service';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { ResponseService } from '@common/responses/response.service';
import { S3Service } from '@common/services/s3.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { PaymentLinksService } from '../payment-links/payment-links.service';
import { addiLateLinksOf, needsLateAnswer, readAddiLateReturn } from '../payments/utils/addi-attempt.util';
import {
  ADDI_LINK_PREFIX,
  ONLINE_MONEY_ATTENTION_EVENT,
  type OnlineMoneyAttentionEvent,
  isAddiLink,
} from '../payments/utils/addi-attempt.util';
import { SessionsService } from '../cash-registers/sessions/sessions.service';
import { PaymentRequestQueryDto } from './dto/payment-request.dto';
import {
  PaymentRequestCancelledEvent,
  PaymentRequestRejectedEvent,
} from '../../ecommerce/payment-requests/interfaces/payment-request-events.interface';
import {
  extendLodgingHoldInTx,
  lodgingResubmitDeadlineInTx,
} from '../hospitality/reservations/booking-engine/lodging-hold-resubmit';
import { bookingIdFromRentalPurpose } from '../reservations/rental-prepay/rental-prepay-purpose';

const RENTAL_ORDER_READS = 8;
const RENTAL_ORDER_DELAY_MS = 300;

type Tx = Prisma.TransactionClient;

/** How the money arrived. */
export type PaymentRequestPayMethod = 'wompi' | 'addi' | 'transfer' | 'manual';

/** Gateway of the link a request was paid with (QUI-1406: Addi has its own). */
export function gatewayOfLink(link: { wompi_link_id?: string | null } | null | undefined): 'wompi' | 'addi' {
  return isAddiLink(link) ? 'addi' : 'wompi';
}

/** Payload of the `payment_request.paid` event (emitted once, after commit). */
export interface PaymentRequestPaidEvent {
  store_id: number;
  payment_request_id: number;
  purpose: string;
  amount: number;
  method: PaymentRequestPayMethod;
  paid_at: Date;
  /** Staff user who confirmed it (admin transfer confirmation); absent for Wompi and customer pages. */
  confirmed_by_user_id?: number | null;
  /** Wompi and Addi: the page's payment link and the gateway's transaction id (reconciliation, refunds). */
  payment_link_id?: number | null;
  transaction_id?: string | null;
  /** Confirmed from Pagos: it was already checked against the bank (QUI-1488). */
  bank_verified?: boolean;
}

export interface CreatePaymentRequestInput {
  /** Free tag of the consumer (e.g. `service_deposit`). */
  purpose: string;
  amount: number | string | Prisma.Decimal;
  description: string;
  expires_at?: Date | null;
  currency?: string;
  created_by_user_id?: number | null;
}

export interface MarkPaidOptions {
  method: PaymentRequestPayMethod;
  confirmed_by_user_id?: number | null;
  /** A confirmed Wompi payment may land after the hold expired. */
  allow_late?: boolean;
}

/** Statuses a payment can still settle. */
const OPEN_STATUSES = ['pending', 'awaiting_confirmation'] as const;

/** sha256 hex of a public token: the only form that is stored. */
export function hashPaymentRequestToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Payment requests: a generic "pay this amount" page (S15 / S3). Other domains
 * call `createInTx` to open one and listen to `payment_request.paid` to settle
 * what it collects. Paying is claimed with `updateMany`, so a repeated Wompi
 * event or a double click settles it exactly once.
 */
@Injectable()
export class PaymentRequestsService {
  private readonly logger = new Logger(PaymentRequestsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly storeContextRunner: StoreContextRunner,
    private readonly s3: S3Service,
    private readonly paymentLinks: PaymentLinksService,
    private readonly response: ResponseService,
    // Lazy lookup of the cash-register gate (cash-registers must not be imported here: DI cycles).
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  /**
   * Opens a payment request inside the caller's transaction. The plain token
   * is returned once (to build the link); only its sha256 is stored.
   */
  async createInTx(tx: Tx, input: CreatePaymentRequestInput) {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const amount = new Prisma.Decimal(input.amount);
    if (!amount.gt(0)) {
      throw new VendixHttpException(
        ErrorCodes.PAYMENT_REQUEST_INVALID_STATE,
        'El monto a pagar debe ser mayor a cero.',
      );
    }
    const publicToken = randomBytes(32).toString('base64url');
    const request = await tx.payment_requests.create({
      data: {
        store_id,
        public_token_hash: hashPaymentRequestToken(publicToken),
        purpose: input.purpose,
        amount,
        currency: input.currency ?? 'COP',
        description: input.description,
        expires_at: input.expires_at ?? null,
        created_by_user_id: input.created_by_user_id ?? RequestContextService.getUserId() ?? null,
      },
    });
    return { request, publicToken };
  }

  /**
   * Issues a new public token for a still-pending request (only the hash is
   * stored, so the admin cannot read the old link back). The previous token
   * stops working. Refuses any other status.
   */
  async rotateTokenInTx(tx: Tx, id: number): Promise<{ publicToken: string }> {
    const publicToken = randomBytes(32).toString('base64url');
    const rotated = await tx.payment_requests.updateMany({
      where: { id, status: 'pending' },
      data: { public_token_hash: hashPaymentRequestToken(publicToken), updated_at: new Date() },
    });
    if (rotated.count !== 1) {
      throw new VendixHttpException(
        ErrorCodes.PAYMENT_REQUEST_INVALID_STATE,
        'Solo se puede generar un nuevo enlace mientras el pago está pendiente.',
      );
    }
    return { publicToken };
  }

  /**
   * Claims the request as paid inside the caller's transaction. Returns the
   * event to emit after commit (`emitPaid`), or `null` when it was not open
   * (already paid, cancelled, expired): the second caller is a no-op.
   */
  async markPaidInTx(
    tx: Tx,
    id: number,
    options: MarkPaidOptions,
  ): Promise<PaymentRequestPaidEvent | null> {
    const paid_at = new Date();
    const statuses: string[] = options.allow_late
      ? [...OPEN_STATUSES, 'expired']
      : [...OPEN_STATUSES];
    const claimed = await tx.payment_requests.updateMany({
      where: { id, status: { in: statuses as any } },
      data: {
        status: 'paid',
        paid_at,
        updated_at: paid_at,
        ...(options.confirmed_by_user_id
          ? { confirmed_by_user_id: options.confirmed_by_user_id, confirmed_at: paid_at }
          : {}),
      },
    });
    if (claimed.count !== 1) return null;
    const row = await tx.payment_requests.findFirst({
      where: { id },
      select: {
        id: true,
        store_id: true,
        purpose: true,
        amount: true,
        paid_at: true,
        payment_link_id: true,
        payment_link: { select: { transaction_id: true } },
      },
    });
    if (!row) return null;
    const online =
      (options.method === 'wompi' || options.method === 'addi') && row.payment_link_id != null;
    return {
      store_id: row.store_id,
      payment_request_id: row.id,
      purpose: row.purpose,
      amount: Number(row.amount),
      method: options.method,
      paid_at: row.paid_at ?? paid_at,
      ...(options.confirmed_by_user_id ? { confirmed_by_user_id: options.confirmed_by_user_id } : {}),
      ...(online
        ? { payment_link_id: row.payment_link_id, transaction_id: row.payment_link?.transaction_id ?? null }
        : {}),
    };
  }

  /** Emits `payment_request.paid`; call it after the transaction committed. */
  emitPaid(event: PaymentRequestPaidEvent): void {
    this.eventEmitter.emit('payment_request.paid', event);
  }

  /** `markPaidInTx` in its own transaction, emitting after it committed. */
  async markPaid(
    id: number,
    options: MarkPaidOptions,
    bankVerified = false,
  ): Promise<PaymentRequestPaidEvent | null> {
    const event = await this.prisma.$transaction((tx) =>
      this.markPaidInTx(tx, id, options),
    );
    if (event) this.emitPaid(bankVerified ? { ...event, bank_verified: true } : event);
    return event;
  }

  /** Wompi or Addi confirmed a payment link: settle the request it belongs to. */
  @OnEvent('payment_link.paid')
  async onPaymentLinkPaid(event: { payment_link_id: number; store_id: number }) {
    try {
      const own = await (this.prisma.withoutScope() as any).payment_requests.findFirst({
        where: { payment_link_id: event.payment_link_id },
        select: { id: true, store_id: true, payment_link: { select: { wompi_link_id: true } } },
      });
      if (!own) return await this.onReplacedLinkPaid(event);
      if (own.store_id !== event.store_id) return;
      await this.storeContextRunner.runInStoreContext(own.store_id, async () => {
        const paid = await this.markPaid(own.id, {
          method: gatewayOfLink(own.payment_link),
          allow_late: true,
        });
        if (!paid) {
          this.logger.warn(
            `Payment request ${own.id} was not open when link ${event.payment_link_id} was paid (repeated event or cancelled): nothing settled`,
          );
        }
      });
    } catch (err: unknown) {
      this.logger.error(
        `Payment request for link ${event.payment_link_id} failed: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * QUI-1406: Wompi's page of a request that went on with Addi, opened before
   * (`replaces_link_id`) or after it (`displaced_link_id`), stays open in Wompi. If it is
   * paid anyway it settles the request or, when that was already paid, the store is told
   * that the customer paid twice.
   */
  private async onReplacedLinkPaid(event: { payment_link_id: number; store_id: number }): Promise<void> {
    const db = this.prisma.withoutScope();
    const addi = await db.payment_links.findFirst({
      where: {
        store_id: event.store_id,
        wompi_link_id: { startsWith: ADDI_LINK_PREFIX },
        OR: [
          { wompi_response: { path: ['replaces_link_id'], equals: event.payment_link_id } },
          { wompi_response: { path: ['displaced_link_id'], equals: event.payment_link_id } },
        ],
      },
      orderBy: { id: 'desc' },
      select: { id: true, wompi_response: true },
    });
    // Links of other consumers (hotel deposits, bookings...) are not ours.
    if (!addi) return;
    const saved = addi.wompi_response as Prisma.JsonObject;
    const requestId = Number(saved.payment_request_id);
    const { count } = await db.payment_requests.updateMany({
      where: {
        id: requestId,
        store_id: event.store_id,
        status: { in: [...OPEN_STATUSES, 'expired'] },
        // Addi's approval may be saved and its request still about to be settled.
        OR: [{ payment_link_id: null }, { payment_link: { status: { not: 'paid' } } }],
      },
      data: { payment_link_id: event.payment_link_id, updated_at: new Date() },
    });
    if (count === 1) {
      await this.storeContextRunner.runInStoreContext(event.store_id, () =>
        this.markPaid(requestId, { method: 'wompi', allow_late: true }),
      );
      return;
    }
    // Wompi repeats its notices: the store is told once of each page.
    const told = Array.isArray(saved.second_payment_told) ? saved.second_payment_told : [];
    if (told.includes(event.payment_link_id)) return;
    const request = await db.payment_requests.findFirst({
      where: { id: requestId, store_id: event.store_id },
      select: { amount: true, description: true },
    });
    if (!request) return;
    await db.payment_links.updateMany({
      where: { id: addi.id },
      data: {
        wompi_response: { ...saved, second_payment_told: [...told, event.payment_link_id] },
        updated_at: new Date(),
      },
    });
    const notice: OnlineMoneyAttentionEvent = {
      store_id: event.store_id,
      title: 'Posible pago doble',
      body: `Wompi recibió un pago de «${request.description}», que ya se había pagado o cancelado. Revísalo en Wompi y devuelve lo que sobre.`,
      amount: Number(request.amount),
      reason: 'payment_request_paid_twice',
      payment_request_id: requestId,
    };
    this.eventEmitter.emit(ONLINE_MONEY_ATTENTION_EVENT, notice);
  }

  /**
   * Expires the pending requests past `expires_at` and returns their ids.
   * A request awaiting confirmation never expires (A9): the customer already
   * paid, the admin is reviewing the receipt.
   */
  async expireOverdue(now = new Date()): Promise<number[]> {
    const where = { status: 'pending' as const, expires_at: { lt: now } };
    const rows = await this.prisma.payment_requests.findMany({
      where,
      select: { id: true },
    });
    if (rows.length === 0) return [];
    await this.prisma.payment_requests.updateMany({
      where: { ...where, id: { in: rows.map((r) => r.id) } },
      data: { status: 'expired', updated_at: now },
    });
    return rows.map((r) => r.id);
  }

  // --- Admin API -----------------------------------------------------------

  async findAll(query: PaymentRequestQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.payment_requestsWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.purpose ? { purpose: query.purpose } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.payment_requests.findMany({
        where,
        orderBy: { created_at: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.payment_requests.count({ where }),
    ]);
    return this.response.success({
      data: rows.map((row) => this.toAdminView(row)),
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    });
  }

  async findOne(id: number) {
    const row = await this.requireRequest(id);
    const receipt_url = row.transfer_receipt_s3_key
      ? await this.signReceipt(row.transfer_receipt_s3_key)
      : null;
    const addi_late = await this.lateAddiPurchase(row);
    return this.response.success({ ...this.toAdminView(row), receipt_url, addi_late });
  }

  /** QUI-1406 — a purchase Addi approved when this request no longer needed it. */
  private async lateAddiPurchase(row: { id: number; store_id: number }) {
    const links = await this.prisma.withoutScope().payment_links.findMany({
      where: addiLateLinksOf(row.store_id, row.id),
      orderBy: { id: 'desc' },
      select: { amount_in_cents: true, wompi_response: true },
    });
    const all = links.flatMap(({ amount_in_cents, wompi_response }) => {
      const late = readAddiLateReturn(wompi_response);
      return late
        ? [{
            status: late.status,
            message: late.message,
            amount: Number(amount_in_cents) / 100,
            needs_answer: needsLateAnswer(late),
          }]
        : [];
    });
    return all.find(({ needs_answer }) => needs_answer) ?? all[0] ?? null;
  }

  /** Admin confirms the transfer receipt: the request is paid. */
  async confirm(id: number, opts: { bankVerified?: boolean } = {}) {
    const row = await this.requireRequest(id);
    if (row.status !== 'awaiting_confirmation') {
      throw new VendixHttpException(
        ErrorCodes.PAYMENT_REQUEST_INVALID_STATE,
        'Solo se puede confirmar una transferencia con comprobante en revisión.',
      );
    }
    // S14: confirming a transfer receipt is a cash-flow movement of the confirming staff member.
    const userId = RequestContextService.getUserId() ?? null;
    const sessions = this.moduleRef?.get(SessionsService, { strict: false });
    if (!sessions) throw new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001);
    await sessions.assertSessionForSales(userId ?? undefined);
    const event = await this.markPaid(id, {
      method: 'transfer',
      confirmed_by_user_id: userId,
    }, opts.bankVerified === true);
    if (!event) {
      throw new VendixHttpException(ErrorCodes.PAYMENT_REQUEST_INVALID_STATE);
    }
    const order = await this.rentalOrderOf(event.payment_request_id, event.purpose);
    return this.response.success({ ...event, ...order }, 'Transferencia confirmada');
  }

  /**
   * La orden que paga un «cobro para reservar». Su pago lo registra un listener
   * después de responder; si la reserva aún no tiene orden, se espera a que la
   * cree. Nunca lanza: la transferencia ya quedó confirmada.
   */
  private async rentalOrderOf(
    requestId: number,
    purpose: string,
  ): Promise<{ order_id?: number; await_payment?: boolean; invoice?: false }> {
    const bookingId = bookingIdFromRentalPurpose(purpose);
    if (bookingId == null) return {};
    try {
      const booking = await this.prisma.bookings.findFirst({
        where: { id: bookingId },
        select: { order_id: true, status: true },
      });
      // Sobre una reserva cancelada o sin asistencia no se registra el pago.
      if (!booking || booking.status === 'cancelled' || booking.status === 'no_show') return {};
      // Antes de la visita este cobro no factura: el ticket no espera la factura.
      const paid = {
        await_payment: true,
        ...(['pending', 'confirmed', 'arriving'].includes(booking.status) && { invoice: false as const }),
      };
      if (booking.order_id) return { order_id: booking.order_id, ...paid };
      for (let attempt = 0; attempt < RENTAL_ORDER_READS; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, RENTAL_ORDER_DELAY_MS));
        const payment = await this.prisma.payments.findFirst({
          where: { transaction_id: `SVC-RENTAL-PR-${requestId}` },
          select: { order_id: true },
        });
        if (payment) return { order_id: payment.order_id, ...paid };
      }
    } catch (error: unknown) {
      this.logger.warn(
        `No se pudo leer la orden del cobro ${requestId}: ${error instanceof Error ? error.message : error}`,
      );
    }
    return {};
  }

  /**
   * Admin rejects the receipt: back to pending so the customer can resend.
   * QUI-1063c (decision 7) — a hotel web hold rejected once its original
   * deadline has passed gets a short window to resend; one rejected in time
   * keeps its deadline (`lodgingResubmitDeadlineInTx`):
   * the request and the hold move together, in the claim's transaction, so
   * the expiry jobs never see the old deadline on a pending request.
   */
  async reject(id: number, reason: string) {
    const clean = (reason ?? '').trim();
    if (!clean) throw new VendixHttpException(ErrorCodes.PAYMENT_REQUEST_REJECT_REASON);
    const row = await this.requireRequest(id);
    if (row.status !== 'awaiting_confirmation') {
      throw new VendixHttpException(
        ErrorCodes.PAYMENT_REQUEST_INVALID_STATE,
        'Solo se puede rechazar un comprobante en revisión.',
      );
    }
    const now = new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      const deadline = await lodgingResubmitDeadlineInTx(tx, row, now);
      const claimed = await tx.payment_requests.updateMany({
        where: { id, status: 'awaiting_confirmation' },
        data: {
          status: 'pending',
          rejection_reason: clean,
          updated_at: now,
          ...(deadline ? { expires_at: deadline } : {}),
        },
      });
      if (claimed.count !== 1) return null;
      if (deadline) await extendLodgingHoldInTx(tx, row.store_id, row.purpose, deadline);
      return { expires_at: deadline ?? row.expires_at ?? null };
    });
    if (!result) {
      throw new VendixHttpException(ErrorCodes.PAYMENT_REQUEST_INVALID_STATE);
    }
    // QUI-1063c (P2-1) — its consumer tells the customer (a hotel guest gets
    // the reason, the deadline and the link). After commit; never undoes it.
    const rejected: PaymentRequestRejectedEvent = {
      store_id: row.store_id,
      payment_request_id: id,
      purpose: row.purpose,
      rejection_reason: clean,
      expires_at: result.expires_at,
    };
    this.eventEmitter.emit('payment_request.rejected', rejected);
    return this.response.success(
      { id, status: 'pending', expires_at: result.expires_at },
      'Comprobante rechazado',
    );
  }

  async cancel(id: number) {
    const row = await this.requireRequest(id);
    if (row.status === 'paid') {
      throw new VendixHttpException(ErrorCodes.PAYMENT_REQUEST_ALREADY_PAID);
    }
    if (row.status === 'cancelled') {
      return this.response.success({ id, status: 'cancelled' });
    }
    const claimed = await this.prisma.payment_requests.updateMany({
      where: { id, status: { in: ['pending', 'awaiting_confirmation', 'expired'] } },
      data: { status: 'cancelled', updated_at: new Date() },
    });
    if (claimed.count !== 1) {
      throw new VendixHttpException(ErrorCodes.PAYMENT_REQUEST_INVALID_STATE);
    }
    if (row.payment_link_id) {
      try {
        await this.paymentLinks.deactivate(row.payment_link_id);
      } catch (err: unknown) {
        this.logger.warn(
          `Payment link ${row.payment_link_id} not deactivated: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    // QUI-1063c (decision 10) — its consumer releases what it held now (a
    // hotel web hold frees its room), not when the old deadline passes.
    const cancelled: PaymentRequestCancelledEvent = {
      store_id: row.store_id,
      payment_request_id: id,
      purpose: row.purpose,
    };
    try {
      await this.eventEmitter.emitAsync('payment_request.cancelled', cancelled);
    } catch (err: unknown) {
      this.logger.error(
        `Releasing what payment request ${id} held failed: ${err instanceof Error ? err.message : err}`,
      );
    }
    return this.response.success({ id, status: 'cancelled' }, 'Solicitud de pago cancelada');
  }

  // --- helpers -------------------------------------------------------------

  private async requireRequest(id: number) {
    const row = await this.prisma.payment_requests.findFirst({ where: { id } });
    if (!row) throw new VendixHttpException(ErrorCodes.PAYMENT_REQUEST_NOT_FOUND);
    return row;
  }

  /** Never exposes the token hash or the raw S3 key. */
  private toAdminView(row: Record<string, any>) {
    const { public_token_hash: _hash, transfer_receipt_s3_key, ...rest } = row;
    return { ...rest, has_receipt: !!transfer_receipt_s3_key };
  }

  private async signReceipt(key: string): Promise<string | null> {
    try {
      return await this.s3.getPresignedUrl(key, 300);
    } catch {
      return null;
    }
  }
}
