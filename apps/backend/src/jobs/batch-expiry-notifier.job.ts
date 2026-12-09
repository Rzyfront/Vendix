import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { notification_type_enum, Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';
import { NotificationsService } from '../domains/store/notifications/notifications.service';
import {
  EffectiveNotificationFlow,
  NotificationFlowPolicyService,
} from '../domains/store/notifications/flows/notification-flow-policy.service';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Days ahead of the expiration date in which a batch is announced. */
export const BATCH_EXPIRING_DAYS = 30;
const PAGE_SIZE = 500;
const MAX_PAGES = 40;
const FLOW_KEY = 'batch_expiring';

/**
 * Daily cron (06:30 UTC): one `batch_expiring` notice per inventory batch that
 * still holds units and expires within the next 30 days. The flow is off by
 * default, so the job resolves it once per store and skips the stores that
 * have it off instead of reading every batch's flow again.
 *
 * Dedupe per (batch, expiration date): the bell row of the notice is the
 * marker, and the stable `dedupe_key` keeps the e-mail to one per person when
 * the bell is off. Moving the expiration date announces the batch again.
 */
@Injectable()
export class BatchExpiryNotifierJob {
  private readonly logger = new Logger(BatchExpiryNotifierJob.name);
  private isRunning = false;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly notifications: NotificationsService,
    private readonly flow_policy: NotificationFlowPolicyService,
  ) {}

  @Cron('30 6 * * *')
  async handleBatchExpiry(): Promise<void> {
    if (this.isRunning) {
      this.logger.warn('BatchExpiryNotifierJob already running, skipping');
      return;
    }
    this.isRunning = true;
    try {
      const notified = await this.run(new Date());
      this.logger.log(`BATCH_EXPIRY_BATCH notified=${notified}`);
    } catch (err: any) {
      this.logger.error(`Batch expiry notifier failed: ${err?.message ?? err}`, err?.stack);
    } finally {
      this.isRunning = false;
    }
  }

  /** Returns how many notices were emitted. Visible for tests. */
  async run(now: Date): Promise<number> {
    const client = this.prisma.withoutScope();
    const flows = new Map<number, EffectiveNotificationFlow | null>();
    const until = new Date(now.getTime() + BATCH_EXPIRING_DAYS * DAY_MS);
    let notified = 0;
    let after: number | undefined;
    // The flow starts off: only the stores that turned it on are read, so the
    // page limit is never spent on stores that announce nothing.
    const stores = await this.flow_policy.storesWithFlowsOn([FLOW_KEY]);
    if (stores?.length === 0) return 0;

    for (let page = 0; page < MAX_PAGES; page++) {
      const batches = await client.inventory_batches.findMany({
        where: {
          expiration_date: { gte: now, lte: until },
          quantity: { gt: 0 },
          ...(stores && { products: { store_id: { in: stores } } }),
        },
        select: {
          id: true,
          batch_number: true,
          quantity: true,
          quantity_used: true,
          expiration_date: true,
          product_id: true,
          product_variant_id: true,
          location_id: true,
          products: { select: { name: true, store_id: true } },
        },
        orderBy: { id: 'asc' },
        take: PAGE_SIZE,
        ...(after !== undefined && { cursor: { id: after }, skip: 1 }),
      });

      for (const batch of batches) {
        try {
          const store_id = batch.products?.store_id;
          if (!store_id || !batch.expiration_date) continue;
          // A batch used up entirely keeps `quantity` but has nothing left to
          // expire (same rule as `org-batches.service`): no notice.
          const units = batch.quantity - (batch.quantity_used ?? 0);
          if (units <= 0) continue;
          const flow = await this.flowOf(flows, store_id);
          if (!flow) continue;

          const expiration = batch.expiration_date.toISOString();
          const existing = await client.notifications.findFirst({
            where: {
              store_id,
              type: FLOW_KEY as notification_type_enum,
              AND: [
                { data: { path: ['batch_id'], equals: batch.id } },
                { data: { path: ['expiration_date'], equals: expiration } },
              ],
            },
            select: { id: true },
          });
          if (existing) continue;

          const result = await this.notifications.createAndBroadcast(
            store_id,
            FLOW_KEY,
            'Lote por vencer',
            `El lote ${batch.batch_number} de ${batch.products?.name ?? 'un producto'} vence el ${expiration.slice(0, 10)} y conserva ${units} unidades.`,
            {
              batch_id: batch.id,
              batch_number: batch.batch_number,
              product_id: batch.product_id,
              variant_id: batch.product_variant_id,
              location_id: batch.location_id,
              expiration_date: expiration,
              quantity: units,
              route: '/admin/inventory',
            } as Prisma.InputJsonValue,
            { dedupe_key: `${FLOW_KEY}:${batch.id}:${expiration}`, flow },
          );
          if (result) notified++;
        } catch (err: any) {
          this.logger.error(
            `Batch expiring notice failed for batch ${batch.id}: ${err?.message ?? err}`,
            err?.stack,
          );
        }
      }

      if (batches.length < PAGE_SIZE) break;
      after = batches[batches.length - 1].id;
    }
    return notified;
  }

  /** The flow of a store, read once per run; `null` when it would send nothing there. */
  private async flowOf(
    cache: Map<number, EffectiveNotificationFlow | null>,
    store_id: number,
  ): Promise<EffectiveNotificationFlow | null> {
    if (cache.has(store_id)) return cache.get(store_id) ?? null;
    let flow: EffectiveNotificationFlow | null = null;
    try {
      const resolved = await this.flow_policy.resolveFlow(store_id, FLOW_KEY);
      // Without bell nor email there is nothing to send: skip the dedupe lookups too.
      flow = resolved.enabled && (resolved.in_app || resolved.hub_email) ? resolved : null;
    } catch (err: any) {
      this.logger.warn(`Flow ${FLOW_KEY} of store ${store_id} not resolved: ${err?.message ?? err}`);
    }
    cache.set(store_id, flow);
    return flow;
  }
}
