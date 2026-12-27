import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { ORDER_ITEM_CANCELLED_EVENT } from '../../orders/order-flow/order-item-cancelled.event';
import { ORDER_ITEM_AUTO_DELIVERED_EVENT } from '../../kitchen-fire/auto-delivery.util';
import { ServiceSessionsService } from '../service-sessions.service';

/**
 * D9 (Rafael, 2026-12-08): cancelling from the order (Órdenes) is reflected on the station attention: the whole
 * account cancels the attention, a line shows up cancelled on it (timeline + live event). Post-commit and
 * best-effort: a failure leaves the attention as it was, which the station can still cancel (the served guard lets
 * a cancelled account through) and reload.
 */
@Injectable()
export class ServiceSessionOrderCancelledListener {
  private readonly logger = new Logger(ServiceSessionOrderCancelledListener.name);

  constructor(private readonly sessions: ServiceSessionsService) {}

  @OnEvent('order.status_changed', { async: true })
  async handle(event: { store_id?: number; order_id?: number; new_state?: string }) {
    if (event?.new_state !== 'cancelled' || !event.order_id || !event.store_id) return;
    await this.inStore(event.store_id, `la cancelación de la orden ${event.order_id} en su atención`, () =>
      this.sessions.voidForCancelledOrder(event.order_id!),
    );
  }

  @OnEvent(ORDER_ITEM_CANCELLED_EVENT, { async: true })
  async handleItem(event: { store_id?: number; order_id?: number; order_item_id?: number; units_cancelled?: number }) {
    if (!event?.order_id || !event.store_id || !event.order_item_id) return;
    await this.inStore(event.store_id, `la cancelación del ítem ${event.order_item_id} de la orden ${event.order_id} en su atención`, () =>
      this.sessions.announceItemCancelledFromOrder(event.order_id!, event.order_item_id!, event.units_cancelled),
    );
  }

  /** QUI-1458: «Entregas automáticas» delivered a line; the open attention shows it live. */
  @OnEvent(ORDER_ITEM_AUTO_DELIVERED_EVENT, { async: true })
  async handleAutoDelivered(event: { store_id?: number; order_id?: number; order_item_id?: number }) {
    if (!event?.order_id || !event.store_id || !event.order_item_id) return;
    await this.inStore(event.store_id, `la entrega del ítem ${event.order_item_id} de la orden ${event.order_id} en su atención`, () =>
      this.sessions.announceItemAutoDelivered(event.order_id!, event.order_item_id!),
    );
  }

  /** Runs with the store of the event (a job has no request context; a request keeps its user). */
  private async inStore(storeId: number, what: string, fn: () => Promise<unknown>) {
    const current = RequestContextService.getContext();
    const context = { ...(current ?? { is_super_admin: false, is_owner: false }), store_id: storeId };
    try {
      await RequestContextService.runIsolated(context, fn);
    } catch (error) {
      this.logger.warn(`No se pudo reflejar ${what}: ${(error as Error).message}`);
    }
  }
}
