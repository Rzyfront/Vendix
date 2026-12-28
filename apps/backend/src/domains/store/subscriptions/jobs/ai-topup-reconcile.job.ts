import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { AiTopupService } from '../services/ai-topup.service';

/**
 * Cuotas de IA T7 (review r1, P2-1) — safety net for asynchronous top-up
 * charges. Every 5 minutes it re-checks pending top-ups with Wompi so a
 * charge approved after the modal closed is credited even when the platform
 * webhook is lost and nobody opens the panel again. It also re-asks for paid
 * top-ups whose announced change (a void) could not be verified on the spot,
 * and for returned ones another payment of the same window may still arrive for.
 *
 * Idempotent: every write in `AiTopupService` is a conditional
 * `pending → paid|failed` update, so overlapping runs (or the webhook, or the
 * panel) can never credit twice.
 */
@Injectable()
export class AiTopupReconcileJob {
  private readonly logger = new Logger(AiTopupReconcileJob.name);
  private isRunning = false;

  constructor(private readonly topups: AiTopupService) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async reconcile(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    try {
      const { checked, settled } = await this.topups.reconcilePending();
      if (checked > 0) {
        this.logger.log(`AI_TOPUP_RECONCILE checked=${checked} settled=${settled}`);
      }
    } catch (err) {
      this.logger.error(
        `AI_TOPUP_RECONCILE top-level failure: ${err instanceof Error ? err.message : err}`,
      );
    } finally {
      this.isRunning = false;
    }
  }
}
