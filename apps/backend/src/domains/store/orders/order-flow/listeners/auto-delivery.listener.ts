import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { VendixHttpException } from '@common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  AUTO_DELIVERY_EVENT,
  AUTO_DELIVERY_LINE_SELECT,
  type AutoDeliveryAccount,
  type AutoDeliveryNotice,
  type AutoDeliveryPendingPayment,
  type AutoDeliveryRequest,
  type AutoDeliveryWait,
  barLinesAwaitSend,
  decideAutoDelivery,
  isBarLine,
  loadAutoDeliveryStore,
  ORDER_ITEM_AUTO_DELIVERED_EVENT,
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
 * se entrega lo decide `decideAutoDelivery`; cómo,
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
        payment_form: true,
        fulfillment_schedule: { select: { id: true } },
        table_sessions: { take: 1, select: { id: true } },
        lodging_folio: { select: { room_charges: { select: { item_ids: true } } } },
      },
    });
    if (!order) return;
    if (request.only_if_paid && Number(order.remaining_balance) > 0.01) return;

    const scheduled = order.fulfillment_schedule != null;
    const account: AutoDeliveryAccount =
      order.table_sessions.length > 0
        ? 'table'
        : order.service_session_id != null
          ? 'station'
          : 'sale';
    // En la cuenta de una habitación, solo lo cargado está en firme.
    const chargedToRoom = new Set(
      (order.lodging_folio?.room_charges ?? []).flatMap((charge) => charge.item_ids),
    );
    // Un pedido programado o en línea se confirma completo al enviarse. Una orden
    // cancelada no entrega nada: solo importa a dónde pasaron las líneas del aviso.
    const whole =
      order.state !== 'cancelled' &&
      (request.all_lines === true ||
        (account === 'sale' &&
          (request.whole_order === true ||
            (trigger === 'sent' && (scheduled || order.channel === 'ecommerce')))));
    const requested = whole ? null : await this.requestedLines(request);
    if (requested && requested.ids.length === 0) return;

    const rows = await this.prisma.order_items.findMany({
      where: {
        order_id: orderId,
        cancelled_at: null,
        ...(requested ? { id: { in: requested.ids } } : {}),
      },
      orderBy: { id: 'asc' },
      select: AUTO_DELIVERY_LINE_SELECT,
    });
    if (requested && rows.length < requested.ids.length) {
      const here = new Set(rows.map((row) => row.id));
      await this.followMovedLines(
        request,
        requested.ids.filter((id) => !here.has(id)),
        store.settings,
      );
    }
    const lines = rows.map((row) => ({
      ...row,
      product: row.products,
      kitchen_status: row.kitchen_ticket_items[0]?.status ?? null,
    }));

    // Con «Enviar a cocina lo del QR» el pedido ya va confirmado.
    const qrAutoFire =
      (store.settings as { restaurant?: { qr_auto_fire?: unknown } } | null)?.restaurant
        ?.qr_auto_fire === true;
    const facts = {
      account,
      state: order.state,
      channel: order.channel,
      delivery_type: order.delivery_type,
      scheduled,
      pending_payment:
        order.state === 'pending_payment'
          ? await this.pendingPaymentKind(orderId, order.payment_form)
          : null,
    };
    const notice: AutoDeliveryNotice = {
      // Un pedido en línea que ya se envió no espera un segundo envío al pagarse.
      trigger:
        request.whole_order && lines.some((line) => line.kitchen_status != null) ? 'sent' : trigger,
      charged: request.whole_order === true,
      awaits_confirmation: request.awaits_confirmation === true && !qrAutoFire,
      bar_lines_await_send:
        lines.some(
          (line) => line.kitchen_status == null && !line.delivered_at && isBarLine(store, line),
        ) && (await barLinesAwaitSend(this.prisma, storeId, orderId)),
    };

    const due: typeof lines = [];
    const waiting: Array<{ line: (typeof lines)[number]; until: AutoDeliveryWait }> = [];
    for (const line of lines) {
      const decision = decideAutoDelivery(
        store,
        chargedToRoom.has(line.id) ? { ...facts, account: 'room' } : facts,
        line,
        notice,
      );
      if (decision.action === 'deliver') {
        due.push(line);
        continue;
      }
      if (decision.action === 'wait') waiting.push({ line, until: decision.until });
      this.logger.debug(
        `Order item #${line.id} of order #${orderId} not auto delivered: ${
          decision.action === 'wait' ? `waits for ${decision.until}` : decision.reason
        }`,
      );
    }

    // La espera queda anotada: el próximo aviso de esa cuenta encuentra la línea
    // y el historial dice por qué. «Listo» ya trae la suya, y una venta completa
    // se vuelve a mirar entera.
    const toNote = waiting.filter(
      ({ line, until }) =>
        until !== 'ready' &&
        (request.all_lines === true || (requested != null && !requested.waiting.has(line.id))),
    );
    if (toNote.length > 0) {
      await this.orderHistory.recordMany(
        this.prisma,
        toNote.map(({ line, until }) => ({
          orderId,
          storeId,
          type: 'item_awaiting_confirmation' as const,
          orderItemId: line.id,
          payload: { product_name: line.product_name, waits_for: until },
        })),
      );
    }
    if (due.length === 0) {
      // Fiada o contra entrega ya entregada que se termina de pagar: la orden
      // queda entregada, sin esperar otro toque.
      if (whole && request.whole_order && order.state === 'processing') {
        await this.orderFlow.syncOrderDeliveryAfterItemChange(orderId, 'advance');
      }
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

  /**
   * El aviso trae la orden del momento en que se guardó, pero una línea puede
   * estar hoy en otra: el cargo a habitación la pasa a la cuenta del huésped y
   * su ticket de cocina conserva la orden de origen. Se sigue la línea, siempre
   * dentro de la misma tienda.
   */
  private async followMovedLines(
    request: AutoDeliveryRequest,
    itemIds: number[],
    settings: unknown,
  ): Promise<void> {
    const moved = await this.prisma.order_items.findMany({
      where: {
        id: { in: itemIds },
        order_id: { not: request.order_id },
        cancelled_at: null,
        orders: { store_id: request.store_id },
      },
      orderBy: { id: 'asc' },
      select: { id: true, order_id: true },
    });
    const byOrder = new Map<number, number[]>();
    for (const line of moved) {
      byOrder.set(line.order_id, [...(byOrder.get(line.order_id) ?? []), line.id]);
    }
    for (const [orderId, ids] of byOrder) {
      await this.run({
        store_id: request.store_id,
        order_id: orderId,
        trigger: request.trigger,
        order_item_ids: ids,
        settings,
      });
    }
  }

  /** Crédito y contra entrega son ventas en firme; un pago en línea o un abono, todavía no. */
  private async pendingPaymentKind(
    orderId: number,
    paymentForm: string | null,
  ): Promise<AutoDeliveryPendingPayment> {
    if (paymentForm === '2') return 'credit';
    const promise = await this.prisma.payments.findFirst({
      where: {
        order_id: orderId,
        state: 'pending',
        store_payment_method: { system_payment_method: { processing_mode: 'ON_DELIVERY' } },
      },
      select: { id: true },
    });
    return promise ? 'on_delivery' : 'unconfirmed';
  }

  /** Las líneas del aviso, las de sus tickets y, al enviar o cobrar, las que esperaban. */
  private async requestedLines(
    request: AutoDeliveryRequest,
  ): Promise<{ ids: number[]; waiting: ReadonlySet<number> }> {
    const ids = new Set<number>(request.order_item_ids ?? []);
    const waiting = new Set<number>();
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
      const events = await this.prisma.order_events.findMany({
        where: {
          store_id: request.store_id,
          order_id: request.order_id,
          event_type: 'item_awaiting_confirmation',
        },
        select: { order_item_id: true },
      });
      for (const row of events) {
        if (row.order_item_id == null) continue;
        ids.add(row.order_item_id);
        waiting.add(row.order_item_id);
      }
    }
    return { ids: [...ids], waiting };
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
