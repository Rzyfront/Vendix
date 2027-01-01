import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { STAFF_WHATSAPP_WHERE } from '../domains/store/orders/shared/sale-lane.util';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';
import { syncDenormalizedProductStock } from '../domains/store/inventory/shared/helpers/sync-product-stock.helper';
import {
  lockActiveReservations,
  lockStockLevel,
} from '../domains/store/inventory/shared/helpers/stock-lock.helper';
import { OrderHistoryService } from '../domains/store/orders/order-history/order-history.service';
import { releaseLoyaltyRewardInTx } from '../domains/store/loyalty/rewards/loyalty-reward-claim.util';
import { OrderLineBookingsService } from '../domains/store/reservations/order-line-bookings.service';
import {
  PRODUCTION_SALE_CANCELLED_EVENT,
  requestProductionSaleSync,
} from '../domains/store/production/production-sale-sync';

const TIMEOUT_CANCEL_REASON = 'Pago en línea no completado en 2 horas: cancelación automática';
/**
 * Order-history reason of the bookings released with the order. It does NOT start
 * with `payment_`: a late approval keeps treating this order as not reopenable
 * (`WebhookHandlerService.isReopenableBookingOrder`), exactly as before QUI-1151.
 */
const TIMEOUT_BOOKINGS_RELEASE_REASON = 'pending_payment_timeout';

@Injectable()
export class PaymentTimeoutCleanupJob {
  private readonly logger = new Logger(PaymentTimeoutCleanupJob.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly eventEmitter: EventEmitter2,
    // Plan order-truth-and-invoice-tz (Step 6) — writer único de order_events.
    private readonly orderHistory: OrderHistoryService,
    // QUI-1151: the cancelled order cancels its bookings (same cascade as a manual cancel).
    private readonly orderLineBookings: OrderLineBookingsService,
  ) {}

