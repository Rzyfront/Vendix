import { Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AuditService } from '../../../../common/audit/audit.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { OrderFlowService } from '../../orders/order-flow/order-flow.service';
import { parseValidatableRef } from '../payment-validation.types';
import { emitCollectedChanged } from './collected-changed.util';
import { lockVerification } from './verification-lock.util';

const REASON_MIN = 3;
const REASON_MAX = 500;
const ACTIVE_STATES = ['succeeded', 'captured', 'pending'];
/** `cancelPayment` only voids `succeeded`/`pending` legs, so `captured` is not revertible here. */
const PAID_STATES = ['succeeded'];
/** Payment already voided (a revert whose bookkeeping failed, or «Anular pago» from the order). */
const VOIDED_STATE = 'cancelled';

export const REVERT_BOOKKEEPING_FAILED = 'PAYVAL_REVERT_BOOKKEEPING_FAILED';

function cleanReason(reason: unknown): string {
  const clean = String(reason ?? '').trim();
  if (clean.length < REASON_MIN || clean.length > REASON_MAX) {
    throw new VendixHttpException(ErrorCodes.PAYVAL_REJECT_REASON_REQUIRED);
  }
  return clean;
}

/**
 * QUI-1197 — «Revertir validación» (solo administradores).
 *
 * Anula el pago con el servicio existente (`OrderFlowService.cancelPayment`:
 * reversión contable, compensación de caja y bloqueos de orden finalizada o
 * facturada) y después libera el aviso del banco y marca el registro como
 * rechazado. Si el paso posterior falla tras anular, no se lanza error: el
 * aviso queda retenido (nunca reutilizable con estado ambiguo) y se responde
 * con una advertencia.
 *
 * Idempotente: si el pago ya está anulado (reintento tras esa advertencia, o
 * «Anular pago» hecho desde la orden) no se vuelve a anular; solo se completa
 * la liberación del aviso y el registro.
 */
@Injectable()
export class PaymentValidationRevertService {
  private readonly logger = new Logger(PaymentValidationRevertService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly orderFlowService: OrderFlowService,
    private readonly audit: AuditService,
    @Optional() private readonly events?: EventEmitter2,
  ) {}

  async revert(
    ref: string,
    input: { reason: string },
    cancelledBy: string,
  ): Promise<{ ref: string; order_id: number | null; released_notice_id: number | null; warning?: string }> {
    const reason = cleanReason(input?.reason);
    const parsed = parseValidatableRef(ref);
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_FOUND);
    const organizationId = RequestContextService.getOrganizationId();
    const userId = RequestContextService.getUserId();

    const record: any = await this.prisma.payment_validation_records.findFirst({
      where: { store_id: storeId, source_type: parsed.source_type, source_id: parsed.source_id },
      select: { id: true, status: true, notice_id: true, collected: true },
    });
    if (!record || record.status !== 'validated') {
      throw new VendixHttpException(ErrorCodes.PAYVAL_REVERT_NOT_VALIDATED);
    }
    if (record.collected) {
      return this.revertVerification({ ref, reason, parsed, storeId, organizationId, userId, noticeId: record.notice_id ?? null, recordId: record.id });
    }
    if (parsed.source_type !== 'order_payment') {
      throw new VendixHttpException(ErrorCodes.PAYVAL_REVERT_UNSUPPORTED);
    }

