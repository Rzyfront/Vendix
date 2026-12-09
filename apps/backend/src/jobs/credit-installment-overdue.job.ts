import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';
import { NotificationFlowPolicyService } from '../domains/store/notifications/flows/notification-flow-policy.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 500;
const MAX_PAGES = 40;
/** Days back a missed run can still catch an installment that went overdue. */
export const OVERDUE_CATCH_UP_DAYS = 7;
/** `credit_installment_reminder_logs` marker: rule key and channel of the overdue notice. */
export const OVERDUE_RULE_KEY = 'overdue';
/** Claim of the staff notice (bell and e-mail of the hub). */
export const OVERDUE_CHANNEL = 'bell';
/** Claim of the customer message: its own, so turning it on later still sends it. */
export const OVERDUE_CUSTOMER_CHANNEL = 'customer';

/** Who an `installment.overdue` is for: each listener acts only on its own audience. */
export interface InstallmentOverdueAudiences {
  staff: boolean;
  customer: boolean;
}
/**
 * What the staff listener of `installment.overdue` returns when the bell or
 * the e-mail could not be written: the emitter swallows listener errors, so
 * the job reads it from the results to give the staff claim back.
 */
export const INSTALLMENT_OVERDUE_STAFF_FAILED = 'installment_overdue_staff_failed';
/** The flows that listen to `installment.overdue`: the staff notice and the customer message. */
export const OVERDUE_FLOW_KEYS = ['installment_overdue', 'credit_installment_overdue_customer'] as const;

/**
 * Daily cron (07:00 UTC) that announces credit-sale installments that went
 * overdue: `pending`/`partial` installments of non-cancelled credit orders
 * (`payment_form = '2'`) whose due date passed in the last week.
 *
 * Emits `installment.overdue` once per installment. The once-only marker is a
 * row in `credit_installment_reminder_logs` (unique on installment, rule and
 * channel) inserted with `skipDuplicates`, so two runs, or two workers, never
 * announce the same installment twice and no migration is needed. The event is
 * emitted while the staff flow or the customer flow is on, because both listen
 * to it; each flow keeps its own gate. With both off the installment is left
 * unclaimed, so if the store turns one on within the catch-up week it is still
 * announced, and no marker row is written for nothing.
 *
 * The claim is per installment, not per flow: once one flow announced an
 * installment, a flow the store turns on later does not announce it again.
 *
 * One run reads at most MAX_PAGES x PAGE_SIZE installments (oldest id first).
 * When it stops there it logs a warning; the rest stays unclaimed and the next
 * run picks it up while it is still inside the catch-up week.
 *
 * Payload (credit = the credit-sale order): `credit_id` and `credit_number`
 * are the order id and number; `amount` is the installment balance still owed.
 */
