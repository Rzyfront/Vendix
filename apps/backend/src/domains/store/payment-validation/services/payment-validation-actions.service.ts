import { Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AuditService } from '../../../../common/audit/audit.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  isManualConfirmationPending,
  OrderFlowService,
} from '../../orders/order-flow/order-flow.service';
import { getUnpaidBalanceForFinish } from '../../orders/order-flow/order-action-policy.util';
import { isCouponExhausted, isPendingDigitalCharge, isPendingOnDelivery } from '../../orders/shared/pending-charge-block.util';
import { COMPLETED_REFUNDS_NET_SELECT } from '../../orders/shared/refund-cancelled-lines.util';
import {
  assertWithinCreditBalance,
  withCreditReceivable,
} from '../../payments/utils/order-balance-sync.util';
import { ORDER_PAYMENTS_CHANGED_EVENT } from '../../orders/services/order-sse.service';
import { PaymentRequestsService } from '../../payment-requests/payment-requests.service';
import { PAYMENT_CONFIRMED_EVENT, type PaymentConfirmedEvent } from '../contracts/payment-events.contract';
import { emitCollectedChanged } from './collected-changed.util';
import {
  NoticeCandidate,
  parseValidatableRef,
  PaymentSourceType,
} from '../payment-validation.types';
import {
  isPendingByRecord,
  LoadedPayment,
  PaymentMatchingService,
} from './payment-matching.service';
import { scoreCandidate } from './payment-scoring';
import { lockVerification } from './verification-lock.util';
import { storeScopedTx } from '../auto/store-scoped-tx';
import { BlockedAttemptRecorder } from '../blocked/blocked-attempt.recorder';
import type { ChargeTicketRef, PaymentCheckChannel } from '../contracts/payment-check.contract';
import { OrderAutoFinishService } from '../auto-finish/order-auto-finish.service';

export interface ValidatePaymentInput {
  notice_id?: number;
  /** Aviso no confiable o leído con dudas, verificado en el banco. */
  acknowledge_untrusted?: boolean;
  /** Aviso fuera de la ventana o a una cuenta no configurada, verificado en el banco. */
  acknowledge_warnings?: boolean;
  /** QUI-1462: consulta desde la que se aplica. Solo para el registro de intentos frenados. */
  check?: { channel: PaymentCheckChannel; check_id: number; receipt_sha256: string | null };
  /** Se aplicó sin pantalla (WhatsApp): el ticket lo saca el equipo que cobró la transferencia. */
  unattended?: boolean;
}

const REASON_MIN = 3;
const REASON_MAX = 500;
/** Reserva huérfana (el confirmador falló y no se pudo releer el pago). */
export const CLAIM_STALE_MS = 10 * 60_000;
const REREAD_ATTEMPTS = 3;
/** Errores del confirmador ANTES de su commit: otro actor llegó primero. */
const LOST_RACE_CODES = new Set(['PAYVAL_PAYMENT_NOT_PENDING', 'PAYMENT_REQUEST_INVALID_STATE']);

interface LockedNotice {
  id: number;
  status: string;
  parse_status: string;
  amount: unknown;
  occurred_at: Date | null;
  payer_name: string | null;
  reference: string | null;
  destination_account_last4: string | null;
  status_reason: string | null;
  bank?: string | null;
  source_id?: number | null;
}

interface NoticeUse {
  id: number;
  notice_id: number;
  source_type: string;
  source_id: number;
  used_at: Date;
}

interface NoticeClaim {
  use_id: number;
  previous_status: string;
  notice: LockedNotice;
  /** Advertencias del enlace que la persona confirmó (ventana, cuenta). */
  warnings: string[];
}

interface ClaimArgs {
  ctx: { storeId: number; userId?: number };
  noticeId: number;
  parsed: { source_type: PaymentSourceType; source_id: number };
  payment: LoadedPayment;
  acknowledgeUntrusted: boolean;
  acknowledgeWarnings: boolean;
}

/** Estado de un aviso reservado al liberarlo: su confianza original. */
function unclaimedStatus(notice: Pick<LockedNotice, 'status_reason'>): string {
  return notice.status_reason ? 'untrusted' : 'unassigned';
}

function isLostRace(error: unknown): boolean {
  return error instanceof VendixHttpException && LOST_RACE_CODES.has(error.errorCode);
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === 'P2002';
}

function cleanReason(reason: unknown): string {
  const clean = String(reason ?? '').trim();
  if (clean.length < REASON_MIN || clean.length > REASON_MAX) {
    throw new VendixHttpException(ErrorCodes.PAYVAL_REJECT_REASON_REQUIRED);
  }
  return clean;
}

/**
 * QUI-1197 — validar / rechazar pagos y enlazar / descartar avisos del banco.
 *
 * Nunca escribe el estado del pago: confirma con el confirmador existente
 * (`OrderFlowService.confirmPayment` o `PaymentRequestsService.confirm`) para
 * que los efectos sean idénticos a confirmar desde la orden (S8). Un aviso se
 * reserva ANTES de confirmar (fila bloqueada + uso único) y la reserva se
 * deshace si el confirmador falla (D5, S4).
 */
type ActionContext = { storeId: number; organizationId: number | undefined; userId: number | undefined };

@Injectable()
export class PaymentValidationActionsService {
  private readonly logger = new Logger(PaymentValidationActionsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly orderFlowService: OrderFlowService,
    private readonly paymentRequestsService: PaymentRequestsService,
    private readonly matching: PaymentMatchingService,
    private readonly audit: AuditService,
    @Optional() private readonly blocked?: BlockedAttemptRecorder,
    @Optional() private readonly events?: EventEmitter2,
    @Optional() private readonly autoFinish?: OrderAutoFinishService,
  ) {}

