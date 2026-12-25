import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { NoticeDeliveriesService } from '../../notifications/external/notice-deliveries.service';
import { findOwnerEmails } from '../sessions/owner-emails';
import { CASH_CLOSE_REPORT_FLOW } from './close-notice.provider';

export interface MissedClose {
  id: number;
  store_id: number;
  organization_id: number;
  closed_at: Date;
  blind_close: boolean;
  owners_emailed: boolean;
}

/**
 * QUI-1379 · Recupera los cierres que no se alcanzaron a encolar (el servidor
 * se reinició o la base falló justo al cerrar). Solo corre en el worker.
 *
 * No envía dos veces: solo toma cierres sin ningún envío, y encola con la misma
 * llave única que el aviso normal y el primer envío a mano.
 *
 * No avisa cierres viejos: exige la marca `summary.close_notice` (se guarda con
 * el cierre) y que el aviso y el destinatario estuvieran ya así al cerrar.
 */
@Injectable()
export class CloseNoticeSweepJob {
  private readonly logger = new Logger(CloseNoticeSweepJob.name);
  private running = false;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly deliveries: NoticeDeliveriesService,
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async handle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const close of await this.missed()) await this.recover(close);
    } catch (error) {
      this.logger.error(`Close notice sweep failed: ${(error as Error)?.message}`);
    } finally {
      this.running = false;
    }
  }

  private async recover(close: MissedClose): Promise<void> {
    try {
      const queued = await this.deliveries.enqueue(
        CASH_CLOSE_REPORT_FLOW,
        close.store_id,
        close.id,
        { blind_close: close.blind_close },
        {
          as_of: close.closed_at,
          skip_emails: new Set(
            close.owners_emailed ? await findOwnerEmails(this.prisma, close.organization_id) : [],
          ),
        },
      );
      if (queued > 0) this.logger.log(`Cierre ${close.id} recuperado: ${queued} envíos encolados.`);
    } catch (error) {
      this.logger.error(`No se pudo recuperar el cierre ${close.id}: ${(error as Error)?.message}`);
    }
  }

  /** Cierres de las últimas 24 horas sin envíos; 3 minutos de margen para el aviso normal. */
  missed(): Promise<MissedClose[]> {
    return this.prisma.$queryRaw<MissedClose[]>(Prisma.sql`
      SELECT s.id, s.store_id, st.organization_id, s.closed_at,
        COALESCE((s.summary->'close_notice'->>'blind_close')::boolean, true) AS blind_close,
        COALESCE((s.summary->'close_notice'->>'owners_emailed')::boolean, false) AS owners_emailed
      FROM store_notification_flows f
      JOIN cash_register_sessions s ON s.store_id = f.store_id
      JOIN stores st ON st.id = s.store_id
      WHERE f.flow_key = ${CASH_CLOSE_REPORT_FLOW}
        AND f.enabled
        AND f.updated_at <= s.closed_at
        AND s.status = 'closed'
        AND s.closed_at > now() - interval '24 hours'
        AND s.closed_at < now() - interval '3 minutes'
        AND s.summary->'close_notice' IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM notice_recipients r
          WHERE r.store_id = s.store_id AND r.flow_key = f.flow_key
            AND r.status = 'active' AND r.updated_at <= s.closed_at
        )
        AND NOT EXISTS (
          SELECT 1 FROM notice_recipient_deliveries d
          WHERE d.store_id = s.store_id AND d.flow_key = f.flow_key AND d.source_id = s.id
        )
      ORDER BY s.closed_at`);
  }
}
