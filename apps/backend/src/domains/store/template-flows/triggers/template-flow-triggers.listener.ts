import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type Redis from 'ioredis';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { REDIS_CLIENT } from '../../../../common/redis/redis.module';
import { CustomerFlowSenderService } from '../customer-flow-sender.service';
import { OrderTemplateEvent } from '../template-flows.types';
import { PRODUCT_TEMPLATES_FLOW } from '../../notifications/flows/notification-flow-catalog';
import { NotificationFlowPolicyService } from '../../notifications/flows/notification-flow-policy.service';

const IDEMPOTENCY_TTL_SECONDS = 30 * 24 * 60 * 60;
const SKIP_SOURCES = new Set(['kitchen_bridge']);

/** Customer flow (QUI-1196 catalog) of each order event template. */
const ORDER_EVENT_FLOW: Record<OrderTemplateEvent, string> = {
  created: 'order_created',
  paid: 'order_paid',
  shipped: 'order_shipped',
  delivered: 'order_delivered',
  cancelled: 'order_cancelled',
  refunded: 'order_refunded',
};

/** Customer message a pickup order gets when it reaches `shipped` (`CustomerNoticesListener`). */
const PICKUP_READY_FLOW = 'order_ready_for_pickup';

interface OrderRef {
  store_id: number;
  order_id: number;
}

/**
 * QUI-1131 · Triggers of the templates assigned to business flows.
 *
 * - Order events (created, paid, shipped, delivered, cancelled, refunded) send
 *   the template assigned to `order_event:<event>` through the customer flow
 *   of the event (QUI-1196: a flow switched off by the store sends nothing).
 * - When an order becomes paid, every distinct product/service of the order
 *   sends the template assigned to `product:<product_id>` ("al adquirirlo").
 *
 * Without an ENABLED assignment nothing is sent: the platform keeps behaving as
 * before. (There is no current customer email for these order events: the
 * notifications listener only creates in-app/push notifications and
 * `PaymentConfirmedEmailJob` is not registered, so nothing is replaced.)
 *
 * Idempotency without a new table: `SET key 1 NX EX 30d` on Redis, key
 * `tpl-flow:<store>:<order>:<event>` (and `...:product:<product>`), so the same
 * (order, event) sends at most once even when `order.paid` and
 * `payment.received` both fire or an emit is retried. If Redis is unavailable
 * the claim falls back to an in-process Set (per instance, lost on restart).
 * The listener never throws and never blocks the emitter (`async: true`).
 */
