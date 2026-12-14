import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ResponseModule } from '@common/responses/response.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { AiIngestModule } from '@common/ai-ingest/ai-ingest.module';
import {
  IMPORT_ANALYZE_AI_QUEUE,
  IMPORT_ANALYZE_QUEUE,
} from './contracts/imports-contract';
import { ImportAiModule } from './ai/import-ai.module';
import { ImportsController } from './imports.controller';
import { ImportRunsService } from './runs/import-runs.service';
import { ImportRunLimitsService } from './runs/import-run-limits.service';
import { ImportAnalyzeProcessor } from './analysis/import-analyze.processor';
import { ImportAnalyzeAiProcessor } from './analysis/import-analyze-ai.processor';
import { ImportAnalysisPipeline } from './analysis/import-analysis-pipeline';
import { ImportFastLanePipeline } from './analysis/import-fast-lane.pipeline';
import { ImportAnalysisRunWriter } from './analysis/import-analysis-run.writer';
import { AiEstimatePort, NoImportAiEstimate } from './analysis/ai-estimate.port';
import { ImportAiLaneReader } from './analysis/import-ai-lane-reader';
import {
  GenericDocumentExtractor,
  ImportAiReadPause,
  StateImportAiReadPause,
} from './extract/document/generic-document.extractor';
import { ImportAiLaneDispatcher } from './analysis/import-ai-lane.dispatcher';
import { ImportAiLaneSlotsService } from './analysis/import-ai-lane-slots.service';
import { ImportProgressPublisher } from './progress/import-progress.publisher';
import { ImportTargetRegistry } from './registry/import-target-registry';
import { ImportIngestModule } from './ingest/import-ingest.module';
import { IMPORT_STAGING_EXPORTS, IMPORT_STAGING_PROVIDERS } from './staging/import-staging.providers';
import { ImportReportsController } from './reports/import-reports.controller';
import { ImportReportsService } from './reports/import-reports.service';

/**
 * Universal importer (odd/tasks/importador-universal.md, S4 · S6 · S7).
 *
 * - `ImportTargetRegistry`: target adapters (products, customers, …) register
 *   themselves on it in `onModuleInit`.
 * - Two analysis lanes (u2-03, §3.2), both restoring the tenant with
 *   `runIsolated`: `import-analyze` (fast: E0–E2 and stages 4–7, never AI)
 *   and `import-analyze-ai` (AI reading, enqueued only by
 *   `ImportAiLaneDispatcher` once `ai_consent` exists). `AiEstimatePort`
 *   is a placeholder until u4-04 binds its own; `ImportAiLaneReader` is the
 *   generic document reader of u4-02 (`extract/document/`), and
 *   `ImportAiReadPause` only moves the run until u4-05 binds the full pause.
 * - u2-04: staging, decisions and the editable preview API
 *   (`staging/`, `IMPORT_STAGING_PROVIDERS`); sources come through
 *   `ImportIngestModule` (u1-03) and `ai_plan_enabled` from `ImportAiModule`.
 * - u2-08: downloads «lo importado» and «filas con error» (`reports/`).
 * - Progress (§5, S6): `ImportProgressPublisher` sends `import.progress`
 *   through `NotificationsSseService.pushToUser` (the starting user's subject
 *   only).
 *
 * `StorePrismaService`, Redis and `AuditService` come from global modules, so
 * they are not redeclared here (prisma-singleton audit).
 */
@Module({
  imports: [
    ResponseModule,
    NotificationsModule,
    AiIngestModule,
    ImportIngestModule,
    ImportAiModule,
    BullModule.registerQueue(
      { name: IMPORT_ANALYZE_QUEUE },
      { name: IMPORT_ANALYZE_AI_QUEUE },
    ),
  ],
  controllers: [ImportsController, ImportReportsController],
  providers: [
    ImportTargetRegistry,
    ImportRunsService,
    ImportRunLimitsService,
    ImportAnalyzeProcessor,
    ImportAnalyzeAiProcessor,
    ImportProgressPublisher,
    ImportAnalysisRunWriter,
    ImportAiLaneSlotsService,
    ImportAiLaneDispatcher,
    { provide: ImportAnalysisPipeline, useClass: ImportFastLanePipeline },
    { provide: AiEstimatePort, useClass: NoImportAiEstimate },
    { provide: ImportAiLaneReader, useClass: GenericDocumentExtractor },
    { provide: ImportAiReadPause, useClass: StateImportAiReadPause },
    ...IMPORT_STAGING_PROVIDERS,
    ImportReportsService,
  ],
  exports: [
    ImportTargetRegistry,
    ImportRunsService,
    ImportProgressPublisher,
    ImportAiLaneDispatcher,
    ...IMPORT_STAGING_EXPORTS,
  ],
})
export class ImportsModule {}