@Injectable()
export class CreditInstallmentOverdueJob {
  private readonly logger = new Logger(CreditInstallmentOverdueJob.name);
  private isRunning = false;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly flowPolicy: NotificationFlowPolicyService,
  ) {}

  @Cron('0 7 * * *')
  async handleOverdue(): Promise<void> {
    if (this.isRunning) {
      this.logger.warn('CreditInstallmentOverdueJob already running, skipping');
      return;
    }
    this.isRunning = true;
    try {
      const emitted = await this.run(new Date());
      this.logger.log(`CREDIT_INSTALLMENT_OVERDUE_BATCH emitted=${emitted}`);
    } catch (err: any) {
      this.logger.error(`Credit installment overdue job failed: ${err?.message ?? err}`, err?.stack);
    } finally {
      this.isRunning = false;
    }
  }

  /** Returns how many `installment.overdue` events were emitted. Visible for tests. */
  async run(now: Date): Promise<number> {
    const client = this.prisma.withoutScope();
    // `due_date` is a civil date stored at midnight UTC.
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const oldest = new Date(today.getTime() - OVERDUE_CATCH_UP_DAYS * DAY_MS);
    let emitted = 0;
    let after: number | undefined;
    const listened = new Map<number, InstallmentOverdueAudiences>();
    // Both flows start off: only the stores that turned one on are read, so
    // the page limit is never spent on stores that announce nothing.
    const stores = await this.flowPolicy.storesWithFlowsOn(OVERDUE_FLOW_KEYS);
    if (stores?.length === 0) return 0;

    for (let page = 0; page < MAX_PAGES; page++) {
      const installments = await client.order_installments.findMany({
        where: {
          state: { in: ['pending', 'partial'] },
          due_date: { lt: today, gte: oldest },
          orders: {
            payment_form: '2',
            state: { not: 'cancelled' },
            ...(stores && { store_id: { in: stores } }),
          },
        },
        select: {
          id: true,
          installment_number: true,
          due_date: true,
          remaining_balance: true,
          orders: { select: { id: true, store_id: true, order_number: true, customer_id: true } },
        },
        orderBy: { id: 'asc' },
        take: PAGE_SIZE,
        ...(after !== undefined && { cursor: { id: after }, skip: 1 }),
      });

      for (const inst of installments) {
        try {
          const on = await this.audiencesOn(listened, inst.orders.store_id);
          if (!on.staff && !on.customer) continue;
          // One claim per audience: a flow turned on after the other already
          // announced the installment still gets it.
          const audiences: InstallmentOverdueAudiences = {
            staff: on.staff && (await this.claim(client, inst.orders.store_id, inst.id, OVERDUE_CHANNEL)),
            customer:
              on.customer && (await this.claim(client, inst.orders.store_id, inst.id, OVERDUE_CUSTOMER_CHANNEL)),
          };
          if (!audiences.staff && !audiences.customer) continue;

          let results: unknown[];
          try {
            results = await this.eventEmitter.emitAsync('installment.overdue', {
              store_id: inst.orders.store_id,
              credit_id: inst.orders.id,
              credit_number: inst.orders.order_number,
              installment_id: inst.id,
              installment_number: inst.installment_number,
              customer_id: inst.orders.customer_id,
              amount: Number(inst.remaining_balance),
              due_date: inst.due_date,
              order_id: inst.orders.id,
              audiences,
            });
          } catch (err) {
            // Nothing was announced: give the claims back so the next run
            // retries. The customer listener keeps its own claim, so a retry
            // never sends that message twice.
            const channels = [
              ...(audiences.staff ? [OVERDUE_CHANNEL] : []),
              ...(audiences.customer ? [OVERDUE_CUSTOMER_CHANNEL] : []),
            ];
            await client.credit_installment_reminder_logs.deleteMany({
              where: { installment_id: inst.id, rule_key: OVERDUE_RULE_KEY, channel: { in: channels } },
            });
            throw err;
          }
          if (audiences.staff && results.includes(INSTALLMENT_OVERDUE_STAFF_FAILED)) {
            // The staff notice could not be written: give its claim back so
            // the next run retries it. The customer claim stays (it went out
            // or its listener keeps its own claim).
            await client.credit_installment_reminder_logs.deleteMany({
              where: { installment_id: inst.id, rule_key: OVERDUE_RULE_KEY, channel: { in: [OVERDUE_CHANNEL] } },
            });
            if (!audiences.customer) continue;
          }
          emitted++;
        } catch (err: any) {
          this.logger.error(
            `Overdue notice failed for installment ${inst.id}: ${err?.message ?? err}`,
            err?.stack,
          );
        }
      }

      if (installments.length < PAGE_SIZE) return emitted;
      after = installments[installments.length - 1].id;
    }
    this.logger.warn(
      `CreditInstallmentOverdueJob stopped at ${MAX_PAGES * PAGE_SIZE} installments; the rest waits for the next run`,
    );
    return emitted;
  }

  /** Takes the claim of one audience; false when a previous run already took it. */
  private async claim(
    client: ReturnType<GlobalPrismaService['withoutScope']>,
    store_id: number,
    installment_id: number,
    channel: string,
  ): Promise<boolean> {
    const claimed = await client.credit_installment_reminder_logs.createMany({
      data: [{ store_id, installment_id, rule_key: OVERDUE_RULE_KEY, channel }],
      skipDuplicates: true,
    });
    return claimed.count > 0;
  }

  /**
   * Which of the staff and customer flows the store has on, read once per
   * store and run. If the flows cannot be read both are announced, as before
   * the flows: each listener still applies its own gate.
   */
  private async audiencesOn(
    cache: Map<number, InstallmentOverdueAudiences>,
    store_id: number,
  ): Promise<InstallmentOverdueAudiences> {
    const cached = cache.get(store_id);
    if (cached) return cached;
    let on: InstallmentOverdueAudiences = { staff: true, customer: true };
    try {
      const [staff, customer] = await Promise.all(
        OVERDUE_FLOW_KEYS.map((key) => this.flowPolicy.resolveFlow(store_id, key)),
      );
      // Staff without bell nor email would get nothing: its claim is not spent,
      // so the installment is still announced once the store turns one on.
      on = { staff: staff.enabled && (staff.in_app || staff.hub_email), customer: customer.enabled };
    } catch (err: any) {
      this.logger.warn(`Overdue flows of store ${store_id} not resolved: ${err?.message ?? err}`);
    }
    cache.set(store_id, on);
    return on;
  }
}