    // `payments` no tiene store_id propio: el alcance va por la orden.
    const payment: any = await this.prisma.payments.findFirst({
      where: { id: parsed.source_id, orders: { store_id: storeId } },
      select: {
        id: true,
        state: true,
        order_id: true,
        orders: { select: { id: true, payments: { select: { id: true, state: true } } } },
      },
    });
    if (!payment || payment.order_id == null) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_FOUND);
    }
    const alreadyVoided = String(payment.state) === VOIDED_STATE;
    if (!alreadyVoided && !PAID_STATES.includes(String(payment.state))) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_REVERT_NOT_VALIDATED);
    }
    const orderId: number = payment.order_id;

    if (!alreadyVoided) {
      const active = (payment.orders?.payments ?? []).filter((p: any) =>
        ACTIVE_STATES.includes(String(p.state)),
      );
      if (active.length !== 1 || active[0].id !== payment.id) {
        throw new VendixHttpException(ErrorCodes.PAYVAL_REVERT_MULTI_LEG);
      }
      // Los errores de la anulación se propagan sin cambios y nada más se toca.
      await this.orderFlowService.cancelPayment(orderId, { reason }, cancelledBy);
    }

    let releasedNoticeId: number | null = null;
    try {
      releasedNoticeId = await this.finish({
        storeId,
        userId,
        recordId: record.id,
        sourceType: parsed.source_type,
        sourceId: parsed.source_id,
        orderId,
        reason,
        alreadyVoided,
      });
    } catch (error) {
      // Another admin closed the record first. If this call is the one that
      // voided the payment, the revert did happen: answer success (the other
      // admin released the notice). Otherwise there was nothing left to do.
      if (error instanceof VendixHttpException && error.errorCode === ErrorCodes.PAYVAL_REVERT_NOT_VALIDATED.code) {
        if (alreadyVoided) throw error;
        return { ref, order_id: orderId, released_notice_id: null };
      }
      this.logger.error(
        `[revert] ${ref} anulado pero sin liberar aviso ni registro: ${(error as Error).message}`,
      );
      return { ref, order_id: orderId, released_notice_id: null, warning: REVERT_BOOKKEEPING_FAILED };
    }

    try {
      await this.audit.log({
        userId,
        storeId,
        organizationId,
        action: 'payment_validation.reverted',
        resource: 'payment_validation_records',
        resourceId: record.id,
        oldValues: { status: 'validated', notice_id: record.notice_id ?? null },
        newValues: { status: 'rejected', reason },
        metadata: {
          payment_ref: ref,
          order_id: orderId,
          released_notice_id: releasedNoticeId,
          payment_already_voided: alreadyVoided,
        },
      });
    } catch (error) {
      this.logger.error(`[revert] ${ref} sin auditoría: ${(error as Error).message}`);
    }

    return { ref, order_id: orderId, released_notice_id: releasedNoticeId };
  }

  /**
   * QUI-1488 — la verificación se hizo sobre dinero ya cobrado: revertirla no anula
   * el pago ni toca la orden. La transferencia vuelve a «Por verificar» y el aviso
   * queda libre.
   */
  private async revertVerification(args: {
    ref: string;
    reason: string;
    parsed: { source_type: string; source_id: number };
    storeId: number;
    organizationId: number | undefined;
    userId: number | undefined;
    noticeId: number | null;
    recordId: number;
  }) {
    const { ref, reason, parsed, storeId, organizationId, userId, noticeId, recordId } = args;
    const released = await this.prisma.$transaction(async (tx: any) => {
      await lockVerification(tx, storeId, ref);
      return this.release(tx, {
        storeId,
        userId,
        recordId,
        sourceType: parsed.source_type,
        sourceId: parsed.source_id,
        reason,
        next: {
          status: 'pending',
          validation_source: null,
          validated_at: null,
          validated_by_user_id: null,
          notice_id: null,
          score: null,
          explanation: null,
          rejected_at: null,
          rejected_by_user_id: null,
          rejection_reason: null,
        },
        payload: { money_unchanged: true },
      });
    });
    emitCollectedChanged(this.events, this.logger, { store_id: storeId, payment_ref: ref, status: 'pending' });
    try {
      await this.audit.log({
        userId,
        storeId,
        organizationId,
        action: 'payment_validation.reverted',
        resource: 'payment_validation_records',
        resourceId: recordId,
        oldValues: { status: 'validated', notice_id: noticeId },
        newValues: { status: 'pending', reason },
        metadata: { payment_ref: ref, released_notice_id: released, money_unchanged: true },
      });
    } catch (error) {
      this.logger.error(`[revert] ${ref} sin auditoría: ${(error as Error).message}`);
    }
    return { ref, order_id: null, released_notice_id: released };
  }

  /** Libera el aviso, rechaza el registro y deja el historial, en una transacción. */
  private async finish(args: {
    storeId: number;
    userId: number | undefined;
    recordId: number;
    sourceType: string;
    sourceId: number;
    orderId: number;
    reason: string;
    alreadyVoided: boolean;
  }): Promise<number | null> {
    const { storeId, userId, recordId, sourceType, sourceId, orderId, reason } = args;
    return this.prisma.$transaction((tx: any) =>
      this.release(tx, {
        storeId,
        userId,
        recordId,
        sourceType,
        sourceId,
        reason,
        next: {
          status: 'rejected',
          rejected_at: new Date(),
          rejected_by_user_id: userId ?? null,
          rejection_reason: reason,
        },
        payload: { order_id: orderId, payment_already_voided: args.alreadyVoided },
      }),
    );
  }

  private async release(
    tx: any,
    args: {
      storeId: number;
      userId: number | undefined;
      recordId: number;
      sourceType: string;
      sourceId: number;
      reason: string;
      next: Record<string, unknown>;
      payload: Record<string, unknown>;
    },
  ): Promise<number | null> {
    const { storeId, userId, recordId, sourceType, sourceId, reason } = args;
    let released: number | null = null;
    // Claim the record first: a concurrent revert that already closed it makes
    // this one a no-op (no second event, no second release).
    const claimed = await tx.payment_validation_records.updateMany({
      where: { id: recordId, store_id: storeId, status: 'validated' },
      data: args.next,
    });
    if (!claimed?.count) throw new VendixHttpException(ErrorCodes.PAYVAL_REVERT_NOT_VALIDATED);
    const use = await tx.bank_payment_notice_uses.findFirst({
      where: { store_id: storeId, source_type: sourceType, source_id: sourceId },
    });
    if (use) {
      const rows: Array<{ status: string; status_reason: string | null }> = await tx.$queryRaw`
        SELECT status::text AS status, status_reason
        FROM bank_payment_notices
        WHERE id = ${use.notice_id} AND store_id = ${storeId}
        FOR UPDATE
      `;
      await tx.bank_payment_notice_uses.deleteMany({ where: { id: use.id, store_id: storeId } });
      const notice = rows?.[0];
      if (notice?.status === 'assigned') {
        await tx.bank_payment_notices.update({
          where: { id: use.notice_id },
          data: { status: notice.status_reason ? 'untrusted' : 'unassigned' },
        });
      }
      released = use.notice_id;
    }
    await tx.payment_validation_events.create({
      data: {
        store_id: storeId,
        record_id: recordId,
        action: 'validation_reverted',
        actor_user_id: userId ?? null,
        reason,
        payload: { notice_id: released, ...args.payload },
      },
    });
    if (released != null) {
      await tx.payment_validation_events.create({
        data: {
          store_id: storeId,
          record_id: recordId,
          action: 'notice_released',
          actor_user_id: userId ?? null,
          reason: null,
          payload: { notice_id: released, ...(args.payload.order_id ? { order_id: args.payload.order_id } : {}) },
        },
      });
    }
    return released;
  }
}