  async validate(ref: string, input: ValidatePaymentInput = {}) {
    const parsed = parseValidatableRef(ref);
    // Una persona puede verificar también lo que antes marcó «No llegó».
    const payment = await this.assertPendingValidation(parsed.source_type, parsed.source_id, ref, true);
    if (payment.collected) return this.verifyCollected(ref, parsed, payment, input);
    await this.assertCoversOrder(payment);
    const ctx = this.context();

    let suggested: NoticeCandidate | null = null;
    if (input.notice_id) suggested = await this.suggestedCandidate(ref, input.notice_id);

    let claim: NoticeClaim | null = null;
    if (input.notice_id) {
      claim = await this.claimNotice({
        ctx,
        noticeId: input.notice_id,
        parsed,
        payment,
        acknowledgeUntrusted: input.acknowledge_untrusted === true,
        acknowledgeWarnings: input.acknowledge_warnings === true,
      }).catch(async (error: unknown) => {
        await this.recordAlreadyUsed(error, ref, payment, input);
        throw error;
      });
    }
    if (!input.notice_id) await this.releaseOrphanUseOfPayment(ctx.storeId, parsed);

    const noteOrder = await this.orderNoter(ctx, parsed, 'manual', input.check?.channel);
    let postCommitWarning: string | null = null;
    // La orden que este cobro dejó pagada, para que el panel saque su ticket.
    let charged: Partial<ChargeTicketRef> = {};
    try {
      charged = await this.confirm(payment, undefined, noteOrder);
    } catch (error) {
      // Carrera perdida: el confirmador rechazó ANTES de su commit porque otro
      // actor ya cobró, validó o canceló. Esta llamada no confirmó nada: se
      // libera el aviso y NO se registra como validación propia.
      if (isLostRace(error)) {
        if (claim) await this.releaseClaim(ctx.storeId, input.notice_id as number, claim);
        throw error;
      }
      // `confirmPayment` puede fallar DESPUÉS de su commit (proyección a mesa,
      // efectos post-commit). Se relee el pago: solo si sigue pendiente se
      // libera el aviso; si ya quedó confirmado, la reserva se conserva y se
      // registra la validación, para que el aviso no pueda validar otro pago.
      const confirmed = await this.wasConfirmed(payment);
      if (confirmed === true) {
        // El cobro quedó hecho: la validación es un éxito y se responde así,
        // con la advertencia del efecto secundario que falló (un reintento
        // solo vería «ya no está pendiente»).
        this.logger.warn(`[validate] ${ref} cobrado; efecto posterior falló: ${(error as Error).message}`);
        postCommitWarning = (error as { errorCode?: string }).errorCode ?? 'POST_COMMIT_EFFECT_FAILED';
        if (payment.source_type === 'order_payment') {
          charged = {
            order_id: payment.order_id as number,
            payment_id: payment.source_id,
            // La cuenta de la mesa sigue abierta: este pago no factura.
            ...(payment.at_table && { invoice: false as const }),
          };
        }
      } else if (confirmed === false) {
        if (claim) await this.releaseClaim(ctx.storeId, input.notice_id as number, claim);
        throw error;
      } else {
        // Sin poder releer: el aviso queda retenido (nunca reutilizable) y el
        // pago no se marca validado; el error se propaga. Si el pago sigue
        // pendiente, la próxima validación libera la reserva huérfana
        // (CLAIM_STALE_MS, ver `claimNotice`).
        this.logger.error(`[validate] ${ref}: no se pudo releer el pago tras un error; aviso retenido.`);
        throw error;
      }
    }

    const scored = await this.finishValidated(ctx, ref, parsed, payment, input, claim, suggested);
    if (claim) await this.blocked?.resolveMissingNotice({ payment_ref: ref });
    await this.emitConfirmed(
      ctx.storeId,
      payment,
      claim ? (input.notice_id as number) : null,
      'manual',
      input.unattended ? charged : undefined,
    );

    return {
      payment_ref: ref,
      status: 'validated' as const,
      validation_source: 'manual' as const,
      notice_id: claim ? (input.notice_id as number) : null,
      score: scored?.score ?? null,
      explanation: scored?.explanation ?? null,
      warning: postCommitWarning,
      ...charged,
    };
  }

  /**
   * QUI-1488 — verifica una transferencia que ya se cobró. Solo guarda la
   * verificación y usa el aviso, en una transacción: el dinero, la caja, los
   * asientos, la factura y las existencias quedan como estaban.
   */
  private async verifyCollected(
    ref: string,
    parsed: { source_type: PaymentSourceType; source_id: number },
    payment: LoadedPayment,
    input: ValidatePaymentInput,
  ) {
    const ctx = this.context();
    const noticeId = input.notice_id ?? null;
    let scored = noticeId ? await this.suggestedCandidate(ref, noticeId) : null;
    const noteOrder = await this.orderNoter(ctx, parsed, 'manual', input.check?.channel);
    try {
      await this.prisma.$transaction(async (tx: any) => {
        await this.lockCollected(tx, ctx.storeId, ref, true);
        let linked: Record<string, unknown> | undefined;
        if (noticeId) {
          const claim = await this.claimNoticeIn(tx, {
            ctx,
            noticeId,
            parsed,
            payment,
            acknowledgeUntrusted: input.acknowledge_untrusted === true,
            acknowledgeWarnings: input.acknowledge_warnings === true,
          });
          scored ??= await this.scoreClaimed(payment, claim.notice);
          linked = {
            acknowledged_untrusted: input.acknowledge_untrusted === true,
            acknowledged_warnings: claim.warnings,
          };
        }
        await this.recordValidated(tx, ctx, ref, parsed, noticeId, scored, { source: 'manual', linked, collected: true });
        await noteOrder?.(tx);
      });
    } catch (error) {
      const failure = isUniqueViolation(error) && noticeId ? await this.lostNotice(noticeId) : error;
      await this.recordAlreadyUsed(failure, ref, payment, input);
      throw failure;
    }
    await this.auditValidated(ctx, ref, parsed, noticeId, scored, 'manual');
    if (noticeId) await this.blocked?.resolveMissingNotice({ payment_ref: ref });
    await this.emitConfirmed(ctx.storeId, payment, noticeId, 'manual');
    return {
      payment_ref: ref,
      status: 'validated' as const,
      validation_source: 'manual' as const,
      notice_id: noticeId,
      score: scored?.score ?? null,
      explanation: scored?.explanation ?? null,
      warning: null as string | null,
    };
  }

