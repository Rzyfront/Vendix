import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { WORKFLOW_LIMITS } from '@common/workflows/contract';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';

const HOUR_MS = 3_600_000;

/**
 * QUI-1258 · Daily: removes the «no repetir» entries older than the longest
 * window a flow may have. No flow can still count them, whatever its window,
 * so the next start of that customer or record simply inserts the row again.
 * Runs only in the worker (the API unmounts crons).
 */
@Injectable()
export class WorkflowEntryClaimsCron {
  private readonly logger = new Logger(WorkflowEntryClaimsCron.name);

  constructor(private readonly prisma: StorePrismaService) {}

  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  async handle(): Promise<void> {
    try {
      await this.runOnce(new Date());
    } catch (e) {
      this.logger.error(`Entry claims cleanup failed: ${(e as Error)?.message}`);
    }
  }

  /** Returns how many rows were removed. */
  async runOnce(now: Date): Promise<number> {
    const before = new Date(now.getTime() - WORKFLOW_LIMITS.maxNoRepeatHours * HOUR_MS);
    const { count } = await this.prisma
      .withoutScope()
      .workflow_entry_claims.deleteMany({ where: { entered_at: { lt: before } } });
    return count;
  }
}
