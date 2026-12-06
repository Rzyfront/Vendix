import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Cron, CronExpression } from '@nestjs/schedule';
import { booking_status_enum } from '@prisma/client';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { ServiceAllocationCoordinator } from '../service-allocation-coordinator.service';
import { OrderHistoryService } from '../../orders/order-history/order-history.service';
import { releasePlanSeatsForBookingInTx } from './service-plan-seats.util';
import { isPlanSale } from './service-plan-pricing.util';

/** Minutes an online plan booking without station may stay unpaid before its seats are released. */
export const ABANDONED_PLAN_BOOKING_MINUTES = 30;

const BATCH_SIZE = 100;
const SETTLED_PAYMENT_STATES = ['succeeded', 'captured', 'authorized'] as const;
const OPEN_ORDER_STATES = ['created', 'pending_payment', 'draft'] as const;

/**
 * Gives back the seats of online plan bookings (no station) the customer abandoned:
 * still `pending` after 30 minutes, with no settled payment. Excluded on purpose:
 * bookings with an open payment request (the prepay hold job owns them) and orders
 * with an offline payment pending (cash on delivery is a valid commitment).
 * Orders and payments are never touched here; the release is written to the
 * order history (`bookings_auto_released`) so a late payment can recover it.
 */
@Injectable()
export class AbandonedPlanBookingJob {
  private readonly logger = new Logger(AbandonedPlanBookingJob.name);
  private isRunning = false;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly allocationCoordinator: ServiceAllocationCoordinator,
    private readonly eventEmitter: EventEmitter2,
    private readonly storeContextRunner: StoreContextRunner,
    private readonly orderHistory: OrderHistoryService,
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async release(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    try {
      const stores = await this.prisma.stores.findMany({ where: { is_active: true }, select: { id: true } });
      for (const store of stores) {
        try {
          const released = await this.storeContextRunner.runInStoreContext(store.id, () => this.releaseStore());
          if (released) this.logger.log(`Store ${store.id}: ${released} abandoned plan booking(s) released`);
        } catch (err: unknown) {
          this.logger.error(`Abandoned plan bookings of store ${store.id} failed: ${err instanceof Error ? err.message : err}`);
        }
      }
    } finally {
      this.isRunning = false;
    }
  }

  /** Releases the abandoned plan bookings of the current store context; returns how many were cancelled. */
  async releaseStore(now = new Date()): Promise<number> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return 0;
    const cutoff = new Date(now.getTime() - ABANDONED_PLAN_BOOKING_MINUTES * 60_000);
    const rows = await this.prisma.bookings.findMany({
      where: {
        store_id: storeId,
        status: booking_status_enum.pending,
        channel: 'ecommerce',
        created_at: { lte: cutoff },
        product: { service_pricing_type: 'package', requires_booking: true, requires_station: false },
        OR: [
          { order_id: null },
          {
            order: {
              state: { in: [...OPEN_ORDER_STATES] },
              // QUI-1160: a $0 order («Sin costo» plan) has nothing to pay, so it
              // is never abandoned; the store closes it with the full process.
              grand_total: { gt: 0 },
              payments: {
                // Only an order that started a payment can be abandoned: a WhatsApp
                // checkout without assigned shipping has no payment row (paid outside).
                some: {},
                none: {
                  OR: [
                    { state: { in: [...SETTLED_PAYMENT_STATES] } },
                    // Offline commitment (cash on delivery, pay at store): not abandoned.
                    {
                      state: 'pending',
                      gateway_reference: null,
                      store_payment_method: { system_payment_method: { processing_mode: { not: 'ONLINE' } } },
                    },
                    // Bank transfer / voucher are seeded as ONLINE but paid outside a
                    // gateway: a pending one (or any with its receipt) is under review.
                    { state: 'pending', receipt_s3_key: { not: null } },
                    {
                      state: 'pending',
                      store_payment_method: { system_payment_method: { type: { in: ['bank_transfer', 'voucher'] } } },
                    },
                  ],
                },
              },
            },
          },
        ],
      },
      select: {
        id: true,
        order_id: true,
        product: { select: { service_pricing_type: true, requires_booking: true, requires_station: true, rental_pricing_mode: true } },
        product_variants: { select: { service_pricing_type: true } },
      },
      orderBy: { created_at: 'asc' },
      take: BATCH_SIZE,
    });
    if (rows.length === 0) return 0;

    const openRequests = await this.prisma.payment_requests.findMany({
      where: { purpose: { in: rows.map((r) => `service_rental:${r.id}`) }, status: 'pending' },
      select: { purpose: true },
    });
    const held = new Set(openRequests.map((r) => r.purpose));

    let released = 0;
    for (const row of rows) {
      if (held.has(`service_rental:${row.id}`)) continue;
      if (!isPlanSale(row.product, row.product_variants)) continue;
      try {
        const cancelled = await this.prisma.$transaction(async (tx) => {
          const claim = await tx.bookings.updateMany({
            where: { id: row.id, store_id: storeId, status: booking_status_enum.pending, created_at: { lte: cutoff } },
            data: { status: booking_status_enum.cancelled, expires_at: null, updated_at: now },
          });
          if (claim.count === 1) {
            await this.allocationCoordinator.releaseBooking(tx, storeId, row.id, 'expired');
            await releasePlanSeatsForBookingInTx(tx, row.id);
            // Only bookings released here (or by an automatic order cancel)
            // come back with a late payment («El pago gana siempre»).
            if (row.order_id != null) {
              await this.orderHistory.record(tx, {
                orderId: row.order_id,
                storeId,
                type: 'bookings_auto_released',
                source: 'job',
                payload: { booking_ids: [row.id], reason: 'abandoned_plan_booking' },
              });
            }
          }
          return claim.count === 1;
        });
        if (!cancelled) continue;
        released += 1;
        if (row.order_id != null) {
          this.logger.warn(`Booking ${row.id} released; its unpaid order ${row.order_id} was left as is`);
        }
        this.eventEmitter.emit('booking.abandoned_released', { store_id: storeId, booking_id: row.id });
      } catch (err: unknown) {
        this.logger.error(`Abandoned plan booking ${row.id} not released: ${err instanceof Error ? err.message : err}`);
      }
    }
    return released;
  }
}
