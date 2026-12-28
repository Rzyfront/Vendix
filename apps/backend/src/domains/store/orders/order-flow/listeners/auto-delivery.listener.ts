import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { VendixHttpException } from '@common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  AUTO_DELIVERY_EVENT,
  AUTO_DELIVERY_LINE_SELECT,
  type AutoDeliveryRequest,
  loadAutoDeliveryStore,
  ORDER_ITEM_AUTO_DELIVERED_EVENT,
  shouldAutoDeliverLine,
} from '../../../kitchen-fire/auto-delivery.util';
import { OrderHistoryService } from '../../order-history/order-history.service';
import { ORDER_ITEMS_CHANGED_EVENT, OrderSseService } from '../../services/order-sse.service';
import { OrderFlowService } from '../order-flow.service';

/** Lo que ve la persona cuando algo no se pudo entregar solo. */
function failureReason(error: unknown): string {
  if (error instanceof VendixHttpException) {
    if (error.errorCode === 'INV_STOCK_002') return 'No hay existencias suficientes.';
    const body = error.getResponse() as { message?: unknown };
    if (typeof body?.message === 'string') return body.message;
  }
  return 'No se pudo registrar la entrega. Entrégalo con el botón «Entregar».';
}

/**
 * QUI-1458 — «Entregas automáticas». ÚNICO sitio que entrega sin que nadie
 * toque «Entregar». Corre después de guardar y en segundo plano: agregar
 * productos o dar «Listo» no espera por aquí ni se pierde si algo falla. Qué
 * se entrega lo decide `shouldAutoDeliverLine`; cómo,
 * `OrderFlowService.deliverOrderItem`, el mismo del botón (existencias una sola
 * vez, bajo el candado de la orden: un doble «Listo» no entrega dos veces).
 */
