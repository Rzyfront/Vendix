import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { ServiceSessionsService } from '../service-sessions.service';

/**
 * D9 (Rafael, 2026-12-08): cancelling the account from the order (Órdenes) is reflected on the station attention,
 * like the order is the place where served goods are cancelled. Post-commit and best-effort: a failure leaves the
 * attention open on a cancelled account, which the station can still cancel (the served guard lets it through).
 */
@Injectable()
export class ServiceSessionOrderCancelledListener {
  private readonly logger = new Logger(ServiceSessionOrderCancelledListener.name);

  constructor(private readonly sessions: ServiceSessionsService) {}

  @OnEvent('order.status_changed', { async: true })
  async handle(event: { store_id?: number; order_id?: number; new_state?: string }) {
    if (event?.new_state !== 'cancelled' || !event.order_id || !event.store_id) return;
    const current = RequestContextService.getContext();
    const context = { ...(current ?? { is_super_admin: false, is_owner: false }), store_id: event.store_id };
    try {
      await RequestContextService.runIsolated(context, () => this.sessions.voidForCancelledOrder(event.order_id!));
    } catch (error) {
      this.logger.warn(
        `No se pudo cancelar la atención de la orden ${event.order_id}: ${(error as Error).message}`,
      );
    }
  }
}
