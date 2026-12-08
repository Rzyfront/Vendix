import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type Redis from 'ioredis';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { REDIS_CLIENT } from '../../../../common/redis/redis.module';
import { CustomerFlowSenderService } from '../customer-flow-sender.service';
import { PRODUCT_TEMPLATES_FLOW } from '../../notifications/flows/notification-flow-catalog';

const IDEMPOTENCY_TTL_SECONDS = 30 * 24 * 60 * 60;

/**
 * QUI-1132 · "Service acquired" for bookings that have no order behind them
 * (booked and confirmed from the agenda or by the confirmation link). It sends
 * the template assigned to `product:<service id>`, like
 * `TemplateFlowTriggersListener` does when an order with that service is paid.
 *
 * A booking tied to an order is skipped: the order's payment already sends
 * it, so the customer never gets the same message twice. At most once per
 * booking (`SET NX` on Redis, in-process fallback), never throws, never
 * blocks the emitter.
 */
@Injectable()
export class TemplateFlowBookingListener {
  private readonly logger = new Logger(TemplateFlowBookingListener.name);
  private readonly localClaims = new Set<string>();

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly customerFlows: CustomerFlowSenderService,
    @Optional() @Inject(REDIS_CLIENT) private readonly redis?: Redis,
  ) {}

  @OnEvent('booking.confirmed', { async: true })
  async onBookingConfirmed(event: { store_id?: number; booking_id?: number }): Promise<void> {
    try {
      if (!event?.store_id || !event?.booking_id) return;
      const storeId = event.store_id;
      const booking = await this.prisma.bookings.findFirst({
        where: { id: event.booking_id, store_id: storeId },
        select: { product_id: true, customer_id: true, order_id: true },
      });
      if (!booking?.product_id || booking.order_id) return;
      const enabled = await this.prisma.template_assignments.count({
        where: {
          store_id: storeId,
          scope: 'product',
          scope_ref: String(booking.product_id),
          enabled: true,
        },
      });
      if (!enabled) return;
      if (!(await this.claim(`tpl-flow:${storeId}:booking:${event.booking_id}`))) return;
      // Through the flow «Producto o servicio adquirido» (r5 H1).
      await this.customerFlows.send({
        storeId,
        flow_key: PRODUCT_TEMPLATES_FLOW.key,
        product_id: booking.product_id,
        recipient: { customer_id: booking.customer_id },
        context: {
          booking_id: event.booking_id,
          product_id: booking.product_id,
          customer_id: booking.customer_id,
          extra: { product: { quantity: '1' } },
        },
      });
    } catch (error) {
      this.logger.error(
        `Template trigger (booking.confirmed) failed: ${(error as Error)?.message ?? error}`,
      );
    }
  }

  private async claim(key: string): Promise<boolean> {
    if (this.redis) {
      try {
        return (await this.redis.set(key, '1', 'EX', IDEMPOTENCY_TTL_SECONDS, 'NX')) === 'OK';
      } catch (error) {
        this.logger.warn(`Redis claim failed (${key}), using local fallback: ${(error as Error).message}`);
      }
    }
    if (this.localClaims.has(key)) return false;
    this.localClaims.add(key);
    return true;
  }
}
