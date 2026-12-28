import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { VendixHttpException } from '@common/errors';
import { ErrorCodes } from '@common/errors/error-codes';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { loadAutoDeliveryStore } from '../../../kitchen-fire/auto-delivery.util';
import { OrderFlowService } from '../order-flow.service';
import { ORDER_ITEMS_UNDONE_EVENT, type OrderItemsUndoneEvent } from '../order-items-undone.event';

/** El aviso «Deshacer» dura unos segundos; el margen cubre una red lenta. */
export const UNDO_ADDED_WINDOW_MS = 45_000;
const UNDO_REASON = 'Agregado por error (Deshacer)';

/**
 * QUI-1458 — «Deshacer» al agregar. Con «Entregas automáticas» el producto
 * queda entregado al instante, así que un error al agregar ya no se podría
 * quitar sin permiso de cancelar entregados. Solo lo deshace quien lo agregó,
 * unos segundos, y solo si nadie lo entregó a mano ni pasó por cocina. Reutiliza
 * las cancelaciones de siempre: el producto vuelve a existencias.
 */
@Injectable()
export class UndoAddedItemsService {
  private readonly logger = new Logger(UndoAddedItemsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly orderFlow: OrderFlowService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /** `failed`: líneas que siguen en la cuenta; la pantalla lo dice. */
  async undo(
    orderId: number,
    orderItemIds: number[],
  ): Promise<{ undone: number[]; failed: number[] }> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    if (!(await loadAutoDeliveryStore(this.prisma, storeId))) throw this.notAllowed();

    // Se comprueban todas antes de tocar la primera; cada una se cancela aparte.
    for (const id of orderItemIds) await this.assertUndoable(orderId, id);
    const undone: number[] = [];
    const failed: number[] = [];
    let repriced = true;
    let firstError: unknown;
    for (const id of orderItemIds) {
      try {
        const wasDelivered = await this.undoLine(orderId, id);
        repriced &&= wasDelivered;
        undone.push(id);
      } catch (error) {
        firstError ??= error;
        failed.push(id);
        this.logger.warn(
          `Order item #${id} of order #${orderId} could not be undone: ${(error as Error).message}`,
        );
      }
    }
    if (undone.length === 0) throw firstError;

    // La mesa recotiza sus promociones antes de que la pantalla vuelva a leerla.
    const event: OrderItemsUndoneEvent = {
      store_id: storeId,
      order_id: orderId,
      ...(repriced ? { repriced } : {}),
    };
    await this.eventEmitter.emitAsync(ORDER_ITEMS_UNDONE_EVENT, event);
    return { undone, failed };
  }

  /** Devuelve si la línea ya estaba entregada. */
  private async undoLine(orderId: number, itemId: number): Promise<boolean> {
    if (!(await this.assertUndoable(orderId, itemId))) {
      try {
        // Se vuelve a mirar bajo el candado: la entrega corre en estos mismos
        // segundos, y cancelar como «sin entregar» perdería sus existencias.
        await this.orderFlow.cancelOrderItem(orderId, itemId, UNDO_REASON, undefined, {
          rejectSentOrDeliveredMessage: 'Este producto ya se entregó o se envió a cocina.',
        });
        return false;
      } catch (error) {
        // La entrega automática ganó la carrera: ya quedó entregado.
        if (!(await this.assertUndoable(orderId, itemId))) throw error;
      }
    }
    await this.orderFlow.cancelDeliveredOrderItem(orderId, itemId, UNDO_REASON, 'restock');
    return true;
  }

  /** Lanza si ya no se puede deshacer; devuelve si la línea ya está entregada. */
  private async assertUndoable(orderId: number, itemId: number): Promise<boolean> {
    const line = await this.prisma.order_items.findFirst({
      where: { id: itemId, order_id: orderId },
      select: {
        created_at: true,
        cancelled_at: true,
        delivered_at: true,
        delivered_by_user_id: true,
        kitchen_ticket_items: { take: 1, select: { id: true } },
      },
    });
    const recent =
      line?.created_at != null && Date.now() - line.created_at.getTime() <= UNDO_ADDED_WINDOW_MS;
    if (!line || !recent || line.cancelled_at || line.kitchen_ticket_items.length > 0) {
      throw this.notAllowed();
    }
    // Primero la persona, esté o no entregada la línea: la mesa y la estación
    // dejan en el historial quién la agregó.
    const userId = RequestContextService.getUserId();
    const addedByMe = userId
      ? await this.prisma.order_events.findFirst({
          where: {
            order_id: orderId,
            order_item_id: itemId,
            event_type: 'item_added',
            actor_user_id: userId,
          },
          select: { id: true },
        })
      : null;
    if (!addedByMe) throw this.notAllowed();
    if (!line.delivered_at) return false;

    const automatic = await this.prisma.order_events.findFirst({
      where: {
        order_id: orderId,
        order_item_id: itemId,
        event_type: 'item_delivered',
        payload: { path: ['automatic'], equals: true },
      },
      select: { id: true },
    });
    if (!automatic || line.delivered_by_user_id !== userId) throw this.notAllowed();
    return true;
  }

  private notAllowed(): VendixHttpException {
    return new VendixHttpException(ErrorCodes.ORDER_ITEM_UNDO_UNAVAILABLE);
  }
}
