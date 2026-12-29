import { Injectable, Logger } from '@nestjs/common';
import { VendixHttpException } from '@common/errors';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  autoFiresSource,
  loadRestaurantSettings,
  type KitchenAutoFireRequest,
} from '../kitchen-fire/kitchen-auto-fire.util';
import { KitchenFireService } from '../kitchen-fire/kitchen-fire.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ScheduledOrderProductionService } from '../scheduled-orders/scheduled-order-production.service';
import { SCHEDULED_SEND_WINDOW_MS } from './kitchen-print.constants';

const CLOSED_STATES = new Set(['cancelled', 'refunded', 'shipped', 'delivered', 'finished']);
const UNPAID_STATES = new Set(['draft', 'created', 'pending_payment']);
const ONLINE_CHANNELS = new Set(['ecommerce', 'whatsapp', 'marketplace']);

/** Ya no había nada que enviar: otro lo envió primero. No es una falla. */
const NOTHING_TO_SEND = new Set([
  'KITCHEN_FIRE_ALL_ALREADY_CONSUMED',
  'KITCHEN_FIRE_ITEM_NOT_FOUND',
  'RESTAURANT_NOT_ENABLED',
  'SCHED_NOTHING_TO_SEND',
  'SCHED_KITCHEN_NOT_ALLOWED',
]);

const codeOf = (error: unknown): string =>
  error instanceof VendixHttpException ? String(error.errorCode) : '';

/**
 * QUI-1484 — envía a cocina un pedido ya guardado, sin que nadie toque «Enviar».
 * Usa el mismo envío del botón (existencias, receta, estaciones, comanda). Si no
 * se puede, el pedido queda como está y la tienda recibe un aviso: nunca lanza.
 */
@Injectable()
export class KitchenAutoFireService {
  private readonly logger = new Logger(KitchenAutoFireService.name);
  /** Programados ya avisados: el repaso los reintenta cada minuto en silencio. */
  private readonly told = new Set<number>();

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly kitchenFire: KitchenFireService,
    private readonly scheduledProduction: ScheduledOrderProductionService,
    private readonly notifications: NotificationsService,
  ) {}

  async send({ store_id, order_id, source }: KitchenAutoFireRequest): Promise<void> {
    const restaurant = await loadRestaurantSettings(this.prisma, store_id);
    if (!autoFiresSource(restaurant, source)) return;
    const order = await this.prisma.orders.findFirst({
      where: { id: order_id },
      select: {
        state: true,
        channel: true,
        order_number: true,
        fulfillment_schedule: { select: { id: true } },
        table_sessions: { take: 1, select: { id: true } },
      },
    });
    // Un programado espera su hora: lo envía `sendDueScheduled`.
    if (!order || CLOSED_STATES.has(order.state) || order.fulfillment_schedule) return;
    // El QR de una mesa tiene su propio ajuste (`qr_auto_fire`).
    if (source !== 'vex' && order.table_sessions.length > 0) return;
    // En línea solo al quedar pagado o confirmado.
    if (ONLINE_CHANNELS.has(order.channel) && UNPAID_STATES.has(order.state)) return;

    try {
      const dishes = await this.prisma.order_items.findMany({
        where: {
          order_id,
          cancelled_at: null,
          skip_kds: false,
          product_id: { not: null },
          inventory_consumed_at_fire: false,
          products: { product_type: 'prepared' },
          OR: [{ fulfillment_destination: null }, { fulfillment_destination: 'kds' }],
        },
        select: { id: true },
      });
      if (dishes.length > 0) {
        await this.kitchenFire.fireOrderItems({
          order_id,
          order_item_ids: dishes.map((item) => item.id),
        });
      } else {
        await this.kitchenFire.sendPendingDeliveryLines(order_id);
      }
    } catch (error) {
      if (NOTHING_TO_SEND.has(codeOf(error))) return;
      await this.notifyFailure(store_id, order_id, order.order_number, error);
    }
  }

  /** Programados cuya franja ya empezó. */
  async sendDueScheduled(store_id: number, now = new Date()): Promise<void> {
    const restaurant = await loadRestaurantSettings(this.prisma, store_id);
    if (!autoFiresSource(restaurant, 'scheduled')) return;
    const due = await this.prisma.order_fulfillment_schedules.findMany({
      where: {
        status: 'scheduled',
        scheduled_start: { lte: now, gt: new Date(now.getTime() - SCHEDULED_SEND_WINDOW_MS) },
      },
      orderBy: { id: 'asc' },
      take: 50,
      select: {
        id: true,
        order_id: true,
        order: { select: { state: true, channel: true, order_number: true } },
      },
    });
    for (const { id, order_id, order } of due) {
      if (CLOSED_STATES.has(order.state) || order.state === 'draft') continue;
      if (ONLINE_CHANNELS.has(order.channel) && UNPAID_STATES.has(order.state)) continue;
      try {
        await this.scheduledProduction.sendToKitchen(id);
      } catch (error) {
        if (NOTHING_TO_SEND.has(codeOf(error)) || this.told.has(id)) continue;
        this.told.add(id);
        await this.notifyFailure(store_id, order_id, order.order_number, error);
      }
    }
  }

  private async notifyFailure(
    store_id: number,
    order_id: number,
    order_number: string,
    error: unknown,
  ): Promise<void> {
    this.logger.warn(`Pedido #${order_id} sin enviar a cocina: ${(error as Error)?.message}`);
    const body = error instanceof VendixHttpException ? error.getResponse() : null;
    const reason = (body as { message?: unknown } | null)?.message;
    await this.notifications.createAndBroadcast(
      store_id,
      'kitchen_dispatch_failed',
      'Un pedido no llegó a cocina',
      `El pedido #${order_number} no se envió solo${
        typeof reason === 'string' ? `: ${reason.replace(/\.+$/, '')}` : ''
      }. Ábrelo y tócale «Enviar a cocina».`,
      { order_id, order_number, kind: 'send' },
    );
  }
}
