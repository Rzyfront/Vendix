import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';
import { announcedNoticeKeys, noticeKey } from './flow-notice-dedupe';
import { NotificationsService } from '../domains/store/notifications/notifications.service';
import {
  type EffectiveNotificationFlow,
  NotificationFlowPolicyService,
} from '../domains/store/notifications/flows/notification-flow-policy.service';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Days ahead of the period end in which the renewal is announced. */
export const RENEWAL_UPCOMING_DAYS = 3;
const PAGE_SIZE = 200;
const MAX_PAGES = 50;
const FLOW_KEY = 'subscription_renewal_upcoming';

/**
 * Daily cron (09:30 UTC): one `subscription_renewal_upcoming` notice per
 * active store subscription whose current period ends within three days.
 *
 * Dedupe per (subscription, period end): the bell row of the notice is the
 * marker, and the stable `dedupe_key` keeps the e-mail to one per person when
 * the bell is off. The next period has another end date, so it is announced
 * again. The flow is off by default: it is resolved once per store and page
 * and passed on, and what was already announced is read with one query per
 * page.
 */
@Injectable()
export class SubscriptionRenewalUpcomingJob {
  private readonly logger = new Logger(SubscriptionRenewalUpcomingJob.name);
  private isRunning = false;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly notifications: NotificationsService,
    private readonly flow_policy: NotificationFlowPolicyService,
  ) {}

  @Cron('30 9 * * *')
  async handleRenewalUpcoming(): Promise<void> {
    if (this.isRunning) {
      this.logger.warn('SubscriptionRenewalUpcomingJob already running, skipping');
      return;
    }
    this.isRunning = true;
    try {
      const notified = await this.run(new Date());
      this.logger.log(`SUBSCRIPTION_RENEWAL_UPCOMING_BATCH notified=${notified}`);
    } catch (err: any) {
      this.logger.error(`Subscription renewal notifier failed: ${err?.message ?? err}`, err?.stack);
    } finally {
      this.isRunning = false;
    }
  }

  /** Returns how many notices were emitted. Visible for tests. */
  async run(now: Date): Promise<number> {
    const client = this.prisma.withoutScope();
    const until = new Date(now.getTime() + RENEWAL_UPCOMING_DAYS * DAY_MS);
    let notified = 0;
    let after: number | undefined;
    // The flow starts off: only the stores that turned it on are read, so
    // the flow is never resolved once per subscription of every store.
    const stores = await this.flow_policy.storesWithFlowsOn([FLOW_KEY]);
    if (stores?.length === 0) return 0;

    for (let page = 0; page < MAX_PAGES; page++) {
      const subs = await client.store_subscriptions.findMany({
        where: {
          state: 'active',
          current_period_end: { gte: now, lte: until },
          ...(stores && { store_id: { in: stores } }),
        },
        select: {
          id: true,
          store_id: true,
          current_period_end: true,
          plan: { select: { name: true } },
        },
        orderBy: { id: 'asc' },
        take: PAGE_SIZE,
        ...(after !== undefined && { cursor: { id: after }, skip: 1 }),
      });

      // One lookup per page of what was already announced: a notice for a
      // period is created at most RENEWAL_UPCOMING_DAYS before its end.
      const flowOf = new Map<number, EffectiveNotificationFlow | null>();
      for (const store_id of new Set(subs.map((sub) => sub.store_id))) {
        let flow: EffectiveNotificationFlow | null = null;
        try {
          const resolved = await this.flow_policy.resolveFlow(store_id, FLOW_KEY);
          flow = resolved.enabled ? resolved : null;
        } catch (err: any) {
          this.logger.error(`Flow ${FLOW_KEY} of store ${store_id} not resolved: ${err?.message ?? err}`);
        }
        flowOf.set(store_id, flow);
      }
      const ends = subs.flatMap((sub) => (sub.current_period_end ? [sub.current_period_end.getTime()] : []));
      const announced = ends.length
        ? await announcedNoticeKeys(
            client,
            FLOW_KEY,
            [...flowOf].filter(([, flow]) => flow).map(([store_id]) => store_id),
            new Date(Math.min(...ends) - (RENEWAL_UPCOMING_DAYS + 1) * DAY_MS),
            'subscription_id',
            'period_end',
          )
        : new Set<string>();

      for (const sub of subs) {
        try {
          if (!sub.current_period_end) continue;
          const flow = flowOf.get(sub.store_id);
          if (!flow) continue;

          const period_end = sub.current_period_end.toISOString();
          if (announced.has(noticeKey(sub.store_id, sub.id, period_end))) continue;

          const plan = sub.plan?.name ? ` del plan ${sub.plan.name}` : '';
          const result = await this.notifications.createAndBroadcast(
            sub.store_id,
            FLOW_KEY,
            'Renovación próxima de la suscripción',
            `El periodo de tu suscripción a Vendix${plan} termina el ${period_end.slice(0, 10)}.`,
            {
              subscription_id: sub.id,
              period_end,
              route: '/admin/subscription',
            } as Prisma.InputJsonValue,
            { dedupe_key: `${FLOW_KEY}:${sub.id}:${period_end.slice(0, 10)}`, flow },
          );
          if (result) notified++;
        } catch (err: any) {
          this.logger.error(
            `Renewal notice failed for subscription ${sub.id}: ${err?.message ?? err}`,
            err?.stack,
          );
        }
      }

      if (subs.length < PAGE_SIZE) break;
      after = subs[subs.length - 1].id;
    }
    return notified;
  }
}
