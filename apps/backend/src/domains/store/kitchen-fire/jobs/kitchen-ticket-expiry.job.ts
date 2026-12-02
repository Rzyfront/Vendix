import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { resolveKitchenBusinessDate } from '../kitchen-business-date.util';

/** Ticket states that are still "alive" on the board and can expire. */
export const EXPIRABLE_KITCHEN_TICKET_STATES = ['pending', 'in_preparation', 'ready'] as const;

/**
 * Floor of the sweep: only tickets with `business_date >=` the floor are
 * expired. Older live tickets are the historical stuck data, left for a
 * separate cleanup with explicit authorization and a prior snapshot (QUI-761,
 * out of scope).
 *
 * The floor must be the day the feature reaches production and is set at
 * deploy time: `KITCHEN_TICKET_EXPIRY_FROM_BUSINESS_DATE` (`YYYY-MM-DD`).
 * Fails closed: missing or invalid → the job sweeps nothing and logs an error
 * on every run, so a forgotten variable never expires historical tickets.
 */
export const KITCHEN_TICKET_EXPIRY_FLOOR_ENV = 'KITCHEN_TICKET_EXPIRY_FROM_BUSINESS_DATE';

/** Parses a strict `YYYY-MM-DD` calendar date to UTC midnight (the `@db.Date` encoding). */
function parseBusinessDate(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  // Rejects impossible dates such as 2026-02-31 (Date would roll them over).
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value ? date : null;
}

/** Resolves the sweep floor from the env variable; `null` when missing or invalid (fail closed). */
export function resolveKitchenTicketExpiryFloor(raw: string | undefined): Date | null {
  const value = raw?.trim();
  return value ? parseBusinessDate(value) : null;
}

/** True when `timezone` is an IANA zone `Intl` accepts (an invalid one throws `RangeError`). */
function isValidTimeZone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * QUI-761 — KDS end-of-business-day sweep. The board
 * (`getActiveTicketsSnapshot`) only shows tickets of the current business day,
 * so a ticket nobody delivered used to stay `pending`/`in_preparation`/`ready`
 * forever. Every 10 minutes each store with live tickets computes its own
 * business date (store time zone + cutoff hour, same as
 * `KitchenFireService.getBusinessDate`) and moves the live tickets of PAST
 * business days to the terminal `expired` state.
 *
 * Scope on purpose: the ticket and its non-terminal items move to `expired`
 * (an expired item no longer blocks finishing the order, but never counts as
 * delivered). Order items, inventory, COGS/journal entries and KDS sessions
 * are untouched (the consumption stays in the unattributed report). No domain
 * event is emitted: the order does not move to delivered on its own. No SSE: expired tickets are
 * already off the board. Tickets without `business_date`, or dated before
 * the configured floor (historical data), are left alone.
 * Idempotent: a second run matches nothing.
 */
@Injectable()
export class KitchenTicketExpiryJob {
  private readonly logger = new Logger(KitchenTicketExpiryJob.name);
  private isRunning = false;
  private readonly expiryFloor: Date | null;
  private readonly rawFloor: string | undefined;
  /** `store_id:timezone` pairs already warned about, so an invalid zone warns once, not every run. */
  private readonly warnedTimeZones = new Set<string>();

