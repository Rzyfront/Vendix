import { Module } from '@nestjs/common';
import { ImportArchiveWriterService } from './import-archive-writer.service';
import { ImportArchiveRepository } from './import-archive.repository';

/**
 * Historical archive of the importer (§18.2, u6-02). Its job runs in the
 * `import-apply` queue (`apply/import-archive-job.ts`). `StorePrismaService`,
 * `S3Service` and `PlatformAlertService` come from global modules.
 */
@Module({
  providers: [ImportArchiveRepository, ImportArchiveWriterService],
  exports: [ImportArchiveRepository, ImportArchiveWriterService],
})
export class ImportArchiveModule {}
