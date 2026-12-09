import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, membership_status_enum } from '@prisma/client';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';
import { NotificationsService } from '../domains/store/notifications/notifications.service';
import { MEMBERSHIP_EXPIRING_DAYS_PARAM } from '../domains/store/notifications/flows/notification-flow-catalog';
import {
  NotificationFlowPolicyService,
  notificationFlowParamValue,
  type EffectiveNotificationFlow,
} from '../domains/store/notifications/flows/notification-flow-policy.service';

const DAY_MS = 24 * 60 * 60 * 1000;

/** What a store wants from one pass: its staff notice and its customer message. */
interface StoreFlows {
  /** Resolved staff flow; `null` = could not be read (the hub decides, as before). */
  staff: EffectiveNotificationFlow | null;
  staffOn: boolean;
  customerOn: boolean;
}

/** Most memberships one run notifies, as before QUI-1196. */
const EXPIRING_BATCH_SIZE = 500;
/**
 * Pages read per run: with windows up to 30 days a batch of 500 could
 * hold the same memberships every run and never reach the rest. Pages after
 * the first only read the memberships that entered their window in the last
 * day (`windowStartToday`), so there is no backlog burst after the deploy.
 */
const EXPIRING_MAX_PAGES = 40;

/**
 * Daily cron (06:00 UTC) that closes the membership retention loop with two
 * complementary passes over `memberships`:
 *
 *  1. **Pre-expiry notice** (`membership_expiring`): warn the store about
 *     `active` memberships whose `period_end` falls within the store's
 *     `notifications.membership_expiring_days` (QUI-1196, 1-30, default 3:
 *     the fixed window before). Delivered in-app + SSE + web push through
 *     `NotificationsService.createAndBroadcast`.
 *
 *  2. **Post-expiry transition** (`membership_expired`): memberships still
 *     flagged `active` past their `period_end` are transitioned to
 *     `status='expired'` and a `membership_expired` notification is
 *     broadcast.
 *
 * Idempotency:
 *  - Pass 1 dedups per `(membership_id, period_end)` by checking for an existing
 *    `membership_expiring` notification with the same `data.membership_id`
 *    and `data.period_end`. A renewal moves `period_end` forward, so the next
 *    cycle emits a fresh notice.
 *  - Pass 2 is naturally idempotent: the `status='active'` filter excludes rows
 *    already transitioned to `expired`, so a membership is expired-notified once.
 *
 * The flows are resolved once per store and run (not per membership): a store
 * where the staff notice and the customer message are both off is skipped
 * before any membership is read. The customer message leaves as the event
 * `membership.customer_expiring` / `membership.customer_expired`, which
 * `CustomerNoticesListener` sends once per membership and period (its own
 * claim, independent of the staff bell row).
 *
 * The job never throws out of the cron handler — notification failures are
 * swallowed by `createAndBroadcast` (returns null) and per-row errors are logged
 * and skipped so one bad membership cannot abort the batch.
 */
/** Stores whose flows a run reads at once. */
const STORE_FLOW_READS_IN_PARALLEL = 10;

