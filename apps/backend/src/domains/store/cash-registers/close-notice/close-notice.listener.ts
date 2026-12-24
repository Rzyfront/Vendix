import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { NoticeDeliveriesService } from '../../notifications/external/notice-deliveries.service';
import type { CashRegisterClosedEvent } from '../sessions/sessions.service';
import { CASH_CLOSE_REPORT_FLOW } from './close-notice.provider';

/**
 * QUI-1379 · Encola el cierre para sus destinatarios. El envío lo hace el
 * worker. Nunca lanza: el cierre ya quedó guardado.
 */
@Injectable()
export class CloseNoticeListener {
  private readonly logger = new Logger(CloseNoticeListener.name);

  constructor(private readonly deliveries: NoticeDeliveriesService) {}

  @OnEvent('cash_register.closed', { async: true })
  async handle(event: CashRegisterClosedEvent): Promise<void> {
    if (!event?.session_id || !event.store_id) return;
    try {
      await this.deliveries.enqueue(CASH_CLOSE_REPORT_FLOW, event.store_id, event.session_id, {
        blind_close: event.blind_close === true,
      });
    } catch (error) {
      this.logger.error(
        `No se pudo encolar el cierre de la sesión ${event.session_id}: ${(error as Error)?.message}`,
      );
    }
  }
}
