import { Module } from '@nestjs/common';

import { ImportCleanupCron } from './import-cleanup.cron';
import { ImportCleanupService } from './import-cleanup.service';

/**
 * Retention of the universal importer (ODD T0.6). `StorePrismaService` and
 * `S3Service` come from global modules.
 */
@Module({
  providers: [ImportCleanupService, ImportCleanupCron],
  exports: [ImportCleanupService],
})
export class ImportCleanupModule {}