@Injectable()
export class MembershipExpiryNotifierJob {
  private readonly logger = new Logger(MembershipExpiryNotifierJob.name);
  private isRunning = false;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly notifications: NotificationsService,
    private readonly flowPolicy: NotificationFlowPolicyService,
    private readonly events: EventEmitter2,
  ) {}

  @Cron('0 6 * * *')
  async handleExpiryNotifications(): Promise<void> {
    if (this.isRunning) {
      this.logger.warn(
        'MembershipExpiryNotifierJob already running, skipping',
      );
      return;
    }
    this.isRunning = true;
    try {
      const expiring = await this.runExpiringPass();
      const expired = await this.runExpiredPass();
      this.logger.log(
        `MEMBERSHIP_EXPIRY_BATCH expiring_notified=${expiring} expired_transitioned=${expired}`,
      );
    } catch (err: any) {
      this.logger.error(
        `Membership expiry notifier batch failed: ${err?.message ?? err}`,
        err?.stack,
      );
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * Pass 1 — pre-expiry notice for `active` memberships expiring within the
   * window of their store. Visible for tests. Returns the count of
   * notifications emitted.
   *
   * Three reads, none per row: the stores with an active membership inside
   * the widest allowed window, their settings, and the memberships inside
   * each store's own window. Filtering by window in the query keeps the batch
   * cap for memberships that are really due, so a store with a long window
   * never pushes out the ones a 3-day store gets today.
   */
  async runExpiringPass(): Promise<number> {
    const now = new Date();
    const client = this.prisma.withoutScope();

    const stores = await client.memberships.findMany({
      where: {
        status: membership_status_enum.active,
        period_end: { gte: now, lte: this.windowEnd(now, MEMBERSHIP_EXPIRING_DAYS_PARAM.max) },
      },
      distinct: ['store_id'],
      select: { store_id: true },
    });
    if (stores.length === 0) return 0;

    const flows = await this.resolveStoreFlows(
      stores.map((s) => s.store_id),
      'membership_expiring',
      'membership_expiring_customer',
    );
    const active = [...flows].filter(([, f]) => f.staffOn || f.customerOn).map(([id]) => id);
    if (active.length === 0) return 0;

    const windows = await this.storeWindows(active);
    const select = {
      id: true,
      store_id: true,
      customer_id: true,
      plan_id: true,
      period_end: true,
    } as const;

    // First page: every membership inside its window, soonest first (as before).
    const first = await client.memberships.findMany({
      where: {
        status: membership_status_enum.active,
        OR: [...windows].map(([days, store_ids]) => ({
          store_id: { in: store_ids },
          period_end: { gte: now, lte: this.windowEnd(now, days) },
        })),
      },
      select,
      orderBy: [{ period_end: 'asc' }, { id: 'asc' }],
      take: EXPIRING_BATCH_SIZE,
    });
    let notified = await this.notifyExpiring(first, flows);
    if (first.length < EXPIRING_BATCH_SIZE) return notified;

    // Next pages: only the memberships that entered their window in the last
    // day, with one stable filter and keyset pagination by id. A Prisma cursor
    // taken from the first page (another filter) would skip a valid row.
    const seen = first.map((m) => m.id);
    let after: number | undefined;
    for (let page = 1; page < EXPIRING_MAX_PAGES; page++) {
      const candidates = await client.memberships.findMany({
        where: {
          status: membership_status_enum.active,
          id: { notIn: seen, ...(after !== undefined && { gt: after }) },
          OR: [...windows].map(([days, store_ids]) => ({
            store_id: { in: store_ids },
            period_end: { gte: this.windowStartToday(now, days), lte: this.windowEnd(now, days) },
          })),
        },
        select,
        orderBy: { id: 'asc' },
        take: EXPIRING_BATCH_SIZE,
      });
      notified += await this.notifyExpiring(candidates, flows);
      if (candidates.length < EXPIRING_BATCH_SIZE) break;
      after = candidates[candidates.length - 1].id;
    }
    return notified;
  }

  /** One `membership_expiring` per membership and period, at most. */
  private async notifyExpiring(
    candidates: Array<{
      id: number;
      store_id: number;
      customer_id: number;
      plan_id: number;
      period_end: Date | null;
    }>,
    flows: Map<number, StoreFlows>,
  ): Promise<number> {
    let notified = 0;
    for (const m of candidates) {
      try {
        if (!m.period_end) continue;
        const periodEndIso = m.period_end.toISOString();
        const storeFlows = flows.get(m.store_id);
        if (!storeFlows) continue;

        if (storeFlows.customerOn) {
          // Once per membership and period: the listener claims it, so the
          // daily rescan costs one cheap claim, never a second message.
          this.emitCustomer('membership.customer_expiring', m);
        }
        if (!storeFlows.staffOn) continue;

        // Dedup: one notice per membership per period_end.
        const existing = await this.prisma
          .withoutScope()
          .notifications.findFirst({
            where: {
              store_id: m.store_id,
              type: 'membership_expiring',
              AND: [
                { data: { path: ['membership_id'], equals: m.id } },
                { data: { path: ['period_end'], equals: periodEndIso } },
              ],
            },
            select: { id: true },
          });
        if (existing) continue;

        const result = await this.notifications.createAndBroadcast(
          m.store_id,
          'membership_expiring',
          'Membresía por vencer',
          `La membresía #${m.id} vence el ${periodEndIso.slice(0, 10)}.`,
          {
            membership_id: m.id,
            customer_id: m.customer_id,
            plan_id: m.plan_id,
            period_end: periodEndIso,
          } as Prisma.InputJsonValue,
          // With the bell off there is no row to find above: the stable key
          // keeps the e-mail to one per person and period (QUI-1196).
          {
            dedupe_key: `membership_expiring:${m.id}:${periodEndIso}`,
            ...(storeFlows.staff && { flow: storeFlows.staff }),
          },
        );
        if (result) notified++;
      } catch (perRowErr: any) {
        this.logger.error(
          `Membership expiring notice failed for membership ${m.id}: ${perRowErr?.message ?? perRowErr}`,
          perRowErr?.stack,
        );
      }
    }

    return notified;
  }

  /**
   * Staff and customer flows of each store, read once per run (the policy
   * keeps one cached snapshot per store). A flow that cannot be read leaves
   * the staff notice to the hub, as before, and the customer message off.
   */
  private async resolveStoreFlows(
    store_ids: number[],
    staffKey: string,
    customerKey: string,
  ): Promise<Map<number, StoreFlows>> {
    const flows = new Map<number, StoreFlows>();
    const readStore = async (store_id: number) => {
      // Both flows of the store in parallel (one snapshot read per store).
      const [staffRead, customerRead] = await Promise.allSettled([
        this.flowPolicy.resolveFlow(store_id, staffKey),
        this.flowPolicy.resolveFlow(store_id, customerKey),
      ]);
      const staff: EffectiveNotificationFlow | null =
        staffRead.status === 'fulfilled' ? staffRead.value : null;
      // As before: with the staff flow unreadable the customer message stays off.
      const customerOn =
        staff !== null && customerRead.status === 'fulfilled' && customerRead.value.enabled;
      const failed = [staffRead, customerRead].find(
        (read): read is PromiseRejectedResult => read.status === 'rejected',
      );
      if (failed) {
        const err = failed.reason as { message?: string } | undefined;
        this.logger.error(`Membership flows of store ${store_id} unresolved: ${err?.message ?? failed.reason}`);
      }
      flows.set(store_id, { staff, staffOn: staff ? staff.enabled : true, customerOn });
    };
    // A few stores at a time: one run may cover many stores.
    for (let i = 0; i < store_ids.length; i += STORE_FLOW_READS_IN_PARALLEL) {
      await Promise.all(store_ids.slice(i, i + STORE_FLOW_READS_IN_PARALLEL).map(readStore));
    }
    return flows;
  }

  private emitCustomer(
    event: 'membership.customer_expiring' | 'membership.customer_expired',
    m: { id: number; store_id: number; customer_id: number; plan_id: number; period_end: Date | null },
  ): void {
    this.events.emit(event, {
      store_id: m.store_id,
      membership_id: m.id,
      customer_id: m.customer_id,
      plan_id: m.plan_id,
      period_end: m.period_end ? m.period_end.toISOString() : null,
    });
  }

  /** Store ids grouped by their days of anticipation, from one settings read. */
  private async storeWindows(store_ids: number[]): Promise<Map<number, number[]>> {
    const rows = await this.prisma.withoutScope().store_settings.findMany({
      where: { store_id: { in: store_ids } },
      select: { store_id: true, settings: true },
    });
    const settingsByStore = new Map(rows.map((row) => [row.store_id, row.settings]));
    const windows = new Map<number, number[]>();
    for (const store_id of store_ids) {
      const days = notificationFlowParamValue(settingsByStore.get(store_id), MEMBERSHIP_EXPIRING_DAYS_PARAM);
      windows.set(days, [...(windows.get(days) ?? []), store_id]);
    }
    return windows;
  }

  private windowEnd(now: Date, days: number): Date {
    return new Date(now.getTime() + days * DAY_MS);
  }

  /**
   * Start of the slice that entered the window in the last day. Pages after
   * the first only notify these: the first page keeps the batch of 500 of
   * before, and the memberships that batch never reached are not sent all
   * at once on the first run after the deploy (§7.1, D167).
   */
  private windowStartToday(now: Date, days: number): Date {
    return new Date(Math.max(now.getTime(), now.getTime() + (days - 1) * DAY_MS));
  }

  /**
   * Pass 2 — transition `active` memberships past `period_end` to `expired` and
   * broadcast `membership_expired`. Visible for tests. Returns the count of
   * memberships transitioned.
   */
  async runExpiredPass(): Promise<number> {
    const now = new Date();

    const candidates = await this.prisma.withoutScope().memberships.findMany(
      {
        where: {
          status: membership_status_enum.active,
          period_end: { lt: now },
        },
        select: {
          id: true,
          store_id: true,
          customer_id: true,
          plan_id: true,
          period_end: true,
        },
        take: 500,
      },
    );

    // The transition always happens; the flows only decide who is told.
    const flows = await this.resolveStoreFlows(
      [...new Set(candidates.map((m) => m.store_id))],
      'membership_expired',
      'membership_expired_customer',
    );

    let transitioned = 0;
    for (const m of candidates) {
      try {
        // Guard the transition on the still-active status so concurrent runs
        // (or a renewal that just fired) cannot double-transition.
        const updated = await this.prisma
          .withoutScope()
          .memberships.updateMany({
            where: { id: m.id, status: membership_status_enum.active },
            data: { status: membership_status_enum.expired },
          });
        if (updated.count === 0) continue;

        transitioned++;

        const storeFlows = flows.get(m.store_id);
        if (storeFlows?.customerOn) this.emitCustomer('membership.customer_expired', m);
        if (storeFlows && !storeFlows.staffOn) {
          this.logger.log(`MEMBERSHIP_EXPIRED membership_id=${m.id} store_id=${m.store_id}`);
          continue;
        }

        await this.notifications.createAndBroadcast(
          m.store_id,
          'membership_expired',
          'Membresía vencida',
          `La membresía #${m.id} venció el ${
            m.period_end ? m.period_end.toISOString().slice(0, 10) : 'N/D'
          }.`,
          {
            membership_id: m.id,
            customer_id: m.customer_id,
            plan_id: m.plan_id,
            period_end: m.period_end ? m.period_end.toISOString() : null,
          } as Prisma.InputJsonValue,
          storeFlows?.staff ? { flow: storeFlows.staff } : {},
        );

        this.logger.log(
          `MEMBERSHIP_EXPIRED membership_id=${m.id} store_id=${m.store_id}`,
        );
      } catch (perRowErr: any) {
        this.logger.error(
          `Membership expired transition failed for membership ${m.id}: ${perRowErr?.message ?? perRowErr}`,
          perRowErr?.stack,
        );
      }
    }

    return transitioned;
  }
}