  /** One worker per tick: the advisory lock lives as long as the run transaction. */
  private static readonly LOCK_KEY = 'kitchen_ticket_expiry_job';
  /** Upper bound of one run, below the 10-minute cron period. */
  private static readonly RUN_TIMEOUT_MS = 540_000;
  /**
   * QUI-761 r4 P3-2 — sweep budget, well below `RUN_TIMEOUT_MS`: once spent,
   * no new store starts, so the lock transaction is never closed under a
   * running loop (which released the lock early and logged a false failure).
   * The remaining stores are picked up by the next run (the sweep is idempotent).
   */
  static readonly SWEEP_BUDGET_MS = 420_000;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly storeContextRunner: StoreContextRunner,
  ) {
    this.rawFloor = process.env[KITCHEN_TICKET_EXPIRY_FLOOR_ENV];
    this.expiryFloor = resolveKitchenTicketExpiryFloor(this.rawFloor);
  }

  @Cron(CronExpression.EVERY_10_MINUTES, { name: 'kitchen-ticket-expiry' })
  async run(now: Date = new Date()): Promise<number> {
    if (this.isRunning) return 0;
    const floor = this.expiryFloor;
    if (!floor) {
      // Fail closed: without a valid floor the sweep could expire historical tickets.
      this.logger.error(
        `KitchenTicketExpiryJob disabled: ${KITCHEN_TICKET_EXPIRY_FLOOR_ENV} is ${
          this.rawFloor?.trim() ? `invalid ("${this.rawFloor.trim()}")` : 'not set'
        }; set it to the deploy day (YYYY-MM-DD). No ticket was expired.`,
      );
      return 0;
    }
    this.isRunning = true;
    try {
      return await this.prisma.withoutScope().$transaction(
        async (lockTx: Prisma.TransactionClient) => {
          const rows = await lockTx.$queryRaw<{ locked: boolean }[]>(
            Prisma.sql`SELECT pg_try_advisory_xact_lock(hashtext(${KitchenTicketExpiryJob.LOCK_KEY})) AS locked`,
          );
          if (!rows?.[0]?.locked) return 0;
          return this.sweepStores(lockTx, floor, now);
        },
        { timeout: KitchenTicketExpiryJob.RUN_TIMEOUT_MS, maxWait: 5_000 },
      );
    } catch (err: unknown) {
      this.logger.error(
        `KitchenTicketExpiryJob failed: ${err instanceof Error ? err.message : err}`,
      );
      return 0;
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * Cross-store discovery (inside the lock transaction, explicit filters, no
   * tenant data read beyond `store_id`), then each store in its own context
   * and its own transaction so one store failing never blocks the rest.
   */
  private async sweepStores(
    lockTx: Prisma.TransactionClient,
    floor: Date,
    now: Date,
  ): Promise<number> {
    const stores = await lockTx.kitchen_tickets.findMany({
      where: {
        status: { in: [...EXPIRABLE_KITCHEN_TICKET_STATES] },
        business_date: { not: null, gte: floor },
      },
      distinct: ['store_id'],
      select: { store_id: true },
    });
    const startedAt = Date.now();
    let total = 0;
    for (const [index, { store_id }] of stores.entries()) {
      if (Date.now() - startedAt >= KitchenTicketExpiryJob.SWEEP_BUDGET_MS) {
        this.logger.warn(
          `KitchenTicketExpiryJob: time budget (${KitchenTicketExpiryJob.SWEEP_BUDGET_MS} ms) spent; ` +
            `${stores.length - index} store(s) left for the next run`,
        );
        break;
      }
      try {
        total += await this.storeContextRunner.runInStoreContext(store_id, () =>
          this.runStore(store_id, floor, now),
        );
      } catch (err: unknown) {
        this.logger.error(
          `KitchenTicketExpiryJob store ${store_id} failed: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    if (total > 0) this.logger.log(`KitchenTicketExpiryJob: ${total} ticket(s) expired`);
    return total;
  }

  /**
   * One transaction per store: the ticket and its live items expire together
   * (coherent ticket/item states). Tickets flip first, guarded by their live
   * status, and only items of tickets that actually flipped follow, so a
   * ticket delivered concurrently never gets expired items.
   */
  private async runStore(store_id: number, floor: Date, now: Date): Promise<number> {
    const row = await this.prisma.store_settings.findFirst({
      where: { store_id },
      select: { settings: true },
    });
    const timezone = (row?.settings as { general?: { timezone?: unknown } } | null)?.general
      ?.timezone;
    if (timezone && (typeof timezone !== 'string' || !isValidTimeZone(timezone))) {
      const key = `${store_id}:${String(timezone)}`;
      if (!this.warnedTimeZones.has(key)) {
        this.warnedTimeZones.add(key);
        this.logger.warn(
          `KitchenTicketExpiryJob store ${store_id} skipped: invalid time zone "${String(timezone)}" in store_settings.general.timezone`,
        );
      }
      return 0;
    }
    const businessDate = resolveKitchenBusinessDate(row?.settings, now);
    const expiredIds = await this.prisma.$transaction(async (tx) => {
      const due = await tx.kitchen_tickets.findMany({
        where: {
          store_id,
          status: { in: [...EXPIRABLE_KITCHEN_TICKET_STATES] },
          // Same date encoding as `getActiveTicketsSnapshot` (@db.Date at UTC midnight).
          business_date: {
            not: null,
            gte: floor,
            lt: new Date(`${businessDate}T00:00:00.000Z`),
          },
        },
        select: { id: true },
      });
      if (due.length === 0) return [];
      const ids = due.map((t) => t.id);
      const tickets = await tx.kitchen_tickets.updateMany({
        where: { id: { in: ids }, store_id, status: { in: [...EXPIRABLE_KITCHEN_TICKET_STATES] } },
        data: { status: 'expired', updated_at: now },
      });
      if (tickets.count === 0) return [];
      // delivered/cancelled items keep their state (facts already settled).
      await tx.kitchen_ticket_items.updateMany({
        where: {
          kitchen_ticket_id: { in: ids },
          kitchen_ticket: { store_id, status: 'expired' },
          status: { in: [...EXPIRABLE_KITCHEN_TICKET_STATES] },
        },
        data: { status: 'expired', updated_at: now },
      });
      // Ids that actually flipped (a concurrent delivery may have won the race).
      const flipped = await tx.kitchen_tickets.findMany({
        where: { id: { in: ids }, store_id, status: 'expired' },
        select: { id: true },
      });
      return flipped.map((t) => t.id);
    });
    if (expiredIds.length > 0) {
      // Trail of the expiry (no expired_at column / order event on purpose, QUI-761).
      this.logger.log(
        `KitchenTicketExpiryJob store ${store_id}: expired ticket ids [${expiredIds.join(', ')}] (business days before ${businessDate})`,
      );
    }
    return expiredIds.length;
  }
}