  /**
   * Every 30 minutes: auto-cancel orders stuck in pending_payment for > 2 hours
   * and release their stock reservations.
   */
  @Cron(CronExpression.EVERY_30_MINUTES)
  async handlePendingPaymentTimeout() {
    this.logger.log('Checking for stale pending_payment orders...');

    try {
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);

      // Find orders in pending_payment state older than 2 hours
      // that have NO succeeded payment.
      // Channel filter: exclude POS (channel != 'pos') — POS orders in
      // pending_payment are a legitimate business state (open tab, store
      // credit, deferred payment) and must NOT be auto-cancelled by this
      // ecommerce-orphan-cleanup job. Using `not: 'pos'` is resilient to
      // future channels (whatsapp, agent, marketplace, ...).
      const staleOrders = await this.prisma.orders.findMany({
        where: {
          state: 'pending_payment',
          channel: { not: 'pos' },
          created_at: { lt: twoHoursAgo },
          payments: {
            none: { state: 'succeeded' },
          },
          // QUI-1160: un pedido de $0 SOLO de servicios (servicio «Sin
          // costo») no tiene pago que esperar: nunca es un checkout
          // abandonado. Sin esto se cancelaba a las 2 h y arrastraba su
          // reserva. PR #1683 P2-4: un pedido de $0 con algún producto
          // (cupón del 100 %) se sigue cancelando y liberando su stock como
          // antes. Misma regla que `isZeroTotalServiceOrder`: alguna línea
          // viva y toda línea viva es un servicio.
          AND: [
            {
              NOT: {
                grand_total: { lte: 0 },
                order_items: {
                  some: { cancelled_at: null },
                  every: {
                    OR: [
                      { cancelled_at: { not: null } },
                      { products: { product_type: 'service' } },
                    ],
                  },
                },
              },
            },
            // QUI-1492: un pedido de $0 por un premio de fidelidad tampoco espera
            // un pago: lo acepta o lo cancela la tienda. Con cualquier otro cupón
            // se sigue cancelando.
            { NOT: { grand_total: { lte: 0 }, loyalty_rewards: { some: {} } } },
            // Datáfono (`voucher`): se paga al recibir o recoger, así que el
            // pago pendiente no es un checkout abandonado. Sin esto la orden
            // se cancelaba a las 2 h, antes de que la tienda la entregara.
            {
              NOT: {
                payments: {
                  some: {
                    state: 'pending',
                    store_payment_method: {
                      system_payment_method: { type: 'voucher' },
                    },
                  },
                },
              },
            },
            // Contra entrega (`ON_DELIVERY`), por la misma razón: se cobra al
            // entregar. «Registrar Pago» también la deja por cobrar en órdenes
            // de WhatsApp o de la tienda en línea, no solo en las del POS.
            {
              NOT: {
                payments: {
                  some: {
                    state: 'pending',
                    store_payment_method: {
                      system_payment_method: { processing_mode: 'ON_DELIVERY' },
                    },
                  },
                },
              },
            },
            // QUI-1406 — Addi: su aviso puede llegar después de las 2 h, y si aprobó
            // otro valor la tienda lo está revisando. Vence en
            // `AddiPaymentsService.expireUnfinished`, que cierra el pago y la orden.
            {
              NOT: {
                payments: {
                  some: {
                    state: 'pending',
                    store_payment_method: {
                      system_payment_method: { type: 'addi' },
                    },
                  },
                },
              },
            },
            // QUI-1488 — «Esperar la confirmación»: la tienda ya cobró esta
            // transferencia y falta verificarla en Pagos. Tampoco se cancela sola
            // si Pagos la rechazó: una persona decide si cobra otra vez o anula.
            {
              NOT: {
                payments: {
                  some: {
                    state: 'pending',
                    gateway_response: { path: ['metadata', 'awaiting_bank'], equals: true },
                  },
                },
              },
            },
            // QUI-1519 — con un pago avisado hay un comprobante por revisar: decide caja.
            ...(['staff', 'diner'] as const).map((source) => ({
              NOT: {
                payments: {
                  some: {
                    state: 'pending' as const,
                    gateway_response: { path: ['reported_payment', 'source'], equals: source },
                  },
                },
              },
            })),
            // QUI-1311: una orden que quedó sin ítems activos no se cierra
            // sola; la tienda decide entre cancelarla y modificarla. Espejo de
            // `isEmptiedOrder`, en positivo: `refunded_qty` nulo haría que un
            // `every` diera por cerrada una línea vigente.
            {
              OR: [
                { order_items: { none: {} } },
                {
                  order_items: {
                    some: {
                      cancelled_at: null,
                      OR: [
                        { refunded_qty: null },
                        { refunded_qty: { lt: this.prisma.order_items.fields.quantity } },
                      ],
                    },
                  },
                },
              ],
            },
            // QUI-1533: el pedido de WhatsApp que registró la tienda espera su pago
            // como cualquier venta de caja: no es un checkout abandonado.
            { NOT: STAFF_WHATSAPP_WHERE },
            // QUI-1543: el pago se acuerda con la tienda por WhatsApp, así que el
            // pedido nace sin fila de `payments`: tampoco es un checkout abandonado.
            { NOT: { channel: 'whatsapp', payments: { none: {} } } },
          ],
          // checkout-whatsapp-location-fallback (Paso 1): órdenes con envío
          // por asignar (`pending_shipping_assignment`) se crean SIN fila de
          // `payments` a propósito — el comprador acordó el pago con la
          // tienda por WhatsApp por fuera del sistema. Sin esta exclusión,
          // este cron las auto-cancelaría a las 2h igual que un checkout
          // abandonado, liberando el stock reservado antes de que la tienda
          // alcance a contactar al comprador. Firma exacta de esas órdenes:
          // delivery_type='other' + shipping_method_id=null (ver
          // checkout.service.ts, runCheckout).
          NOT: {
            delivery_type: 'other',
            shipping_method_id: null,
          },
        },
        select: {
          id: true,
          order_number: true,
          store_id: true,
          coupon_id: true,
          stores: { select: { organization_id: true } },
        },
        take: 50, // Process in batches
      });

      if (staleOrders.length === 0) {
        this.logger.debug('No stale pending_payment orders found');
        return;
      }

      this.logger.log(
        `Found ${staleOrders.length} stale pending_payment orders`,
      );

      for (const order of staleOrders) {
        try {
          await this.cancelStaleOrder(order);
          this.logger.log(
            `Auto-cancelled stale order ${order.order_number} (ID: ${order.id})`,
          );
        } catch (err) {
          this.logger.warn(
            `Failed to cleanup order ${order.id}: ${err.message}`,
          );
        }
      }
    } catch (error) {
      this.logger.error(`Payment timeout cleanup failed: ${error.message}`);
    }
  }

  /**
   * Every hour: cleanup expired stock reservations that weren't released.
   * Enforces the expires_at TTL on stock_reservations.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async handleExpiredReservations() {
    this.logger.log('Cleaning up expired stock reservations...');

    try {
      const now = new Date();

      const expiredReservations = await this.prisma.stock_reservations.findMany(
        {
          where: {
            status: 'active',
            expires_at: { lt: now },
          },
          take: 100,
        },
      );

      if (expiredReservations.length === 0) {
        this.logger.debug('No expired reservations found');
        return;
      }

      this.logger.log(
        `Found ${expiredReservations.length} expired reservations`,
      );

      let expiredCount = 0;

      for (const reservation of expiredReservations) {
        try {
          await this.expireReservation(reservation);
          expiredCount++;
        } catch (err) {
          this.logger.warn(
            `Failed to expire reservation ${reservation.id}: ${err.message}`,
          );
        }
      }

      this.logger.log(`Expired ${expiredCount} reservations`);

      // Emit event for expired reservations
      if (expiredCount > 0) {
        this.eventEmitter.emit('reservations.expired', {
          count: expiredCount,
          reservationIds: expiredReservations.map((r) => r.id),
          timestamp: now,
        });
      }
    } catch (error) {
      this.logger.error(`Expired reservation cleanup failed: ${error.message}`);
    }
  }

  /**
   * Cancel a stale order within a transaction:
   * 1. Release active stock reservations and restore stock levels
   * 2. Cancel the order, and give its loyalty reward back (QUI-1492)
   * 3. Cancel its bookings: station/professional allocations and plan seats go
   *    back (QUI-1151); a booking with a deposit is kept, its allocation released
   * 4. Cancel any pending payments
   */
  private async cancelStaleOrder(order: {
    id: number;
    order_number: string;
    store_id: number;
    coupon_id?: number | null;
    stores?: { organization_id: number | null } | null;
  }) {
    await this.prisma.$transaction(async (tx) => {
      // Find active reservations for this order. QUI-1365: locked, like each
      // balance below, so a simultaneous delivery is never overwritten.
      await lockActiveReservations(tx, 'order', order.id);
      const reservations = await tx.stock_reservations.findMany({
        where: {
          reserved_for_type: 'order',
          reserved_for_id: order.id,
          status: 'active',
        },
      });

      // Release each reservation and restore stock
      for (const reservation of reservations) {
        await tx.stock_reservations.update({
          where: { id: reservation.id },
          data: { status: 'cancelled', updated_at: new Date() },
        });

        await lockStockLevel(tx, reservation);
        const stockLevel = await tx.stock_levels.findFirst({
          where: {
            product_id: reservation.product_id,
            product_variant_id: reservation.product_variant_id ?? null,
            location_id: reservation.location_id,
          },
        });

        if (stockLevel) {
          await tx.stock_levels.update({
            where: { id: stockLevel.id },
            data: {
              quantity_reserved: Math.max(
                0,
                stockLevel.quantity_reserved - reservation.quantity,
              ),
              quantity_available:
                stockLevel.quantity_available + reservation.quantity,
              last_updated: new Date(),
            },
          });

          // Sin esto, `products.stock_quantity` seguía deprimido por una reserva
          // que ya no existe y el catálogo mostraba AGOTADO un producto con
          // existencias. Es el mismo helper que usa `StockLevelManager`.
          await syncDenormalizedProductStock(
            tx,
            reservation.product_id,
            reservation.product_variant_id ?? null,
          );
        }
      }

      // Cancel the order
      await tx.orders.update({
        where: { id: order.id },
        data: {
          state: 'cancelled',
          internal_notes: TIMEOUT_CANCEL_REASON,
          updated_at: new Date(),
        },
      });

      if (order.coupon_id != null) await releaseLoyaltyRewardInTx(tx, { order_id: order.id });

      // Plan order-truth-and-invoice-tz (Step 6) — job en background, sin
      // actor HTTP: source explícito 'job'. `fromState` es literal porque el
      // query de `staleOrders` ya filtró `state: 'pending_payment'`.
      await this.orderHistory.record(tx, {
        orderId: order.id,
        storeId: order.store_id,
        organizationId: order.stores?.organization_id ?? undefined,
        type: 'state_changed',
        fromState: 'pending_payment',
        toState: 'cancelled',
        source: 'job',
      });

      // QUI-1151: an ecommerce order abandoned at checkout no longer leaves its
      // bookings occupying the agenda (professional, station, plan seats). Same
      // cascade and note as a manual cancel; a booking with a deposit is kept.
      const bookingOutcome = await this.orderLineBookings.cancelOrderBookings(tx, {
        storeId: order.store_id,
        orderId: order.id,
        skipWithDeposit: true,
        cancelReason: TIMEOUT_CANCEL_REASON,
        orderNumber: order.order_number,
      });
      if (bookingOutcome.cancelled.length > 0) {
        await this.orderHistory.record(tx, {
          orderId: order.id,
          storeId: order.store_id,
          organizationId: order.stores?.organization_id ?? undefined,
          type: 'bookings_auto_released',
          source: 'job',
          payload: { booking_ids: bookingOutcome.cancelled, reason: TIMEOUT_BOOKINGS_RELEASE_REASON },
        });
      }

      // Cancel any pending payments
      await tx.payments.updateMany({
        where: {
          order_id: order.id,
          state: 'pending',
        },
        data: {
          state: 'cancelled',
          updated_at: new Date(),
        },
      });
    });

    // QUI-995: the sale's production orders follow it. After the commit and
    // best-effort (a failure never undoes the cancellation). `release`: the
    // reservations were already returned above, nothing is written off.
    await requestProductionSaleSync(
      this.eventEmitter as any,
      this.logger,
      {
        order_id: order.id,
        store_id: order.store_id,
        disposition: 'release',
        reason: TIMEOUT_CANCEL_REASON,
      },
      PRODUCTION_SALE_CANCELLED_EVENT,
    );
  }

  /**
   * Expire a single reservation and restore its stock level within a transaction.
   * Mirrors the pattern from InventoryIntegrationService.cleanupExpiredReservations.
   */
  private async expireReservation(reservation: {
    id: number;
    product_id: number;
    product_variant_id: number | null;
    location_id: number;
    quantity: number;
  }) {
    await this.prisma.$transaction(async (tx) => {
      // QUI-1365: the list was read before this transaction; a reservation
      // delivered or cancelled meanwhile must not give its units back again.
      const claimed = await tx.stock_reservations.updateMany({
        where: { id: reservation.id, status: 'active' },
        data: { status: 'expired', updated_at: new Date() },
      });
      if (claimed.count === 0) return;

      await lockStockLevel(tx, reservation);
      const stockLevel = await tx.stock_levels.findFirst({
        where: {
          product_id: reservation.product_id,
          product_variant_id: reservation.product_variant_id ?? null,
          location_id: reservation.location_id,
        },
      });

      if (stockLevel) {
        await tx.stock_levels.update({
          where: { id: stockLevel.id },
          data: {
            quantity_reserved: Math.max(
              0,
              stockLevel.quantity_reserved - reservation.quantity,
            ),
            quantity_available:
              stockLevel.quantity_available + reservation.quantity,
            last_updated: new Date(),
          },
        });

        // Igual que arriba: el denormalizado tiene que quedar en línea con
        // `stock_levels` o el catálogo miente.
        await syncDenormalizedProductStock(
          tx,
          reservation.product_id,
          reservation.product_variant_id ?? null,
        );
      }
    });
  }
}