@Injectable()
export class TemplateFlowTriggersListener {
  private readonly logger = new Logger(TemplateFlowTriggersListener.name);
  private readonly localClaims = new Set<string>();

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly customerFlows: CustomerFlowSenderService,
    private readonly flowPolicy: NotificationFlowPolicyService,
    @Optional() @Inject(REDIS_CLIENT) private readonly redis?: Redis,
  ) {}

  @OnEvent('order.created', { async: true })
  async onOrderCreated(event: OrderRef): Promise<void> {
    await this.safely('created', async () => {
      await this.sendOrderEvent(event, 'created');
      // Orders created already paid (POS) acquire their products right away.
      const order = await this.loadOrder(event);
      if (order && this.isFullyPaid(order)) await this.handlePaid(event);
    });
  }

  @OnEvent('order.paid', { async: true })
  async onOrderPaid(event: OrderRef): Promise<void> {
    await this.safely('paid', () => this.handlePaid(event));
  }

  /** Ecommerce/webhook payments emit `payment.received` instead of `order.paid`. */
  @OnEvent('payment.received', { async: true })
  async onPaymentReceived(event: OrderRef): Promise<void> {
    // El recaudo de una planilla viaja sin `order_id` a propósito.
    if (!event?.order_id) return;
    await this.safely('paid', async () => {
      const order = await this.loadOrder(event);
      if (order && this.isFullyPaid(order)) await this.handlePaid(event);
    });
  }

  @OnEvent('order.shipped', { async: true })
  async onOrderShipped(event: OrderRef): Promise<void> {
    await this.safely('shipped', () => this.sendOrderEvent(event, 'shipped'));
  }

  @OnEvent('order.status_changed', { async: true })
  async onOrderStatusChanged(
    event: OrderRef & { old_state?: string; new_state?: string; source?: string },
  ): Promise<void> {
    if (!event?.new_state || event.old_state === event.new_state) return;
    if (event.source && SKIP_SOURCES.has(event.source)) return;
    const mapped: Record<string, OrderTemplateEvent> = {
      shipped: 'shipped',
      delivered: 'delivered',
      cancelled: 'cancelled',
      refunded: 'refunded',
    };
    const name = mapped[event.new_state];
    if (!name) return;
    await this.safely(name, () => this.sendOrderEvent(event, name));
  }

  private async handlePaid(event: OrderRef): Promise<void> {
    await this.sendOrderEvent(event, 'paid');
    await this.sendProducts(event);
  }

  private async sendOrderEvent(event: OrderRef, name: OrderTemplateEvent): Promise<void> {
    if (!event?.store_id || !event?.order_id) return;
    if (!(await this.hasEnabled(event.store_id, 'order_event', name))) return;
    const order = await this.loadOrder(event);
    if (!order) return;
    if (name === 'shipped' && (await this.pickupReadyReplaces(event.store_id, order))) return;
    if (!(await this.claim(`tpl-flow:${event.store_id}:${event.order_id}:${name}`))) return;
    // No default email exists for order events: only their templates go out.
    await this.customerFlows.send({
      storeId: event.store_id,
      flow_key: ORDER_EVENT_FLOW[name],
      recipient: this.recipient(order),
      context: {
        order_id: event.order_id,
        customer_id: order.customer_id,
        booking_id: order.bookings?.[0]?.id ?? null,
      },
    });
  }

  private async sendProducts(event: OrderRef): Promise<void> {
    const order = await this.loadOrder(event);
    if (!order) return;
    const productIds = [
      ...new Set(
        order.order_items
          .map((item) => item.product_id)
          .filter((id): id is number => typeof id === 'number'),
      ),
    ];
    for (const productId of productIds) {
      if (!(await this.hasEnabled(event.store_id, 'product', String(productId)))) continue;
      const key = `tpl-flow:${event.store_id}:${event.order_id}:product:${productId}`;
      if (!(await this.claim(key))) continue;
      // Through the flow «Producto o servicio adquirido»: the store can
      // switch it, its email or its WhatsApp off, and WhatsApp is checked.
      await this.customerFlows.send({
        storeId: event.store_id,
        flow_key: PRODUCT_TEMPLATES_FLOW.key,
        product_id: productId,
        recipient: this.recipient(order),
        context: {
          order_id: event.order_id,
          product_id: productId,
          customer_id: order.customer_id,
          booking_id: order.bookings?.find((b) => b.product_id === productId)?.id ?? null,
        },
      });
    }
  }

  private recipient(order: LoadedOrder) {
    return { customer_id: order.customer_id, email: order.contact_email };
  }

  private isFullyPaid(order: LoadedOrder): boolean {
    return Number(order.total_paid) > 0 && Number(order.remaining_balance) <= 0;
  }

  /**
   * A pickup order reaches `shipped` when the team marks it «Listo para
   * recoger». If the store turned that message on, it replaces «Pedido
   * enviado» for the order, so the customer never gets both (S8.2). With it
   * off (every store until it chooses) nothing changes.
   */
  private async pickupReadyReplaces(storeId: number, order: LoadedOrder): Promise<boolean> {
    const pickup = order.delivery_type === 'pickup' || order.shipping_method?.type === 'pickup';
    if (!pickup) return false;
    try {
      return (await this.flowPolicy.resolveFlow(storeId, PICKUP_READY_FLOW)).enabled;
    } catch (error) {
      this.logger.warn(
        `Flow ${PICKUP_READY_FLOW} of store ${storeId} unresolved; «Pedido enviado» goes out: ${(error as Error)?.message}`,
      );
      return false;
    }
  }

  private loadOrder(event: OrderRef): Promise<LoadedOrder | null> {
    return this.prisma.orders.findFirst({
      where: { id: event.order_id, store_id: event.store_id },
      select: {
        customer_id: true,
        contact_email: true,
        total_paid: true,
        remaining_balance: true,
        delivery_type: true,
        shipping_method: { select: { type: true } },
        order_items: { select: { product_id: true } },
        // QUI-1131: an order that booked a service fills `booking.*` too.
        bookings: {
          where: { store_id: event.store_id },
          select: { id: true, product_id: true },
          orderBy: { id: 'asc' },
        },
      },
    }) as Promise<LoadedOrder | null>;
  }

  /**
   * Cheap pre-check so stores without assignments never write idempotency
   * keys (the dispatcher re-validates the template before sending).
   */
  private async hasEnabled(
    storeId: number,
    scope: 'order_event' | 'product',
    scopeRef: string,
  ): Promise<boolean> {
    const count = await this.prisma.template_assignments.count({
      where: { store_id: storeId, scope, scope_ref: scopeRef, enabled: true },
    });
    return count > 0;
  }

  /** Atomically claims a key; false when someone already did (send at most once). */
  private async claim(key: string): Promise<boolean> {
    if (this.redis) {
      try {
        const res = await this.redis.set(key, '1', 'EX', IDEMPOTENCY_TTL_SECONDS, 'NX');
        return res === 'OK';
      } catch (error) {
        this.logger.warn(`Redis claim failed (${key}), using local fallback: ${(error as Error).message}`);
      }
    }
    if (this.localClaims.has(key)) return false;
    this.localClaims.add(key);
    return true;
  }

  private async safely(label: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.logger.error(`Template trigger (${label}) failed: ${(error as Error)?.message ?? error}`);
    }
  }
}

interface LoadedOrder {
  customer_id: number | null;
  contact_email: string | null;
  total_paid: unknown;
  remaining_balance: unknown;
  delivery_type?: string | null;
  shipping_method?: { type: string | null } | null;
  order_items: { product_id: number | null }[];
  /** Bookings of the same store tied to the order (service sales). */
  bookings?: { id: number; product_id: number | null }[];
}
