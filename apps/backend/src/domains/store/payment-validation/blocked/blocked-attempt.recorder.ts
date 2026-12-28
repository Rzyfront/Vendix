import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type { PaymentCheckChannel } from '../contracts/payment-check.contract';
import {
  BlockedAttemptReason,
  PAYMENT_ATTEMPT_BLOCKED_EVENT,
  PaymentAttemptBlockedEvent,
} from '../contracts/payment-events.contract';

export interface BlockedAttemptInput {
  reason: BlockedAttemptReason;
  channel: PaymentCheckChannel;
  amount?: number | null;
  notice_amount?: number | null;
  payment_ref?: string | null;
  conflicting_payment_ref?: string | null;
  notice_id?: number | null;
  check_id?: number | null;
  receipt_sha256?: string | null;
}

type AttemptSubject = Pick<BlockedAttemptInput, 'payment_ref' | 'receipt_sha256' | 'check_id'>;

/**
 * QUI-1462 — deja constancia de un pago frenado. Se llama FUERA de la
 * transacción que falla (si no, se perdería con ella) y nunca lanza: un
 * registro no puede afectar el cobro. En pantalla se dice «frenado».
 */
@Injectable()
export class BlockedAttemptRecorder {
  private readonly logger = new Logger(BlockedAttemptRecorder.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly events: EventEmitter2,
  ) {}

  async record(input: BlockedAttemptInput): Promise<void> {
    const storeId = RequestContextService.getStoreId();
    const subject = input.payment_ref ?? input.receipt_sha256 ?? input.check_id;
    if (!storeId || subject == null) return;
    const occurred_at = new Date();
    try {
      const row = await this.prisma.payment_blocked_attempts.create({
        data: {
          store_id: storeId,
          reason: input.reason,
          channel: input.channel,
          amount: input.amount ?? null,
          notice_amount: input.notice_amount ?? null,
          payment_ref: input.payment_ref ?? null,
          conflicting_payment_ref: input.conflicting_payment_ref ?? null,
          notice_id: input.notice_id ?? null,
          check_id: input.check_id ?? null,
          receipt_sha256: input.receipt_sha256 ?? null,
          user_id: RequestContextService.getUserId() ?? null,
          occurred_at,
          dedup_key: `${input.reason}:${subject}`,
        },
        select: { id: true },
      });
      const event: PaymentAttemptBlockedEvent = {
        event_id: `blocked:${row.id}`,
        attempt_id: row.id,
        store_id: storeId,
        payment_ref: input.payment_ref ?? null,
        reason: input.reason,
        occurred_at: occurred_at.toISOString(),
        check_id: input.check_id ?? null,
      };
      this.events.emit(PAYMENT_ATTEMPT_BLOCKED_EVENT, event);
    } catch (e) {
      // Ya estaba registrado: no se repite ni se vuelve a avisar.
      if ((e as { code?: string } | null)?.code === 'P2002') return;
      this.logger.warn(`PAYVAL blocked attempt not recorded reason=${input.reason}: ${(e as Error)?.message}`);
    }
  }

  /** El aviso llegó después: lo que se frenó por falta de aviso queda resuelto. */
  async resolveMissingNotice(subject: AttemptSubject): Promise<void> {
    const keys = [subject.payment_ref, subject.receipt_sha256, subject.check_id]
      .filter((value) => value != null)
      .map((value) => `no_bank_notice:${value}`);
    if (!keys.length) return;
    try {
      await this.prisma.payment_blocked_attempts.updateMany({
        where: { dedup_key: { in: keys }, status: 'open' },
        data: { status: 'resolved', resolved_at: new Date() },
      });
    } catch (e) {
      this.logger.warn(`PAYVAL blocked attempt not resolved: ${(e as Error)?.message}`);
    }
  }
}
