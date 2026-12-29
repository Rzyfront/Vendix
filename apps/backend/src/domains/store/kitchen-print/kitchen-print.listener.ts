import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  KITCHEN_AUTO_FIRE_EVENT,
  KITCHEN_PRINT_EVENT,
  autoFireSourceOf,
  type KitchenAutoFireOutcome,
  type KitchenAutoFireRequest,
  type KitchenPrintRequest,
} from '../kitchen-fire/kitchen-auto-fire.util';
import { ORDER_ITEMS_CHANGED_EVENT } from '../orders/services/order-sse.service';
import { PRINT_CHOICES_EVENT } from '../vendix-print/vendix-print.constants';
import { KitchenAutoFireService } from './kitchen-auto-fire.service';
import { KitchenPrintService } from './kitchen-print.service';

/**
 * QUI-1484 — corre después de guardar y en segundo plano: el pedido y el cobro no
 * esperan por aquí ni se dañan si algo falla. El repaso del worker (`KitchenPrintJob`)
 * recoge las comandas ya en cola y los programados; un envío a cocina que se
 * pierda porque el servidor se reinició justo ahí se hace a mano.
 */
@Injectable()
export class KitchenPrintListener {
  private readonly logger = new Logger(KitchenPrintListener.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly print: KitchenPrintService,
    private readonly autoFire: KitchenAutoFireService,
    private readonly storeRunner: StoreContextRunner,
  ) {}

  @OnEvent(KITCHEN_PRINT_EVENT)
  async handlePrint(request: KitchenPrintRequest): Promise<void> {
    await this.inStore(request.store_id, () =>
      request.cancelled_ticket_id
        ? this.print.reconcileCancelled(request.cancelled_ticket_id)
        : this.print.dispatchPending(request.order_id),
    );
  }

  /** QUI-1507 — cambió la cuenta: puede faltar la hoja «Cancelado» de una bebida. */
  @OnEvent(ORDER_ITEMS_CHANGED_EVENT)
  async handleItemsChanged(event: { store_id?: number; order_id?: number }): Promise<void> {
    const { store_id, order_id } = event ?? {};
    if (!store_id || !order_id) return;
    await this.inStore(store_id, () => this.print.reconcilePaper(order_id));
  }

  /** Alguien eligió en Impresoras qué imprime un equipo. */
  @OnEvent(PRINT_CHOICES_EVENT)
  async handleChoices({ store_id }: { store_id: number }): Promise<void> {
    await this.inStore(store_id, () => this.print.dispatchWaiting());
  }

  @OnEvent(KITCHEN_AUTO_FIRE_EVENT)
  async handleAutoFire(request: KitchenAutoFireRequest): Promise<KitchenAutoFireOutcome | null> {
    return (await this.inStore(request.store_id, () => this.autoFire.send(request))) ?? null;
  }

  /**
   * Tienda en línea: entra a cocina al quedar pagada o confirmada. «Registrar
   * pago» no llega por aquí (sale de `processing`): lo pide `payOrder`. Lo de
   * caja tampoco: «Procesar orden completa» emite el mismo aviso y entrega todo
   * enseguida, así que lo pide quien cobra (`confirmPayment`, `PaymentsService`).
   */
  @OnEvent('order.status_changed')
  async handleStatusChanged(event: {
    store_id?: number;
    order_id?: number;
    old_state?: string;
    new_state?: string;
  }): Promise<void> {
    if (event?.new_state === 'cancelled') return this.handleItemsChanged(event);
    if (event?.new_state !== 'processing') return;
    if (!['draft', 'created', 'pending_payment'].includes(event.old_state ?? '')) return;
    const { store_id, order_id } = event;
    if (!store_id || !order_id) return;
    await this.inStore(store_id, async () => {
      const order = await this.prisma.orders.findFirst({
        where: { id: order_id },
        select: { channel: true },
      });
      const source = autoFireSourceOf(order?.channel);
      if (source && source !== 'counter') await this.autoFire.send({ store_id, order_id, source });
    });
  }

  /** Conserva a la persona de la petición; un job corre con la tienda del aviso. */
  private async inStore<T>(storeId: number, fn: () => Promise<T>): Promise<T | undefined> {
    try {
      const current = RequestContextService.getContext();
      return await (current?.store_id === storeId
        ? RequestContextService.runIsolated({ ...current }, fn)
        : this.storeRunner.runInStoreContext(storeId, fn));
    } catch (error) {
      this.logger.error(`Tienda ${storeId}: ${(error as Error)?.message}`, (error as Error)?.stack);
      return undefined;
    }
  }
}
