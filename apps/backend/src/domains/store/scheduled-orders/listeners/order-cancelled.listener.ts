import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { ScheduledOrdersService } from '../scheduled-orders.service';

/** Order states that end the sale: the schedule is cancelled and its slot freed. */
const SALE_ENDED_STATES = ['cancelled', 'refunded'];

/**
 * Al cancelarse o reembolsarse una orden, su agendamiento se cancela y libera
 * la franja (y no se envían más recordatorios). Si ya estaba en producción, el
 * consumo queda como merma (no se revierte). Un agendamiento ya entregado no
 * cambia (`cancelForOrder` respeta las transiciones).
 */
@Injectable()
export class ScheduledOrderCancelledListener {
  private readonly logger = new Logger(ScheduledOrderCancelledListener.name);

  constructor(private readonly scheduledOrders: ScheduledOrdersService) {}

  @OnEvent('order.status_changed', { async: true })
  async handle(event: { order_id?: number; new_state?: string }) {
    if (!SALE_ENDED_STATES.includes(String(event?.new_state)) || !event.order_id) return;
    try {
      await this.scheduledOrders.cancelForOrder(
        event.order_id,
        event.new_state === 'refunded' ? 'Orden reembolsada' : 'Orden cancelada',
      );
    } catch (error) {
      this.logger.warn(
        `No se pudo cancelar el agendamiento de la orden ${event.order_id}: ${(error as Error).message}`,
      );
    }
  }
}
