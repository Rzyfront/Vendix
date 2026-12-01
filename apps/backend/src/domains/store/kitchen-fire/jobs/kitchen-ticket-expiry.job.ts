import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { resolveKitchenBusinessDate } from '../kitchen-business-date.util';

/** Ticket states that are still "alive" on the board and can expire. */
export const EXPIRABLE_KITCHEN_TICKET_STATES = ['pending', 'in_preparation', 'ready'] as const;

/**
 * Floor of the sweep: only tickets with `business_date >=` this date (the day
 * the feature ships) are expired. Older live tickets are the historical stuck
 * data, left for a separate cleanup with explicit authorization and a prior
 * snapshot (QUI-761, out of scope).
 */
export const KITCHEN_TICKET_EXPIRY_FROM_BUSINESS_DATE = '2026-12-01';
const EXPIRY_FLOOR = new Date(`${KITCHEN_TICKET_EXPIRY_FROM_BUSINESS_DATE}T00:00:00.000Z`);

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
 * `KITCHEN_TICKET_EXPIRY_FROM_BUSINESS_DATE` (historical data), are left alone.
 * Idempotent: a second run matches nothing.
 */
@Injectable()
export class KitchenTicketExpiryJob {
  private readonly logger = new Logger(KitchenTicketExpiryJob.name);
  private isRunning = false;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly storeContextRunner: StoreContextRunner,
  ) {}

  @Cron(CronExpression.EVERY_10_MINUTES, { name: 'kitchen-ticket-expiry' })
  async run(now: Date = new Date()): Promise<number> {
    if (this.isRunning) return 0;
    this.isRunning = true;
    let total = 0;
    try {
      // Cross-store discovery: stores with live dated tickets; each decides its own day.
      const stores = await this.prisma.withoutScope().kitchen_tickets.findMany({
        where: {
          status: { in: [...EXPIRABLE_KITCHEN_TICKET_STATES] },
          business_date: { not: null, gte: EXPIRY_FLOOR },
        },
        distinct: ['store_id'],
        select: { store_id: true },
      });
      for (const { store_id } of stores) {
        try {
          total += await this.storeContextRunner.runInStoreContext(store_id, () =>
            this.runStore(store_id, now),
          );
        } catch (err: unknown) {
          // One store failing never blocks the rest.
          this.logger.error(
            `KitchenTicketExpiryJob store ${store_id} failed: ${err instanceof Error ? err.message : err}`,
          );
        }
      }
      if (total > 0) this.logger.log(`KitchenTicketExpiryJob: ${total} ticket(s) expired`);
      return total;
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * One transaction per store: the ticket and its live items expire together
   * (coherent ticket/item states). Tickets flip first, guarded by their live
   * status, and only items of tickets that actually flipped follow, so a
   * ticket delivered concurrently never gets expired items.
   */
  private async runStore(store_id: number, now: Date): Promise<number> {
    const row = await this.prisma.store_settings.findFirst({
      where: { store_id },
      select: { settings: true },
    });
    const businessDate = resolveKitchenBusinessDate(row?.settings, now);
    return this.prisma.$transaction(async (tx) => {
      const due = await tx.kitchen_tickets.findMany({
        where: {
          store_id,
          status: { in: [...EXPIRABLE_KITCHEN_TICKET_STATES] },
          // Same date encoding as `getActiveTicketsSnapshot` (@db.Date at UTC midnight).
          business_date: {
            not: null,
            gte: EXPIRY_FLOOR,
            lt: new Date(`${businessDate}T00:00:00.000Z`),
          },
        },
        select: { id: true },
      });
      if (due.length === 0) return 0;
      const ids = due.map((t) => t.id);
      const tickets = await tx.kitchen_tickets.updateMany({
        where: { id: { in: ids }, store_id, status: { in: [...EXPIRABLE_KITCHEN_TICKET_STATES] } },
        data: { status: 'expired', updated_at: now },
      });
      // delivered/cancelled items keep their state (facts already settled).
      await tx.kitchen_ticket_items.updateMany({
        where: {
          kitchen_ticket_id: { in: ids },
          kitchen_ticket: { store_id, status: 'expired' },
          status: { in: [...EXPIRABLE_KITCHEN_TICKET_STATES] },
        },
        data: { status: 'expired', updated_at: now },
      });
      return tickets.count;
    });
  }
}
