import { Module } from '@nestjs/common';
import { S3Module } from '../../../../common/services/s3.module';
import { ImportIngestService } from './import-ingest.service';

/**
 * Stage 0 of the importer (§3.1, §11.2): S3 ingest of the sources of a run.
 * u2-04 imports it into `ImportsModule` and exposes it through the
 * controller (`POST store/imports`, `…/upload-url`); u1-04 uses
 * `verifyStoredSource` in the verification job.
 *
 * `VexiAttachmentsService` is provided by the `@Global()` `AIEngineModule`
 * (one instance for the whole app); it is NOT redeclared here.
 * `StorePrismaService` is not used directly (prisma-singleton audit).
 */
@Module({
  imports: [S3Module],
  providers: [ImportIngestService],
  exports: [ImportIngestService],
})
export class ImportIngestModule {}
