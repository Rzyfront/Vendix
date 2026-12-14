import { Module } from '@nestjs/common';

import { ImportCleanupCron } from './import-cleanup.cron';
import { ImportCleanupService } from './import-cleanup.service';
import { ImportSourceDisposalService } from './import-source-disposal.service';

/**
 * Retention of the universal importer (ODD T0.6) and deletion of the
 * original files (D5, u2-06). `StorePrismaService`, `S3Service`,
 * `AuditService`, `PlatformAlertService` and `VexiAttachmentsService` (the
 * `@Global()` `AIEngineModule`) come from global modules. The disposal
 * service listens to `import.run.finished` in every process (API and worker),
 * so the files go in the same process that ended the run; the hourly cron
 * (worker only) is the net.
 */
@Module({
  providers: [ImportCleanupService, ImportSourceDisposalService, ImportCleanupCron],
  exports: [ImportCleanupService, ImportSourceDisposalService],
})
export class ImportCleanupModule {}
