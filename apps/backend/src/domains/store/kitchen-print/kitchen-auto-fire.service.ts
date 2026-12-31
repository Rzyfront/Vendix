import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { saleLane, type SaleLaneOrder } from '../orders/shared/sale-lane.util';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  autoFiresSource,
  isKitchenAutoFireOn,
  isNothingToSend,
  kitchenSendFailedNotice,
  loadRestaurantSettings,
  sendUnsentDishes,
  unsentDishesWhere,
  type KitchenAutoFireOutcome,
  type KitchenAutoFireRequest,
} from '../kitchen-fire/kitchen-auto-fire.util';
import { KitchenFireService } from '../kitchen-fire/kitchen-fire.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ScheduledOrderProductionService } from '../scheduled-orders/scheduled-order-production.service';
import { dueSchedulesWhere, scheduleSendExpired } from './kitchen-print.constants';

const CLOSED_STATES = new Set(['cancelled', 'refunded', 'shipped', 'delivered', 'finished']);
const UNPAID_STATES = new Set(['draft', 'created', 'pending_payment']);
const ONLINE_LANES = new Set(['ecommerce', 'whatsapp', 'marketplace']);

/**
 * Un pago contra entrega por cobrar: el cliente ya confirmó el pedido y la plata
 * llega con la entrega, así que la cocina no puede esperar el pago.
 */
const COD_PROMISE = {
  where: {
    state: 'pending',
    store_payment_method: { system_payment_method: { processing_mode: 'ON_DELIVERY' } },
  },
  take: 1,
  select: { id: true },
} as const satisfies Prisma.orders$paymentsArgs;

/** En línea solo al quedar pagado o confirmado; contra entrega, al pedir. */
const awaitsPayment = (order: SaleLaneOrder & { state: string; payments: unknown[] }): boolean =>
  ONLINE_LANES.has(saleLane(order) ?? '') &&
  UNPAID_STATES.has(order.state) &&
  !(order.state === 'pending_payment' && order.payments.length > 0);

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

  /** `null` = no le toca al servidor: el pedido espera, o se envía a mano. */
  async send({
    store_id,
    order_id,
    source,
  }: KitchenAutoFireRequest): Promise<KitchenAutoFireOutcome | null> {
    const restaurant = await loadRestaurantSettings(this.prisma, store_id);
    if (!isKitchenAutoFireOn(restaurant)) return null;
    const order = await this.prisma.orders.findFirst({
      where: { id: order_id },
      select: {
        state: true,
        channel: true,
        created_by_user_id: true,
        order_number: true,
        fulfillment_schedule: {
          select: { id: true, status: true, scheduled_start: true, scheduled_end: true },
        },
        table_sessions: { take: 1, select: { id: true } },
        payments: COD_PROMISE,
      },
    });
    if (!order || CLOSED_STATES.has(order.state)) return null;
    if (order.fulfillment_schedule) {
      // Un programado espera su hora: lo envía `sendDueScheduled`.
      if (autoFiresSource(restaurant, 'scheduled')) {
        await this.tellPaidTooLate(store_id, order_id, order, order.fulfillment_schedule);
      }
      return null;
    }
    if (!autoFiresSource(restaurant, source)) return null;
    // El QR de una mesa tiene su propio ajuste (`qr_auto_fire`).
    if (source !== 'vex' && order.table_sessions.length > 0) return null;
    if (awaitsPayment(order)) return null;

    try {
      const sent = await sendUnsentDishes(
        async () => {
          const dishes = await this.prisma.order_items.findMany({
            where: unsentDishesWhere(order_id),
            select: { id: true },
          });
          return dishes.map((item) => item.id);
        },
        (order_item_ids) =>
          this.kitchenFire.fireOrderItems({ order_id, order_item_ids }, { fromServer: true }),
      );
      const result =
        sent ?? (await this.kitchenFire.sendPendingDeliveryLines(order_id, { fromServer: true }));
      return result ? { status: 'sent', result } : { status: 'nothing' };
    } catch (error) {
      if (isNothingToSend(error)) return { status: 'nothing' };
      await this.notifyFailure(store_id, order_id, order.order_number, error);
      return { status: 'failed' };
    }
  }

  /**
   * Un programado que se pagó con su franja ya terminada: el repaso no lo envía,
   * así que la tienda se entera al recibir el pago. Una vez por pedido.
   */
  private async tellPaidTooLate(
    store_id: number,
    order_id: number,
    order: { state: string; order_number: string; payments: unknown[] },
    schedule: { id: number; status: string; scheduled_start: Date; scheduled_end: Date },
  ): Promise<void> {
    if (schedule.status !== 'scheduled' || !scheduleSendExpired(schedule, new Date())) return;
    if (UNPAID_STATES.has(order.state) && order.payments.length === 0) return;
    if (this.told.has(schedule.id)) return;
    const unsent = await this.prisma.order_items.findMany({
      where: unsentDishesWhere(order_id),
      take: 1,
      select: { id: true },
    });
    if (unsent.length === 0) return;
    this.told.add(schedule.id);
    await this.notifyFailure(
      store_id, order_id, order.order_number, 'su hora ya había pasado cuando se pagó',
    );
  }

  /** Programados cuya franja ya empezó. */
  async sendDueScheduled(store_id: number, now = new Date()): Promise<void> {
    const restaurant = await loadRestaurantSettings(this.prisma, store_id);
    if (!autoFiresSource(restaurant, 'scheduled')) return;
    const due = await this.prisma.order_fulfillment_schedules.findMany({
      where: dueSchedulesWhere(now),
      orderBy: { id: 'asc' },
      take: 50,
      select: {
        id: true,
        order_id: true,
        order: {
          select: {
            state: true, channel: true, created_by_user_id: true, order_number: true, payments: COD_PROMISE,
          },
        },
      },
    });
    for (const { id, order_id, order } of due) {
      // QUI-1507 — solo bebidas y ya cobrado: en cocina física o híbrida su hoja sale a la hora.
      const paidAhead = order.state === 'finished';
      if ((CLOSED_STATES.has(order.state) && !paidAhead) || order.state === 'draft') continue;
      if (awaitsPayment(order)) continue;
      try {
        if (paidAhead) {
          await this.kitchenFire.sendPendingDeliveryLines(order_id, {
            allowScheduled: true,
            fromServer: true,
          });
        } else await this.scheduledProduction.sendToKitchen(id);
      } catch (error) {
        if (isNothingToSend(error) || this.told.has(id)) continue;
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
    this.logger.warn(`Pedido #${order_id} sin enviar a cocina: ${error instanceof Error ? error.message : error}`);
    const notice = kitchenSendFailedNotice({ id: order_id, order_number }, error);
    await this.notifications.createAndBroadcast(
      store_id,
      notice.type,
      notice.title,
      notice.body,
      notice.data,
    );
  }
}
