import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ResponseModule } from '@common/responses/response.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { IMPORT_ANALYZE_QUEUE } from './contracts/imports-contract';
import { ImportsController } from './imports.controller';
import { ImportRunsService } from './runs/import-runs.service';
import { ImportRunLimitsService } from './runs/import-run-limits.service';
import { ImportAnalyzeProcessor } from './analysis/import-analyze.processor';
import {
  ImportAnalysisPipeline,
  ImportAnalysisStubPipeline,
} from './analysis/import-analysis-pipeline';
import { ImportProgressPublisher } from './progress/import-progress.publisher';
import { ImportTargetRegistry } from './registry/import-target-registry';

/**
 * Universal importer (odd/tasks/importador-universal.md, S4 · S6 · S7).
 *
 * - `ImportTargetRegistry`: target adapters (products, customers, …) register
 *   themselves on it in `onModuleInit`.
 * - F0 · T0.5: runs, base endpoints and the isolated `import-analyze` queue.
 *   The analysis pipeline is a stub until f1-07 binds the real one to
 *   `ImportAnalysisPipeline`.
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
    BullModule.registerQueue({ name: IMPORT_ANALYZE_QUEUE }),
  ],
  controllers: [ImportsController],
  providers: [
    ImportTargetRegistry,
    ImportRunsService,
    ImportRunLimitsService,
    ImportAnalyzeProcessor,
    ImportProgressPublisher,
    { provide: ImportAnalysisPipeline, useClass: ImportAnalysisStubPipeline },
  ],
  exports: [ImportTargetRegistry, ImportRunsService, ImportProgressPublisher],
})
export class ImportsModule {}
