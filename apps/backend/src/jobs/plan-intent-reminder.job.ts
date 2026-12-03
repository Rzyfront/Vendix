import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Prisma } from '@prisma/client';
import { jobOrigin } from '../common/queue/job-origin';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';
import {
  INTENDED_PLAN_TTL_MS,
  hasPurchaseInProgress,
  hasPurchasedIntendedPlan,
} from '../domains/auth/services/intended-plan.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const REMINDER_AFTER_MS = 5 * DAY_MS;

/**
 * Daily cron (10:00 UTC) that reminds users who chose a plan on the landing
 * but did not complete the purchase. The intent lives in
 * `user_settings.config.intended_plan` and is forgotten after 7 days; the
 * reminder goes out between day 5 and day 7, once (`reminder_sent_at`).
 * Users whose organization already bought are skipped (see
 * `hasPurchasedIntendedPlan`); the reminder is claimed atomically before it
 * is enqueued so it never goes out twice.
 */
@Injectable()
export class PlanIntentReminderJob {
  private readonly logger = new Logger(PlanIntentReminderJob.name);
  private isRunning = false;

  constructor(
    private readonly prisma: GlobalPrismaService,
    @InjectQueue('email-notifications')
    private readonly emailQueue: Queue,
  ) {}

  @Cron('0 10 * * *')
  async handlePlanIntentReminders(): Promise<void> {
    if (this.isRunning) {
      this.logger.warn('Plan intent reminder already running, skipping');
      return;
    }
    this.isRunning = true;
    try {
      await this.runOnce();
    } catch (err: any) {
      this.logger.error(
        `Plan intent reminder batch failed: ${err?.message ?? err}`,
        err?.stack,
      );
    } finally {
      this.isRunning = false;
    }
  }

  /** Visible for tests. */
  async runOnce(): Promise<{ enqueued: number; skipped: number }> {
    const now = Date.now();
    const newest = new Date(now - REMINDER_AFTER_MS).toISOString();
    const oldest = new Date(now - INTENDED_PLAN_TTL_MS).toISOString();
    const db = this.prisma.withoutScope();

    // JSON timestamps cannot be range-filtered through the Prisma JSON filter,
    // so the window is selected in SQL (->> yields NULL for JSON null/absent).
    const candidates = await db.$queryRaw<{ user_id: number }[]>(Prisma.sql`
      SELECT user_id
      FROM user_settings
      WHERE config->'intended_plan'->>'plan' IS NOT NULL
        AND config->'intended_plan'->>'reminder_sent_at' IS NULL
        AND config->'intended_plan'->>'chosen_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
        AND (config->'intended_plan'->>'chosen_at')::timestamptz <= ${newest}::timestamptz
        AND (config->'intended_plan'->>'chosen_at')::timestamptz > ${oldest}::timestamptz
      LIMIT 500
    `);

    let enqueued = 0;
    let skipped = 0;
    for (const { user_id } of candidates) {
      try {
        const sent = await this.remindUser(user_id);
        if (sent) enqueued++;
        else skipped++;
      } catch (err: any) {
        this.logger.error(
          `Plan intent reminder failed for user ${user_id}: ${err?.message ?? err}`,
          err?.stack,
        );
      }
    }
    return { enqueued, skipped };
  }

  private async remindUser(userId: number): Promise<boolean> {
    const db = this.prisma.withoutScope();
    const settings = await db.user_settings.findUnique({
      where: { user_id: userId },
    });
    const config = (settings?.config as Record<string, any>) ?? {};
    const intent = config.intended_plan;
    if (!intent?.plan || intent.reminder_sent_at) return false;

    const user = await db.users.findUnique({
      where: { id: userId },
      select: { id: true, email: true, first_name: true, organization_id: true },
    });
    if (!user?.email) return false;

    // The intent stores a plan code or a numeric id; only an active plan is
    // offered again.
    const asId = /^\d+$/.test(String(intent.plan))
      ? Number(intent.plan)
      : undefined;
    const plan = await db.subscription_plans.findFirst({
      where: {
        state: 'active',
        OR: [
          { code: String(intent.plan) },
          ...(asId !== undefined ? [{ id: asId }] : []),
        ],
      },
      select: { id: true, code: true, name: true },
    });
    if (!plan) return false;

    if (
      await hasPurchasedIntendedPlan(
        this.prisma,
        user.organization_id,
        plan.id,
        intent.chosen_at,
      )
    ) {
      return false;
    }
    // A payment waiting for confirmation: skip today without consuming the
    // reminder (if it is declined, a later run can still remind).
    if (await hasPurchaseInProgress(this.prisma, user.organization_id)) {
      return false;
    }

    // Claim the reminder BEFORE enqueueing: only the run whose conditional
    // update flips `reminder_sent_at` from null sends the email, so two
    // overlapping runs (or instances) never send it twice.
    const sentAt = new Date().toISOString();
    const claimed = await db.$executeRaw(Prisma.sql`
      UPDATE user_settings
      SET config = jsonb_set(
        config::jsonb,
        '{intended_plan,reminder_sent_at}',
        to_jsonb(${sentAt}::text)
      )
      WHERE user_id = ${userId}
        AND config->'intended_plan'->>'reminder_sent_at' IS NULL
        AND config->'intended_plan'->>'chosen_at' = ${String(intent.chosen_at)}
    `);
    if (!claimed) return false;

    const baseUrl = process.env.FRONTEND_URL || 'https://vendix.com';
    const params = new URLSearchParams({ plan: plan.code });
    if (intent.billing_cycle) params.set('cycle', intent.billing_cycle);
    const expiresAt = new Date(
      new Date(intent.chosen_at).getTime() + INTENDED_PLAN_TTL_MS,
    ).toISOString();

    try {
      await this.emailQueue.add(
        'plan.intent.reminder.email',
        {
          email: user.email,
          first_name: user.first_name,
          plan_name: plan.name,
          billing_cycle: intent.billing_cycle ?? null,
          expires_at: expiresAt,
          cta_url: `${baseUrl}/auth/login?${params.toString()}`,
          ...jobOrigin('cron:plan-intent-reminder'),
        },
        {
          // One reminder per chosen plan: BullMQ drops a second add with the
          // same id.
          jobId: `plan-intent-reminder-${userId}-${new Date(intent.chosen_at).getTime()}`,
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: { count: 50 },
          removeOnFail: { count: 50 },
        },
      );
    } catch (err) {
      // Release the claim so the next daily run can try again.
      await db.$executeRaw(Prisma.sql`
        UPDATE user_settings
        SET config = jsonb_set(
          config::jsonb,
          '{intended_plan,reminder_sent_at}',
          'null'::jsonb
        )
        WHERE user_id = ${userId}
          AND config->'intended_plan'->>'reminder_sent_at' = ${sentAt}
      `);
      throw err;
    }

    this.logger.log(`PLAN_INTENT_REMINDER_ENQUEUED user=${userId} plan=${plan.code}`);
    return true;
  }
}
