import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import {
  DELIVERY_BACKOFF_MINUTES,
  DELIVERY_BATCH,
  DELIVERY_CYCLE_BUDGET_MS,
  DELIVERY_LEASE_MINUTES,
  DELIVERY_MAX_ATTEMPTS,
} from '../notification-delivery.constants';
import type { NoticeContent } from './notice-provider.registry';
import {
  NoticeDeliveriesService,
  type ClaimedNoticeDelivery,
  type NoticeDeliveryOutcome,
} from './notice-deliveries.service';

/**
 * QUI-1379 · Manda los avisos a destinatarios externos. Mismo patrón y mismos
 * reintentos que `NotificationDeliveriesJob`: solo corre en el worker y el
 * claim es un `UPDATE … FOR UPDATE SKIP LOCKED`, así dos workers nunca toman
 * la misma fila. Un fallo queda en la fila; nunca toca lo que originó el aviso.
 */
@Injectable()
export class NoticeDeliveriesJob {
  private readonly logger = new Logger(NoticeDeliveriesJob.name);
  private running = false;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly deliveries: NoticeDeliveriesService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async handle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const started = Date.now();
    try {
      while ((await this.dispatchBatch()) > 0 && Date.now() - started < DELIVERY_CYCLE_BUDGET_MS);
    } catch (error) {
      this.logger.error(`Notice deliveries failed: ${(error as Error)?.message}`);
    } finally {
      this.running = false;
    }
  }

  /** Filas tomadas en este lote. */
  async dispatchBatch(): Promise<number> {
    await this.prisma.notice_recipient_deliveries.updateMany({
      where: { status: 'pending', attempts: { gte: DELIVERY_MAX_ATTEMPTS }, next_attempt_at: { lte: new Date() } },
      data: { status: 'failed', error: 'El envío se interrumpió en el último intento.' },
    });
    const rows = await this.claim();
    // El mismo cierre se arma una sola vez para todos sus destinatarios.
    const contents = new Map<string, Promise<NoticeContent>>();
    for (const row of rows) {
      let outcome: NoticeDeliveryOutcome;
      try {
        outcome = await this.deliveries.deliver(row, contents);
      } catch (error) {
        this.logger.error(`Notice delivery ${row.id} failed: ${(error as Error)?.message}`);
        outcome = { status: 'error', reason: 'No se pudo preparar el envío.', retryable: true };
      }
      await this.record(row, outcome);
    }
    return rows.length;
  }

  private claim(): Promise<ClaimedNoticeDelivery[]> {
    return this.prisma.$queryRaw<ClaimedNoticeDelivery[]>(Prisma.sql`
      UPDATE notice_recipient_deliveries SET
        attempts = attempts + 1,
        next_attempt_at = now() + ${Prisma.raw(`interval '${DELIVERY_LEASE_MINUTES} minutes'`)},
        updated_at = now()
      WHERE id IN (
        SELECT id FROM notice_recipient_deliveries
        WHERE status = 'pending'
          AND next_attempt_at <= now()
          AND attempts < ${Prisma.raw(String(DELIVERY_MAX_ATTEMPTS))}
        ORDER BY next_attempt_at, id
        LIMIT ${DELIVERY_BATCH}::int
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id, store_id, recipient_id, flow_key, source_id, channel, address, payload, attempts`);
  }

  private async record(row: ClaimedNoticeDelivery, outcome: NoticeDeliveryOutcome): Promise<void> {
    const now = Date.now();
    let data: Prisma.notice_recipient_deliveriesUpdateManyMutationInput;
    if (outcome.status === 'sent') {
      data = {
        status: 'sent',
        sent_at: new Date(now),
        error: null,
        provider_message_id: outcome.provider_message_id ?? null,
      };
    } else if (outcome.status === 'wait') {
      data = { next_attempt_at: outcome.until, attempts: { decrement: 1 } };
    } else if (outcome.status === 'skipped') {
      data = { status: 'skipped', error: outcome.reason };
    } else if (!outcome.retryable || row.attempts >= DELIVERY_MAX_ATTEMPTS) {
      data = { status: 'failed', error: outcome.reason };
    } else {
      const wait = DELIVERY_BACKOFF_MINUTES[Math.min(row.attempts, DELIVERY_BACKOFF_MINUTES.length) - 1];
      data = { error: outcome.reason, next_attempt_at: new Date(now + wait * 60_000) };
    }
    try {
      await this.prisma.notice_recipient_deliveries.updateMany({
        where: { id: row.id, status: 'pending' },
        data,
      });
    } catch (error) {
      // El lease devuelve la fila a la cola aunque esta escritura falle.
      this.logger.error(`Notice delivery ${row.id} outcome not recorded: ${(error as Error)?.message}`);
    }
    if (outcome.status === 'error') {
      this.logger.warn(`Notice delivery ${row.id} attempt ${row.attempts}: ${outcome.reason}`);
    }
  }
}
