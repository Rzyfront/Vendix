import { Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../../../../common/audit/audit.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { OrderFlowService } from '../../orders/order-flow/order-flow.service';
import { PaymentRequestsService } from '../../payment-requests/payment-requests.service';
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

export interface ValidatePaymentInput {
  notice_id?: number;
  acknowledge_untrusted?: boolean;
}

const REASON_MIN = 3;
const REASON_MAX = 500;

interface LockedNotice {
  id: number;
  status: string;
  parse_status: string;
  amount: unknown;
  occurred_at: Date | null;
  payer_name: string | null;
  reference: string | null;
}

interface NoticeClaim {
  use_id: number;
  previous_status: string;
  notice: LockedNotice;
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
  ) {}

  async validate(ref: string, input: ValidatePaymentInput = {}) {
    const parsed = parseValidatableRef(ref);
    const payment = await this.assertPendingValidation(parsed.source_type, parsed.source_id, ref);
    const ctx = this.context();

    let suggested: NoticeCandidate | null = null;
    if (input.notice_id) suggested = await this.suggestedCandidate(ref, input.notice_id);

    let claim: NoticeClaim | null = null;
    if (input.notice_id) {
      claim = await this.claimNotice({
        ctx,
        noticeId: input.notice_id,
        parsed,
        ref,
        acknowledgeUntrusted: input.acknowledge_untrusted === true,
      });
    }

    try {
      await this.confirm(payment);
    } catch (error) {
      // `confirmPayment` puede fallar DESPUÉS de su commit (proyección a mesa,
      // efectos post-commit). Se relee el pago: solo si sigue pendiente se
      // libera el aviso; si ya quedó confirmado, la reserva se conserva y se
      // registra la validación, para que el aviso no pueda validar otro pago.
      const confirmed = await this.wasConfirmed(payment);
      if (confirmed === false) {
        if (claim) await this.releaseClaim(ctx.storeId, input.notice_id as number, claim);
      } else if (confirmed === true) {
        await this.finishValidated(ctx, ref, parsed, payment, input, claim, suggested);
      } else {
        // Sin poder releer: el aviso queda retenido (nunca reutilizable) y el
        // pago no se marca validado; el error se propaga.
        this.logger.error(`[validate] ${ref}: no se pudo releer el pago tras un error; aviso retenido.`);
      }
      throw error;
    }

    const scored = await this.finishValidated(ctx, ref, parsed, payment, input, claim, suggested);

    return {
      payment_ref: ref,
      status: 'validated' as const,
      validation_source: 'manual' as const,
      notice_id: claim ? (input.notice_id as number) : null,
      score: scored?.score ?? null,
      explanation: scored?.explanation ?? null,
    };
  }

  async reject(ref: string, input: { reason: string }) {
    const reason = cleanReason(input?.reason);
    const parsed = parseValidatableRef(ref);
    const payment = await this.assertPendingValidation(parsed.source_type, parsed.source_id, ref);
    const ctx = this.context();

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
      const record = await this.saveRecord(ctx.storeId, parsed, {
        status: 'rejected',
        rejected_by_user_id: ctx.userId,
        rejected_at: new Date(),
        rejection_reason: reason,
      });
      await this.addEvent(ctx, record.id, 'rejected', reason, { payment_ref: ref });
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

  /** Ticket 13: enlazar a mano un aviso sin asignar valida ese pago pendiente. */
  async linkNotice(
    noticeId: number,
    input: { payment_ref: string; acknowledge_untrusted?: boolean },
  ) {
    return this.validate(input.payment_ref, {
      notice_id: noticeId,
      acknowledge_untrusted: input.acknowledge_untrusted,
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
      const record = await this.saveRecord(ctx.storeId, parsed, {
        status: 'validated',
        validation_source: 'manual',
        notice_id: claim ? input.notice_id : null,
        score: scored?.score ?? null,
        explanation: scored?.explanation ?? null,
        validated_by_user_id: ctx.userId,
        validated_at: new Date(),
      });
      await this.addEvent(ctx, record.id, 'validated', null, {
        payment_ref: ref,
        notice_id: claim ? input.notice_id : null,
      });
      if (claim) {
        await this.addEvent(ctx, record.id, 'notice_linked', null, {
          notice_id: input.notice_id,
          score: scored?.score ?? null,
          acknowledged_untrusted: input.acknowledge_untrusted === true,
        });
      }
    } catch (error) {
      // El pago ya quedó confirmado y el aviso reservado: no se deshace nada.
      this.logger.error(
        `[validate] ${ref} confirmado pero sin registro de validación: ${(error as Error).message}`,
      );
    }

    await this.audit.log({
      userId: ctx.userId,
      storeId: ctx.storeId,
      organizationId: ctx.organizationId,
      action: 'payment.validated',
      resource: 'payments',
      resourceId: parsed.source_id,
      newValues: { status: 'validated', validation_source: 'manual' },
      metadata: {
        payment_ref: ref,
        source_type: parsed.source_type,
        notice_id: claim ? input.notice_id : null,
        score: scored?.score ?? null,
      },
    });
    return scored;
  }

  /**
   * ¿El confirmador alcanzó a cobrar el pago? Se mira el estado REAL del
   * pago (no la regla derivada de «pendiente», que también deja de cumplirse
   * si la orden se canceló o el anticipo se rechazó en paralelo). `null` si
   * no se pudo releer: el aviso queda retenido (mejor retenido que
   * reutilizable) y el pago no se marca validado.
   */
  private async wasConfirmed(payment: LoadedPayment): Promise<boolean | null> {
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
  ): Promise<LoadedPayment> {
    const payment = await this.matching.loadMatchablePayment(ref);
    const record: any = await this.prisma.payment_validation_records.findFirst({
      where: { source_type: sourceType, source_id: sourceId },
      select: { status: true, rejected_at: true },
    });
    if (!payment.pending_basis || !isPendingByRecord(record, payment.resubmitted_at)) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_PENDING);
    }
    return payment;
  }

  private async confirm(payment: LoadedPayment): Promise<void> {
    if (payment.source_type === 'order_payment') {
      const result: any = await this.orderFlowService.confirmPayment(payment.order_id as number, {
        source: 'http',
        paymentId: payment.source_id,
        manualValidation: true,
      });
      if (result?.payment_confirmation_applied === false) {
        throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_PENDING);
      }
      return;
    }
    await this.paymentRequestsService.confirm(payment.source_id);
  }

  private async lockNotice(tx: any, storeId: number, noticeId: number): Promise<LockedNotice> {
    const rows: LockedNotice[] = await tx.$queryRaw`
      SELECT id, status::text AS status, parse_status, amount, occurred_at, payer_name, reference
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

  /** Reserva el aviso: fila bloqueada + uso único + estado `assigned`. */
  private async claimNotice(args: {
    ctx: { storeId: number; userId?: number };
    noticeId: number;
    parsed: { source_type: PaymentSourceType; source_id: number };
    ref: string;
    acknowledgeUntrusted: boolean;
  }): Promise<NoticeClaim> {
    const { ctx, noticeId, parsed, acknowledgeUntrusted } = args;
    try {
      return await this.prisma.$transaction(async (tx: any) => {
        const notice = await this.lockNotice(tx, ctx.storeId, noticeId);
        const used = await tx.bank_payment_notice_uses.findFirst({
          where: { store_id: ctx.storeId, notice_id: noticeId },
        });
        if (used) throw this.alreadyUsed(used);
        if (notice.status === 'discarded' || notice.status === 'assigned') {
          throw new VendixHttpException(ErrorCodes.PAYVAL_NOTICE_NOT_USABLE);
        }
        if (
          (notice.status === 'untrusted' || notice.parse_status === 'unrecognized') &&
          !acknowledgeUntrusted
        ) {
          throw new VendixHttpException(ErrorCodes.PAYVAL_NOTICE_UNTRUSTED_ACK_REQUIRED);
        }
        if (notice.amount == null) {
          throw new VendixHttpException(ErrorCodes.PAYVAL_NOTICE_NOT_USABLE);
        }
        const paymentUse = await tx.bank_payment_notice_uses.findFirst({
          where: {
            store_id: ctx.storeId,
            source_type: parsed.source_type,
            source_id: parsed.source_id,
          },
        });
        if (paymentUse) {
          throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_ALREADY_HAS_NOTICE);
        }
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
        return { use_id: use.id, previous_status: notice.status, notice };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        // Carrera perdida contra otro uso: se resuelve fuera de la transacción abortada.
        const used: any = await this.prisma.bank_payment_notice_uses.findFirst({
          where: { notice_id: noticeId },
        });
        if (used) throw this.alreadyUsed(used);
        throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_ALREADY_HAS_NOTICE);
      }
      throw error;
    }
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
    notice: LockedNotice,
  ): Promise<NoticeCandidate | null> {
    if (notice.amount == null || !notice.occurred_at) return null;
    try {
      const settings = await this.matching.getSettings();
      return scoreCandidate({
        payment,
        notice: {
          id: notice.id,
          amount: Number(notice.amount),
          occurred_at: notice.occurred_at,
          payer_name: notice.payer_name,
          reference: notice.reference,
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
  ): Promise<{ id: number }> {
    const existing: any = await this.prisma.payment_validation_records.findFirst({
      where: { source_type: parsed.source_type, source_id: parsed.source_id },
      select: { id: true },
    });
    if (existing) {
      return this.prisma.payment_validation_records.update({
        where: { id: existing.id },
        data: data as any,
        select: { id: true },
      }) as Promise<{ id: number }>;
    }
    return this.prisma.payment_validation_records.create({
      data: {
        store_id: storeId,
        source_type: parsed.source_type,
        source_id: parsed.source_id,
        ...data,
      } as any,
      select: { id: true },
    }) as Promise<{ id: number }>;
  }

  private async addEvent(
    ctx: { storeId: number; userId?: number },
    recordId: number,
    action: string,
    reason: string | null,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.prisma.payment_validation_events.create({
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
