import { Injectable } from '@nestjs/common';
import { VendixHttpException } from '@common/errors';
import { ErrorCodes } from '@common/errors/error-codes';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { loadAutoDeliveryStore } from '../../../kitchen-fire/auto-delivery.util';
import { OrderFlowService } from '../order-flow.service';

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
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly orderFlow: OrderFlowService,
  ) {}

  async undo(orderId: number, orderItemIds: number[]): Promise<{ undone: number[] }> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    if (!(await loadAutoDeliveryStore(this.prisma, storeId))) throw this.notAllowed();

    // Todas o ninguna: se comprueban antes de tocar la primera.
    for (const id of orderItemIds) await this.assertUndoable(orderId, id);
    for (const id of orderItemIds) await this.undoLine(orderId, id);
    return { undone: orderItemIds };
  }

  private async undoLine(orderId: number, itemId: number): Promise<void> {
    if (!(await this.assertUndoable(orderId, itemId))) {
      try {
        await this.orderFlow.cancelOrderItem(orderId, itemId, UNDO_REASON);
        return;
      } catch (error) {
        // La entrega automática ganó la carrera: ya quedó entregado.
        if (!(await this.assertUndoable(orderId, itemId))) throw error;
      }
    }
    await this.orderFlow.cancelDeliveredOrderItem(orderId, itemId, UNDO_REASON, 'restock');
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
    if (!line.delivered_at) return false;

    const userId = RequestContextService.getUserId();
    const automatic = await this.prisma.order_events.findFirst({
      where: {
        order_id: orderId,
        order_item_id: itemId,
        event_type: 'item_delivered',
        payload: { path: ['automatic'], equals: true },
      },
      select: { id: true },
    });
    if (!automatic || !userId || line.delivered_by_user_id !== userId) throw this.notAllowed();
    return true;
  }

  private notAllowed(): VendixHttpException {
    return new VendixHttpException(ErrorCodes.ORDER_ITEM_UNDO_UNAVAILABLE);
  }
}