@Injectable()
export class AutoDeliveryListener {
  private readonly logger = new Logger(AutoDeliveryListener.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly orderFlow: OrderFlowService,
    private readonly orderHistory: OrderHistoryService,
    private readonly orderSse: OrderSseService,
    private readonly storeContextRunner: StoreContextRunner,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  @OnEvent(AUTO_DELIVERY_EVENT)
  async handleRequest(request: AutoDeliveryRequest): Promise<void> {
    if (!request?.store_id || !request.order_id) return;
    try {
      await this.inStore(request.store_id, () => this.run(request));
    } catch (error) {
      this.logger.error(
        `Auto delivery failed for order #${request.order_id}: ${(error as Error).message}`,
        (error as Error).stack,
      );
    }
  }

  /** La cocina recibió platos: con cocina en papel, ese es su momento de entrega. */
  @OnEvent('kitchen.fired')
  async handleFired(event: {
    store_id?: number;
    order_id?: number | null;
    kitchen_ticket_id?: number;
    kitchen_ticket_ids?: number[];
  }): Promise<void> {
    if (!event?.store_id || !event.order_id) return;
    await this.handleRequest({
      store_id: event.store_id,
      order_id: event.order_id,
      trigger: 'sent',
      ticket_ids:
        event.kitchen_ticket_ids ?? (event.kitchen_ticket_id ? [event.kitchen_ticket_id] : []),
    });
  }

  /** «Listo» del ticket completo (KDS, o la orden al cancelar lo último que faltaba). */
  @OnEvent('kitchen.ticket_ready')
  async handleTicketReady(event: {
    store_id?: number;
    order_id?: number | null;
    ticket_id?: number;
  }): Promise<void> {
    if (!event?.store_id || !event.order_id || !event.ticket_id) return;
    await this.handleRequest({
      store_id: event.store_id,
      order_id: event.order_id,
      trigger: 'ready',
      ticket_ids: [event.ticket_id],
    });
  }

  /** Venta de caja con pago digital: se entrega cuando el pago entra. */
  @OnEvent('order.status_changed')
  async handleStatusChanged(event: {
    store_id?: number;
    order_id?: number;
    old_state?: string;
    new_state?: string;
  }): Promise<void> {
    if (event?.old_state !== 'pending_payment' || event.new_state !== 'processing') return;
    if (!event.store_id || !event.order_id) return;
    await this.handleRequest({
      store_id: event.store_id,
      order_id: event.order_id,
      trigger: 'added',
      whole_order: true,
    });
  }

  private async run(request: AutoDeliveryRequest): Promise<void> {
    const { store_id: storeId, order_id: orderId, trigger } = request;
    const store = await loadAutoDeliveryStore(this.prisma, storeId, request.settings);
    if (!store) return;

    const order = await this.prisma.orders.findFirst({
      where: { id: orderId, store_id: storeId },
      select: {
        id: true,
        state: true,
        channel: true,
        delivery_type: true,
        service_session_id: true,
        remaining_balance: true,
        fulfillment_schedule: { select: { id: true } },
        table_sessions: { take: 1, select: { id: true } },
      },
    });
    if (!order) return;
    if (request.only_if_paid && Number(order.remaining_balance) > 0.01) return;

    const scheduled = order.fulfillment_schedule != null;
    const onAccount = order.service_session_id != null || order.table_sessions.length > 0;
    // Solo las cuentas abiertas viven en `draft`; en caja es una venta sin cobrar.
    if (order.state === 'draft' && !onAccount) return;
    // Cobrar cierra la cuenta y confirma lo que el comensal pidió por QR: sin
    // platos no hubo nada que enviar a cocina que lo confirmara antes.
    const state =
      order.state === 'finished' && onAccount && request.whole_order ? 'processing' : order.state;
    // Un pedido programado o en línea se confirma completo al enviarse.
    const whole =
      (request.whole_order === true && !onAccount) ||
      (trigger === 'sent' && !onAccount && (scheduled || order.channel === 'ecommerce'));
    const ids = whole ? undefined : await this.requestedLineIds(request);
    if (ids && ids.length === 0) return;

    const lines = await this.prisma.order_items.findMany({
      where: { order_id: orderId, cancelled_at: null, ...(ids ? { id: { in: ids } } : {}) },
      orderBy: { id: 'asc' },
      select: AUTO_DELIVERY_LINE_SELECT,
    });
    const due = lines.filter((line) =>
      shouldAutoDeliverLine(
        store,
        { state, channel: order.channel, delivery_type: order.delivery_type, scheduled },
        {
          ...line,
          product: line.products,
          kitchen_status: line.kitchen_ticket_items[0]?.status ?? null,
        },
        trigger,
      ),
    );
    if (due.length === 0) return;

    // Con «Enviar a cocina lo del QR» el pedido ya va confirmado.
    const qrAutoFire =
      (store.settings as { restaurant?: { qr_auto_fire?: unknown } } | null)?.restaurant
        ?.qr_auto_fire === true;
    if (request.awaits_confirmation && !qrAutoFire) {
      await this.orderHistory.recordMany(
        this.prisma,
        due.map((line) => ({
          orderId,
          storeId,
          type: 'item_awaiting_confirmation' as const,
          orderItemId: line.id,
          payload: { product_name: line.product_name },
        })),
      );
      return;
    }

    const failures: Array<{ order_item_id: number; product_name: string; reason: string }> = [];
    // De una en una: todas compiten por el candado de la misma orden.
    for (const line of due) {
      try {
        await this.orderFlow.deliverOrderItem(orderId, line.id, {
          returnOrder: false,
          automatic: true,
        });
        this.eventEmitter.emit(ORDER_ITEM_AUTO_DELIVERED_EVENT, {
          store_id: storeId,
          order_id: orderId,
          order_item_id: line.id,
        });
      } catch (error) {
        const failure = await this.recordFailure(storeId, orderId, line, error);
        if (failure) failures.push(failure);
      }
    }

    // Un solo aviso para mesas, estaciones, caja y listado, también si algo falló.
    this.eventEmitter.emit(ORDER_ITEMS_CHANGED_EVENT, {
      store_id: storeId,
      order_id: orderId,
    });
    if (failures.length > 0) {
      this.orderSse.pushOrderEvent(storeId, orderId, 'order.list_updated', {
        reason: 'items',
        auto_delivery_failed: failures,
      });
    }
  }

  /** Las líneas del aviso, las de sus tickets y, al enviar o cobrar, las del QR que esperaban. */
  private async requestedLineIds(request: AutoDeliveryRequest): Promise<number[]> {
    const ids = new Set<number>(request.order_item_ids ?? []);
    if (request.ticket_ids?.length) {
      const rows = await this.prisma.kitchen_ticket_items.findMany({
        where: {
          kitchen_ticket_id: { in: request.ticket_ids },
          kitchen_ticket: { store_id: request.store_id, order_id: request.order_id },
        },
        select: { order_item_id: true },
      });
      for (const row of rows) ids.add(row.order_item_id);
    }
    if (request.trigger === 'sent' || request.whole_order) {
      const waiting = await this.prisma.order_events.findMany({
        where: {
          store_id: request.store_id,
          order_id: request.order_id,
          event_type: 'item_awaiting_confirmation',
        },
        select: { order_item_id: true },
      });
      for (const row of waiting) if (row.order_item_id != null) ids.add(row.order_item_id);
    }
    return [...ids];
  }

  /** La línea queda pendiente con su botón «Entregar», y el historial dice por qué. */
  private async recordFailure(
    storeId: number,
    orderId: number,
    line: { id: number; product_name: string },
    error: unknown,
  ): Promise<{ order_item_id: number; product_name: string; reason: string } | null> {
    const reason = failureReason(error);
    this.logger.warn(`Order item #${line.id} of order #${orderId} was not auto delivered: ${reason}`);
    try {
      // Se canceló o alguien la entregó a mano mientras tanto: no es una falla.
      const live = await this.prisma.order_items.findFirst({
        where: { id: line.id, order_id: orderId },
        select: { cancelled_at: true, delivered_at: true },
      });
      if (!live || live.cancelled_at || live.delivered_at) return null;
      await this.orderHistory.record(this.prisma, {
        orderId,
        storeId,
        type: 'item_auto_delivery_failed',
        orderItemId: line.id,
        payload: { product_name: line.product_name, reason },
      });
    } catch (historyError) {
      this.logger.warn(
        `Could not record the failed auto delivery of item #${line.id}: ${(historyError as Error).message}`,
      );
    }
    return { order_item_id: line.id, product_name: line.product_name, reason };
  }

  /** Conserva a la persona de la petición; un job corre con la tienda del aviso. */
  private inStore(storeId: number, fn: () => Promise<void>): Promise<void> {
    const current = RequestContextService.getContext();
    return current?.store_id === storeId
      ? RequestContextService.runIsolated({ ...current }, fn)
      : this.storeContextRunner.runInStoreContext(storeId, fn);
  }
}
