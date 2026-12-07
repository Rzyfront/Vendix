import { Module } from '@nestjs/common';
import { TemplatesController } from './templates.controller';
import { TemplatesService } from './templates.service';
import { SubmissionsController } from './submissions.controller';
import { SubmissionsService } from './submissions.service';
import { BookingDataCollectionListener } from './listeners/booking-data-collection.listener';
import { BookingSnapshotListener } from './listeners/booking-snapshot.listener';
import { ResponseModule } from '../../../common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { S3Module } from '../../../common/services/s3.module';
import { TemplateImportService } from './template-import.service';
import { SubmissionDocumentsService } from './submission-documents.service';
import { MetadataModule } from '../metadata/metadata.module';
import { TemplateAiDraftService } from './ai-draft/template-ai-draft.service';
import { AiIngestModule } from '../../../common/ai-ingest/ai-ingest.module';

@Module({
  imports: [ResponseModule, PrismaModule, MetadataModule, S3Module, AiIngestModule],
  controllers: [TemplatesController, SubmissionsController],
  providers: [
    TemplatesService,
    TemplateImportService,
    SubmissionDocumentsService,
    SubmissionsService,
    // «Crear con IA (PDF/foto)»: handler `data_collection_template` of the
    // global `ai-scan` queue (AiScanJobsModule and AIEngineModule are global);
    // pages and extraction come from the shared AiIngestModule.
    TemplateAiDraftService,
    BookingDataCollectionListener,
    BookingSnapshotListener,
  ],
  exports: [TemplatesService, SubmissionsService],
})
export class DataCollectionModule {}
