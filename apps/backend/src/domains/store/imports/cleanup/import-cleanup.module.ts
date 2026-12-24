import { Module } from '@nestjs/common';

import { ImportCleanupCron } from './import-cleanup.cron';
import { ImportCleanupService } from './import-cleanup.service';
import { ImportRetentionService } from './import-retention.service';
import { ImportSourceArchiveReleaseService } from './import-source-archive-release.service';
import { ImportSourceDisposalService } from './import-source-disposal.service';

/**
 * Retention of the universal importer (ODD T0.6): deletion of the working
 * copies in `imports/` (u2-06) and of the kept originals of runs that ended
 * without loading (D21, u6-01), and the staging and row data past their
 * deadline (u2-11). `StorePrismaService`, `S3Service`,
 * `AuditService`, `PlatformAlertService` and `VexiAttachmentsService` (the
 * `@Global()` `AIEngineModule`) come from global modules. The disposal
 * and release services listen to `import.run.finished` in every process (API and worker),
 * so the files go in the same process that ended the run; the hourly cron
 * (worker only) is the net.
 */
@Module({
  providers: [ImportCleanupService, ImportRetentionService, ImportSourceDisposalService, ImportSourceArchiveReleaseService, ImportCleanupCron],
  exports: [ImportCleanupService, ImportSourceDisposalService, ImportSourceArchiveReleaseService],
})
export class ImportCleanupModule {}
