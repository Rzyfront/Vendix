import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';

import { ImportCleanupService } from './import-cleanup.service';

/**
 * Hourly retention sweep of the universal importer (ODD T0.6, S12): staging,
 * original files, undo data and the legacy temp prefixes. Runs only in the
 * worker (the API unmounts crons, `main.ts`). The S3 lifecycle rule on
 * `imports/` is only a safety net (runbook in
 * `apps/backend/scripts/RUNBOOK-imports-s3-retention.md`); this job is the primary
 * mechanism.
 */
@Injectable()
export class ImportCleanupCron {
  private readonly logger = new Logger(ImportCleanupCron.name);
  private running = false;

  constructor(private readonly cleanup: ImportCleanupService) {}

  @Cron(CronExpression.EVERY_HOUR, { name: 'import-retention-sweep' })
  async handle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = new Date();
      await this.cleanup.sweep(now);
      await this.cleanup.sweepLegacyTemp(now);
    } catch (e) {
      this.logger.error(`Import retention sweep failed: ${(e as Error)?.message}`);
    } finally {
      this.running = false;
    }
  }
}