  /**
   * Serializa verificar, marcar «No llegó», revertir y avisar sobre el mismo pago,
   * y comprueba con el candado puesto que siga cobrado y por verificar.
   */
  private async lockCollected(tx: any, storeId: number, ref: string, allowRejected: boolean): Promise<void> {
    await lockVerification(tx, storeId, ref);
    const current = await new PaymentMatchingService(storeScopedTx(tx, storeId)).loadMatchablePayment(ref);
    const open = allowRejected ? ['pending', 'rejected'] : ['pending'];
    if (!current.collected || !open.includes(String(current.collected_state))) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_PENDING);
    }
  }

  /**
   * QUI-1449 — validación hecha por el asistente. Mismo confirmador y mismos
   * efectos que `validate`, pero la reserva del aviso, el registro y el
   * historial van en la MISMA transacción del cobro: o queda todo, o nada.
   * `accept` vuelve a comprobar las condiciones con la orden, sus pagos y el
   * aviso bloqueados, y devuelve el puntaje aceptado; si lanza, nada cambia.
   * Devuelve ese mismo puntaje, el que quedó en el historial.
   */
  async validateAutomatically(
    ref: string,
    noticeId: number,
    accept: (tx: any) => Promise<NoticeCandidate>,
  ): Promise<NoticeCandidate> {
    const parsed = parseValidatableRef(ref);
    const payment = await this.assertPendingValidation(parsed.source_type, parsed.source_id, ref);
    if (payment.source_type !== 'order_payment' && !payment.collected) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_PENDING);
    }
    if (!payment.collected) await this.assertCoversOrder(payment);
    const ctx: ActionContext = { ...this.context(), userId: undefined };

    const noteOrder = await this.orderNoter(ctx, parsed, 'assistant');
    let scored: NoticeCandidate | null = null;
    let charged: Partial<ChargeTicketRef> = {};
    try {
      const apply = async (tx: any) => {
        await this.lockNotice(tx, ctx.storeId, noticeId);
        const accepted = await accept(tx);
        // Los índices únicos (aviso y pago) son la última barrera entre servidores.
        await tx.bank_payment_notice_uses.create({
          data: {
            store_id: ctx.storeId,
            notice_id: noticeId,
            source_type: parsed.source_type,
            source_id: parsed.source_id,
            used_by_user_id: null,
            method: 'auto',
          },
        });
        await tx.bank_payment_notices.update({ where: { id: noticeId }, data: { status: 'assigned' } });
        await this.recordValidated(tx, ctx, ref, parsed, noticeId, accepted, {
          source: 'assistant',
          collected: payment.collected === true,
        });
        await noteOrder?.(tx);
        scored = accepted;
      };
      if (payment.collected) {
        // Ya cobrada: no hay nada que confirmar, solo se guarda la verificación.
        await this.prisma.$transaction(async (tx: any) => {
          await this.lockCollected(tx, ctx.storeId, ref, false);
          await apply(tx);
        });
      } else {
        charged = await this.confirm(payment, apply);
      }
    } catch (error) {
      // Tras el commit puede fallar un efecto secundario (proyección a mesa). El
      // registro propio, escrito en esa transacción, dice si el cobro quedó hecho.
      if (!scored || !(await this.wasValidatedByAssistant(ctx.storeId, parsed, noticeId))) throw error;
      this.logger.warn(`[auto] ${ref} cobrado; efecto posterior falló: ${(error as Error).message}`);
      if (!payment.collected) {
        charged = {
          order_id: payment.order_id ?? undefined,
          payment_id: payment.source_id,
          // La cuenta de la mesa sigue abierta: este pago no factura.
          ...(payment.at_table && { invoice: false as const }),
        };
      }
    }
    await this.auditValidated(ctx, ref, parsed, noticeId, scored, 'assistant');
    await this.emitConfirmed(ctx.storeId, payment, noticeId, 'assistant', charged);
    return scored as unknown as NoticeCandidate;
  }

  /**
   * ¿La transferencia salda la orden (`covers`)? ¿Supera lo que se debe hoy (`exceeds`),
   * p. ej. porque se canceló un producto después de pedirla? Con lo segundo se puede
   * validar a mano, pero no sola.
   */
  async orderBalance(
    payment: LoadedPayment,
    db: StorePrismaService = this.prisma,
  ): Promise<{ covers: boolean; exceeds: boolean }> {
    // Lo ya cobrado no se confirma contra el saldo de la orden (QUI-1488).
    if (payment.collected) return { covers: true, exceeds: false };
    try {
      const unpaid = await this.assertCoversOrder(payment, db);
      return { covers: true, exceeds: unpaid !== null && payment.amount > unpaid + 0.01 };
    } catch (error) {
      if (error instanceof VendixHttpException) return { covers: false, exceeds: false };
      throw error;
    }
  }

  /**
   * Lo que el confirmador rechazaría aunque la transferencia salde la orden:
   * cuenta dividida, contra entrega sin recibir, cobro digital sin confirmar o
   * cupón sin usos disponibles.
   */
  async orderBlock(
    payment: LoadedPayment,
    db: StorePrismaService = this.prisma,
  ): Promise<'split' | 'on_delivery' | 'digital' | 'coupon' | null> {
    if (payment.collected || payment.source_type !== 'order_payment' || payment.order_id == null) return null;
    const order = await db.orders.findFirst({
      where: { id: payment.order_id, store_id: RequestContextService.getStoreId() },
      select: {
        active_financial_split_id: true,
        coupon_id: true,
        payments: {
          select: {
            state: true,
            gateway_response: true,
            store_payment_method: {
              select: { system_payment_method: { select: { type: true, processing_mode: true } } },
            },
          },
        },
      },
    });
    if (order?.active_financial_split_id) return 'split';
    if (order?.payments?.some(isPendingOnDelivery)) return 'on_delivery';
    if (order?.payments?.some(isPendingDigitalCharge)) return 'digital';
    if (order?.coupon_id) {
      const counted = await db.coupon_uses.findFirst({
        where: { order_id: payment.order_id, coupon_id: order.coupon_id },
        select: { id: true },
      });
      const coupon = counted
        ? null
        : await db.coupons.findFirst({
            where: { id: order.coupon_id, store_id: RequestContextService.getStoreId() },
            select: { current_uses: true, max_uses: true },
          });
      if (!counted && (!coupon || isCouponExhausted(coupon))) return 'coupon';
    }
    return null;
  }

  async reject(ref: string, input: { reason: string }) {
    const reason = cleanReason(input?.reason);
    const parsed = parseValidatableRef(ref);
    const payment = await this.assertPendingValidation(parsed.source_type, parsed.source_id, ref);
    const ctx = this.context();
    if (payment.collected) return this.markNotArrived(ctx, payment, parsed, reason);

    if (payment.source_type === 'order_payment') {
      await this.orderFlowService.rejectManualPayment(
        payment.order_id as number,
        payment.source_id,
        reason,
      );
    } else {
      await this.paymentRequestsService.reject(payment.source_id, reason);
    }

    try {
      const record = await this.saveRecord(
        ctx.storeId,
        parsed,
        {
          status: 'rejected',
          rejected_by_user_id: ctx.userId,
          rejected_at: new Date(),
          rejection_reason: reason,
        },
        { keepValidated: true },
      );
      if (record) await this.addEvent(ctx, record.id, 'rejected', reason, { payment_ref: ref });
    } catch (error) {
      this.logger.error(
        `[reject] ${ref} rechazado pero sin registro de validación: ${(error as Error).message}`,
      );
    }

    await this.audit.log({
      userId: ctx.userId,
      storeId: ctx.storeId,
      organizationId: ctx.organizationId,
      action: 'payment.rejected',
      resource: 'payments',
      resourceId: parsed.source_id,
      newValues: { status: 'rejected', reason },
      metadata: { payment_ref: ref, source_type: parsed.source_type },
    });

    return { payment_ref: ref, status: 'rejected' as const, reason };
  }

  /**
   * QUI-1488 — «No llegó»: la transferencia ya cobrada no apareció en el banco. Solo
   * queda anotado; anular o devolver el cobro lo decide una persona en la orden.
   */
  private async markNotArrived(
    ctx: ActionContext,
    payment: LoadedPayment,
    parsed: { source_type: PaymentSourceType; source_id: number },
    reason: string,
  ) {
    const ref = payment.ref;
    await this.prisma.$transaction(async (tx: any) => {
      await this.lockCollected(tx, ctx.storeId, ref, false);
      const record = await this.saveRecord(
        ctx.storeId,
        parsed,
        {
          status: 'rejected',
          collected: true,
          rejected_by_user_id: ctx.userId ?? null,
          rejected_at: new Date(),
          rejection_reason: reason,
        },
        {},
        tx,
      );
      if (record) await this.addEvent(ctx, record.id, 'not_arrived', reason, { payment_ref: ref }, tx);
    });
    emitCollectedChanged(this.events, this.logger, { store_id: ctx.storeId, payment_ref: ref, status: 'not_arrived' });
    await this.audit.log({
      userId: ctx.userId,
      storeId: ctx.storeId,
      organizationId: ctx.organizationId,
      action: 'payment.not_arrived',
      resource: 'payments',
      resourceId: parsed.source_id,
      newValues: { status: 'rejected', reason },
      metadata: { payment_ref: ref, source_type: parsed.source_type, money_unchanged: true },
    });
    this.refreshOrder(ctx.storeId, payment);
    return { payment_ref: ref, status: 'rejected' as const, reason };
  }

  /** Ticket 13: enlazar a mano un aviso sin asignar valida ese pago pendiente. */
  async linkNotice(
    noticeId: number,
    input: { payment_ref: string; acknowledge_untrusted?: boolean; acknowledge_warnings?: boolean },
  ) {
    return this.validate(input.payment_ref, {
      notice_id: noticeId,
      acknowledge_untrusted: input.acknowledge_untrusted,
      acknowledge_warnings: input.acknowledge_warnings,
    });
  }

  async discardNotice(noticeId: number, input: { reason: string }) {
    const reason = cleanReason(input?.reason);
    const ctx = this.context();
    await this.prisma.$transaction(async (tx: any) => {
      const notice = await this.lockNotice(tx, ctx.storeId, noticeId);
      const use = await tx.bank_payment_notice_uses.findFirst({
        where: { store_id: ctx.storeId, notice_id: noticeId },
      });
      if (use) throw this.alreadyUsed(use);
      if (!['unassigned', 'untrusted'].includes(notice.status)) {
        throw new VendixHttpException(ErrorCodes.PAYVAL_NOTICE_NOT_USABLE);
      }
      await tx.bank_payment_notices.update({
        where: { id: noticeId },
        data: {
          status: 'discarded',
          status_reason: 'manual',
          discarded_by_user_id: ctx.userId,
          discarded_at: new Date(),
        },
      });
    });
    await this.audit.log({
      userId: ctx.userId,
      storeId: ctx.storeId,
      organizationId: ctx.organizationId,
      action: 'payment_notice.discarded',
      resource: 'bank_payment_notices',
      resourceId: noticeId,
      newValues: { status: 'discarded', status_reason: 'manual' },
      metadata: { notice_id: noticeId, reason },
    });
    return { notice_id: noticeId, status: 'discarded' as const };
  }

  // ---------------------------------------------------------------- helpers

  /**
   * QUI-1489 — con la opción encendida, lo que anota la orden en la misma transacción
   * que valida el pago. `undefined` = apagada: validar queda igual que siempre.
   */
  private async orderNoter(
    ctx: ActionContext,
    parsed: { source_type: PaymentSourceType; source_id: number },
    source: 'manual' | 'assistant',
    channel?: PaymentCheckChannel,
  ): Promise<((tx: any) => Promise<void>) | undefined> {
    const { autoFinish } = this;
    if (!autoFinish || !(await autoFinish.isOn(ctx.storeId))) return undefined;
    return (tx) => autoFinish.remember(tx, { store_id: ctx.storeId, ...parsed, source, channel, user_id: ctx.userId });
  }

  /** QUI-1462: el aviso ya validó OTRA venta. Se anota aquí, fuera de la transacción que falló. */
  private async recordAlreadyUsed(error: unknown, ref: string, payment: LoadedPayment, input: ValidatePaymentInput): Promise<void> {
    if (!(error instanceof VendixHttpException) || error.errorCode !== ErrorCodes.PAYVAL_NOTICE_ALREADY_USED.code) return;
    const { details } = error.getResponse() as { details?: { payment_ref?: string } };
    if (!details?.payment_ref || details.payment_ref === ref) return;
    await this.blocked?.record({
      reason: 'already_used',
      channel: input.check?.channel ?? 'screen',
      amount: payment.amount,
      payment_ref: ref,
      conflicting_payment_ref: details.payment_ref,
      notice_id: input.notice_id ?? null,
      check_id: input.check?.check_id ?? null,
      receipt_sha256: input.check?.receipt_sha256 ?? null,
    });
  }

  private context() {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_FOUND);
    return {
      storeId,
      organizationId: RequestContextService.getOrganizationId(),
      userId: RequestContextService.getUserId(),
    };
  }

  /** Registro, historial y auditoría de una validación ya confirmada. */
  private async finishValidated(
    ctx: ActionContext,
    ref: string,
    parsed: { source_type: PaymentSourceType; source_id: number },
    payment: LoadedPayment,
    input: ValidatePaymentInput,
    claim: NoticeClaim | null,
    suggested: NoticeCandidate | null,
  ): Promise<NoticeCandidate | null> {
    let scored: NoticeCandidate | null = suggested;
    if (claim && !scored) scored = await this.scoreClaimed(payment, claim.notice);

    try {
      await this.recordValidated(this.prisma, ctx, ref, parsed, claim ? (input.notice_id as number) : null, scored, {
        source: 'manual',
        linked: claim
          ? { acknowledged_untrusted: input.acknowledge_untrusted === true, acknowledged_warnings: claim.warnings }
          : undefined,
      });
    } catch (error) {
      // El pago ya quedó confirmado y el aviso reservado: no se deshace nada.
      this.logger.error(
        `[validate] ${ref} confirmado pero sin registro de validación: ${(error as Error).message}`,
      );
    }

    await this.auditValidated(ctx, ref, parsed, claim ? (input.notice_id as number) : null, scored, 'manual');
    return scored;
  }

  /** Registro e historial de una validación, a mano o del asistente. */
  private async recordValidated(
    db: StorePrismaService,
    ctx: ActionContext,
    ref: string,
    parsed: { source_type: PaymentSourceType; source_id: number },
    noticeId: number | null,
    scored: NoticeCandidate | null,
    opts: { source: 'manual' | 'assistant'; linked?: Record<string, unknown>; collected?: boolean },
  ): Promise<void> {
    const automatic = opts.source === 'assistant';
    const record = await this.saveRecord(
      ctx.storeId,
      parsed,
      {
        status: 'validated',
        validation_source: opts.source,
        collected: opts.collected === true,
        notice_id: noticeId,
        score: scored?.score ?? null,
        explanation: scored?.explanation ?? null,
        validated_by_user_id: automatic ? null : ctx.userId,
        validated_at: new Date(),
      },
      {},
      db,
    );
    if (!record) return;
    const reason = automatic ? `Puntaje ${scored?.score}. ${scored?.explanation}`.slice(0, REASON_MAX) : null;
    await this.addEvent(
      ctx,
      record.id,
      automatic ? 'auto_validated' : 'validated',
      reason,
      { payment_ref: ref, notice_id: noticeId, ...(automatic ? { score: scored?.score ?? null } : {}) },
      db,
    );
    if (noticeId != null) {
      await this.addEvent(
        ctx,
        record.id,
        'notice_linked',
        null,
        { notice_id: noticeId, score: scored?.score ?? null, ...(opts.linked ?? {}) },
        db,
      );
    }
  }

  private async auditValidated(
    ctx: ActionContext,
    ref: string,
    parsed: { source_type: PaymentSourceType; source_id: number },
    noticeId: number | null,
    scored: NoticeCandidate | null,
    source: 'manual' | 'assistant',
  ): Promise<void> {
    await this.audit.log({
      userId: ctx.userId,
      storeId: ctx.storeId,
      organizationId: ctx.organizationId,
      action: 'payment.validated',
      resource: 'payments',
      resourceId: parsed.source_id,
      newValues: { status: 'validated', validation_source: source },
      metadata: {
        payment_ref: ref,
        source_type: parsed.source_type,
        notice_id: noticeId,
        score: scored?.score ?? null,
      },
    });
  }

  /**
   * QUI-1465 — avisa que el pago quedó confirmado. Va después de guardar y nunca
   * afecta el cobro: un fallo aquí, o de quien escucha, solo queda en el registro.
   */
  private async emitConfirmed(
    storeId: number,
    payment: LoadedPayment,
    noticeId: number | null,
    source: PaymentConfirmedEvent['source'],
    { order_id, ...charged }: Partial<ChargeTicketRef> = {},
  ): Promise<void> {
    if (!this.events) return;
    try {
      const where = { id: payment.source_id };
      const row = payment.collected
        ? { currency: payment.currency ?? null }
        : payment.source_type === 'order_payment'
          ? await this.prisma.payments.findFirst({
              where: { ...where, orders: { store_id: storeId } },
              select: { currency: true },
            })
          : await this.prisma.payment_requests.findFirst({ where, select: { currency: true } });
      const event: PaymentConfirmedEvent = {
        event_id: `confirmed:${payment.ref}:${noticeId ?? 'manual'}`,
        store_id: storeId,
        payment_ref: payment.ref,
        amount: payment.amount,
        currency: row?.currency ?? 'COP',
        source,
        notice_id: noticeId,
        occurred_at: new Date().toISOString(),
        ...(order_id ? { ticket: { order_id, ...charged } } : {}),
      };
      this.events.emit(PAYMENT_CONFIRMED_EVENT, event);
    } catch (error) {
      this.logger.warn(`[confirmed] ${payment.ref} sin anunciar: ${(error as Error)?.message}`);
    }
    this.refreshOrder(storeId, payment);
  }

  /**
   * QUI-1520: lo que se cobra ahora ya avisa por su cobro. Verificar lo ya cobrado, o
   * marcarlo «No llegó», no mueve dinero ni estado: sin esto, la orden abierta y Ventas
   * no se enteran.
   */
  private refreshOrder(storeId: number, payment: LoadedPayment): void {
    if (!payment.collected || payment.order_id == null) return;
    try {
      this.events?.emit(ORDER_PAYMENTS_CHANGED_EVENT, { store_id: storeId, order_id: payment.order_id });
    } catch (error) {
      this.logger.warn(`[refresh] ${payment.ref} sin refrescar la orden: ${(error as Error)?.message}`);
    }
  }

  private async wasValidatedByAssistant(
    storeId: number,
    parsed: { source_type: PaymentSourceType; source_id: number },
    noticeId: number,
  ): Promise<boolean> {
    const record = await this.prisma.payment_validation_records.findFirst({
      where: { store_id: storeId, source_type: parsed.source_type, source_id: parsed.source_id },
      select: { status: true, validation_source: true, notice_id: true },
    });
    return record?.status === 'validated' && record.validation_source === 'assistant' && record.notice_id === noticeId;
  }

  /**
   * ¿El confirmador alcanzó a cobrar el pago? Se mira el estado REAL del
   * pago (no la regla derivada de «pendiente», que también deja de cumplirse
   * si la orden se canceló o el anticipo se rechazó en paralelo). `null` si
   * no se pudo releer: el aviso queda retenido (mejor retenido que
   * reutilizable) y el pago no se marca validado.
   */
  private async wasConfirmed(payment: LoadedPayment): Promise<boolean | null> {
    for (let attempt = 0; attempt < REREAD_ATTEMPTS; attempt += 1) {
      const confirmed = await this.readConfirmed(payment);
      if (confirmed !== null) return confirmed;
    }
    return null;
  }

  private async readConfirmed(payment: LoadedPayment): Promise<boolean | null> {
    try {
      if (payment.source_type === 'order_payment') {
        // `payments` no tiene store_id propio: el alcance va por la orden.
        const row = await this.prisma.payments.findFirst({
          where: { id: payment.source_id, orders: { store_id: RequestContextService.getStoreId() } },
          select: { state: true },
        });
        return row ? ['succeeded', 'captured'].includes(String(row.state)) : false;
      }
      const row = await this.prisma.payment_requests.findFirst({
        where: { id: payment.source_id },
        select: { status: true },
      });
      return row ? String(row.status) === 'paid' : false;
    } catch {
      return null;
    }
  }

  /** Regla D3: pendiente de validación o 409; inexistente 404 (lo lanza el cargador). */
  private async assertPendingValidation(
    sourceType: PaymentSourceType,
    sourceId: number,
    ref: string,
    allowNotArrived = false,
  ): Promise<LoadedPayment> {
    const payment = await this.matching.loadMatchablePayment(ref);
    if (payment.collected) {
      if (payment.collected_state === 'pending' || (allowNotArrived && payment.collected_state === 'rejected')) return payment;
      throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_PENDING);
    }
    const record = await this.prisma.payment_validation_records.findFirst({
      where: { source_type: sourceType, source_id: sourceId },
      select: { status: true, rejected_at: true },
    });
    if (!payment.pending_basis || !isPendingByRecord(record, payment.resubmitted_at)) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_PENDING);
    }
    return payment;
  }

  /**
   * Validar confirma UN pago y lleva la orden a `processing`; eso solo
   * equivale a «Registrar pago» si esa transferencia salda la orden. Con saldo
   * restante o con otro pago manual por confirmar (pagos mixtos), se usa
   * «Registrar pago» en la orden. Devuelve lo que se debe; `null` si no es de una
   * orden o si es a crédito, que ya limita el valor a su cartera.
   *
   * El pago por QR de un comensal (QUI-1488) puede cubrir solo su parte: la mesa
   * sigue abierta por el resto, igual que cuando lo confirma el mesero.
   */
  private async assertCoversOrder(payment: LoadedPayment, db: StorePrismaService = this.prisma): Promise<number | null> {
    if (payment.source_type !== 'order_payment' || payment.order_id == null) return null;
    const order = await db.orders.findFirst({
      where: { id: payment.order_id, store_id: RequestContextService.getStoreId() },
      select: {
        id: true,
        store_id: true,
        grand_total: true,
        tip_amount: true,
        total_paid: true,
        remaining_balance: true,
        payment_form: true,
        refunds: COMPLETED_REFUNDS_NET_SELECT,
        payments: {
          select: {
            id: true,
            state: true,
            amount: true,
            withheld_amount: true,
            paid_at: true,
            gateway_response: true,
            store_payment_method: {
              select: { system_payment_method: { select: { type: true, processing_mode: true } } },
            },
          },
        },
      },
    });
    if (!order) throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_FOUND);
    const otherManualPending = (order.payments ?? []).some(
      (other: any) => other.id !== payment.source_id && isManualConfirmationPending(other),
    );
    const unpaid = getUnpaidBalanceForFinish(order);
    if (!payment.at_table && (otherManualPending || payment.amount < unpaid - 0.01)) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_PARTIAL_PAYMENT, undefined, {
        remaining_balance: Math.round(unpaid * 100) / 100,
        payment_amount: payment.amount,
      });
    }
    assertWithinCreditBalance(
      await withCreditReceivable(db, order),
      order.payments ?? [],
      payment.amount,
    );
    return order.payment_form === '2' ? null : unpaid;
  }

  private async confirm(
    payment: LoadedPayment,
    guard?: (tx: any) => Promise<void>,
    onConfirmed?: (tx: any) => Promise<void>,
  ): Promise<Partial<ChargeTicketRef>> {
    if (payment.source_type === 'order_payment') {
      const result: any = await this.orderFlowService.confirmPayment(payment.order_id as number, {
        source: guard ? 'job' : 'http',
        paymentId: payment.source_id,
        manualValidation: true,
        ...(guard ? { automatic: { guard } } : {}),
        ...(onConfirmed ? { onConfirmed } : {}),
      });
      if (result?.payment_confirmation_applied === false) {
        throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_PENDING);
      }
      return {
        order_id: payment.order_id as number,
        payment_id: payment.source_id,
        ...(result?.invoice === false && { invoice: false as const }),
      };
    }
    const confirmed: any = await this.paymentRequestsService.confirm(payment.source_id, { bankVerified: true });
    const { order_id, await_payment, invoice } = confirmed?.data ?? {};
    return order_id ? { order_id, await_payment, ...(invoice === false && { invoice }) } : {};
  }

  private async lockNotice(tx: any, storeId: number, noticeId: number): Promise<LockedNotice> {
    const rows: LockedNotice[] = await tx.$queryRaw`
      SELECT id, status::text AS status, parse_status, amount, occurred_at, payer_name, reference, source_id,
        destination_account_last4, status_reason, bank
      FROM bank_payment_notices
      WHERE id = ${noticeId} AND store_id = ${storeId}
      FOR UPDATE
    `;
    if (!rows?.length) throw new VendixHttpException(ErrorCodes.PAYVAL_NOTICE_NOT_FOUND);
    return rows[0];
  }

  private alreadyUsed(use: { source_type: string; source_id: number; used_at: Date }) {
    return new VendixHttpException(ErrorCodes.PAYVAL_NOTICE_ALREADY_USED, undefined, {
      payment_ref: `${use.source_type}:${use.source_id}`,
      used_at: use.used_at,
    });
  }

  /**
   * Reserva el aviso: fila bloqueada + uso único + estado `assigned`. El aviso
   * debe calzar con el pago (valor y cuenta, `noticeFitsPayment`). Una
   * reserva huérfana de ESTE pago (más vieja que CLAIM_STALE_MS) se libera:
   * el pago sigue pendiente (lo comprobó `assertPendingValidation`), así que
   * esa validación anterior nunca confirmó.
   */
  private async claimNotice(args: ClaimArgs): Promise<NoticeClaim> {
    try {
      return await this.prisma.$transaction((tx: any) => this.claimNoticeIn(tx, args));
    } catch (error) {
      // Carrera perdida contra otro uso: se resuelve fuera de la transacción abortada.
      throw isUniqueViolation(error) ? await this.lostNotice(args.noticeId) : error;
    }
  }

  private async lostNotice(noticeId: number): Promise<VendixHttpException> {
    const used = await this.prisma.bank_payment_notice_uses.findFirst({
      where: { notice_id: noticeId },
    });
    return used ? this.alreadyUsed(used) : new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_ALREADY_HAS_NOTICE);
  }

  private async claimNoticeIn(tx: any, args: ClaimArgs): Promise<NoticeClaim> {
    const { ctx, noticeId, parsed, payment, acknowledgeUntrusted, acknowledgeWarnings } = args;
    const isStaleForThisPayment = (use: NoticeUse) =>
      use.source_type === parsed.source_type &&
      use.source_id === parsed.source_id &&
      Date.now() - new Date(use.used_at).getTime() > CLAIM_STALE_MS;
    let notice = await this.lockNotice(tx, ctx.storeId, noticeId);
    const used: NoticeUse | null = await tx.bank_payment_notice_uses.findFirst({
      where: { store_id: ctx.storeId, notice_id: noticeId },
    });
    if (used && !isStaleForThisPayment(used)) throw this.alreadyUsed(used);
    if (used) {
      await this.releaseStaleUse(tx, ctx.storeId, used);
      notice = await this.lockNotice(tx, ctx.storeId, noticeId);
    }
    if (notice.status === 'discarded' || notice.status === 'assigned') {
      throw new VendixHttpException(ErrorCodes.PAYVAL_NOTICE_NOT_USABLE);
    }
    if (notice.amount == null) {
      // Sin valor no se puede validar, ni siquiera confirmando a mano.
      throw new VendixHttpException(ErrorCodes.PAYVAL_NOTICE_NOT_USABLE);
    }
    if (!(await this.matching.noticeFitsPayment(payment, notice))) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_NOTICE_MISMATCH);
    }
    // Cada riesgo se confirma con su propia bandera (revisión ronda 4,
    // P2-1) y el 409 lista TODO lo pendiente de confirmar, para que la
    // persona vea a la vez «no confiable» y «fuera de ventana».
    // D18: a notice read with doubts (`unrecognized`, `partial`, or `ai` = read by
    // the AI in QUI-1197 F4, only a suggestion) or not
    // trusted only validates when a person checked the bank by hand.
    const trustRisks: string[] = [];
    if (notice.status === 'untrusted') trustRisks.push('untrusted');
    if (notice.parse_status !== 'template') trustRisks.push('needs_review');
    const warnings = await this.matching.manualLinkWarnings(payment, notice);
    const pending = [
      ...(acknowledgeUntrusted ? [] : trustRisks),
      ...(acknowledgeWarnings ? [] : warnings),
    ];
    if (pending.length) {
      const untrustedPending = !acknowledgeUntrusted && trustRisks.length > 0;
      throw new VendixHttpException(
        untrustedPending
          ? ErrorCodes.PAYVAL_NOTICE_UNTRUSTED_ACK_REQUIRED
          : ErrorCodes.PAYVAL_NOTICE_OUT_OF_WINDOW_ACK_REQUIRED,
        undefined,
        { pending_acknowledgements: pending },
      );
    }
    const paymentUse: NoticeUse | null = await tx.bank_payment_notice_uses.findFirst({
      where: {
        store_id: ctx.storeId,
        source_type: parsed.source_type,
        source_id: parsed.source_id,
      },
    });
    if (paymentUse && !isStaleForThisPayment(paymentUse)) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_ALREADY_HAS_NOTICE);
    }
    if (paymentUse) await this.releaseStaleUse(tx, ctx.storeId, paymentUse);
    const use = await tx.bank_payment_notice_uses.create({
      data: {
        store_id: ctx.storeId,
        notice_id: noticeId,
        source_type: parsed.source_type,
        source_id: parsed.source_id,
        used_by_user_id: ctx.userId ?? null,
        method: 'manual',
      },
    });
    await tx.bank_payment_notices.update({
      where: { id: noticeId },
      data: { status: 'assigned' },
    });
    return { use_id: use.id, previous_status: notice.status, notice, warnings };
  }

  /**
   * Validar SIN aviso (revisión ronda 4, P3-3/P3-2): una reserva de este pago
   * que quedó huérfana (confirmador caído y relectura imposible) se libera,
   * para que el pago no quede ligado a un aviso que no usó y el aviso vuelva a
   * estar disponible. Una reserva reciente es una validación con aviso en
   * curso: se responde 409 en vez de validar a la par.
   */
  private async releaseOrphanUseOfPayment(
    storeId: number,
    parsed: { source_type: PaymentSourceType; source_id: number },
  ): Promise<void> {
    await this.prisma.$transaction(async (tx: any) => {
      const use: NoticeUse | null = await tx.bank_payment_notice_uses.findFirst({
        where: { store_id: storeId, source_type: parsed.source_type, source_id: parsed.source_id },
      });
      if (!use) return;
      if (Date.now() - new Date(use.used_at).getTime() <= CLAIM_STALE_MS) {
        throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_ALREADY_HAS_NOTICE);
      }
      await this.releaseStaleUse(tx, storeId, use);
    });
  }

  /** Libera una reserva huérfana y devuelve el aviso a su confianza original. */
  private async releaseStaleUse(tx: any, storeId: number, use: NoticeUse): Promise<void> {
    const notice = await this.lockNotice(tx, storeId, use.notice_id);
    await tx.bank_payment_notice_uses.deleteMany({ where: { id: use.id, store_id: storeId } });
    if (notice.status === 'assigned') {
      await tx.bank_payment_notices.update({
        where: { id: use.notice_id },
        data: { status: unclaimedStatus(notice) },
      });
    }
    this.logger.warn(
      `[validate] reserva huérfana liberada: aviso ${use.notice_id} de ${use.source_type}:${use.source_id}`,
    );
  }

  /** Deshace la reserva si el confirmador falló. */
  private async releaseClaim(storeId: number, noticeId: number, claim: NoticeClaim): Promise<void> {
    try {
      await this.prisma.$transaction(async (tx: any) => {
        await tx.bank_payment_notice_uses.deleteMany({
          where: { id: claim.use_id, store_id: storeId },
        });
        await tx.bank_payment_notices.update({
          where: { id: noticeId },
          data: { status: claim.previous_status },
        });
      });
    } catch (error) {
      this.logger.error(
        `[validate] no se pudo liberar el aviso ${noticeId}: ${(error as Error).message}`,
      );
    }
  }

  /** Puntaje del aviso para este pago, calculado antes de reservarlo. */
  private async suggestedCandidate(ref: string, noticeId: number): Promise<NoticeCandidate | null> {
    try {
      const { candidates } = await this.matching.candidatesForPayment(ref);
      return candidates.find((candidate) => candidate.notice_id === noticeId) ?? null;
    } catch {
      return null;
    }
  }

  private async scoreClaimed(
    payment: LoadedPayment,
    claimed: LockedNotice,
  ): Promise<NoticeCandidate | null> {
    if (claimed.amount == null || !claimed.occurred_at) return null;
    try {
      const settings = await this.matching.getSettings();
      const [notice] = await this.matching.withProvenAccount([claimed], settings);
      return scoreCandidate({
        payment: { ...payment, destination_account: await this.matching.declaredAccount(payment) },
        notice: {
          id: notice.id,
          amount: Number(notice.amount),
          occurred_at: claimed.occurred_at,
          payer_name: notice.payer_name,
          reference: notice.reference,
          bank: notice.bank ?? null,
          destination_account_last4: notice.destination_account_last4,
          trusted: notice.status === 'unassigned',
        },
        ambiguous: false,
        settings,
      });
    } catch {
      return null;
    }
  }

  private async saveRecord(
    storeId: number,
    parsed: { source_type: PaymentSourceType; source_id: number },
    data: Record<string, unknown>,
    opts: { keepValidated?: boolean; retried?: boolean } = {},
    db: StorePrismaService = this.prisma,
  ): Promise<{ id: number } | null> {
    const existing = await db.payment_validation_records.findFirst({
      where: { store_id: storeId, source_type: parsed.source_type, source_id: parsed.source_id },
      select: { id: true, status: true },
    });
    // Un rechazo que pierde la carrera contra una validación no la pisa.
    if (existing && opts.keepValidated && existing.status === 'validated') return null;
    if (existing) {
      return db.payment_validation_records.update({
        where: { id: existing.id },
        data: data as any,
        select: { id: true },
      }) as Promise<{ id: number }>;
    }
    try {
      return (await db.payment_validation_records.create({
        data: {
          store_id: storeId,
          source_type: parsed.source_type,
          source_id: parsed.source_id,
          ...data,
        } as any,
        select: { id: true },
      })) as { id: number };
    } catch (error) {
      // Otra acción creó el registro entre la lectura y el insert (índice
      // único por pago): se relee y se aplica la misma regla de actualización.
      // Dentro de una transacción no se reintenta: Postgres ya la abortó.
      if (!isUniqueViolation(error) || opts.retried || db !== this.prisma) throw error;
      return this.saveRecord(storeId, parsed, data, { ...opts, retried: true });
    }
  }

  private async addEvent(
    ctx: { storeId: number; userId?: number },
    recordId: number,
    action: string,
    reason: string | null,
    payload: Record<string, unknown>,
    db: StorePrismaService = this.prisma,
  ): Promise<void> {
    await db.payment_validation_events.create({
      data: {
        store_id: ctx.storeId,
        record_id: recordId,
        action,
        actor_user_id: ctx.userId ?? null,
        reason,
        payload: payload as any,
      },
    });
  }
}
