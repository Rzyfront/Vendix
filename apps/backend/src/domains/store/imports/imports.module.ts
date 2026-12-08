import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ResponseModule } from '@common/responses/response.module';
import { IMPORT_ANALYZE_QUEUE } from './contracts/imports-contract';
import { ImportsController } from './imports.controller';
import { ImportRunsService } from './runs/import-runs.service';
import { ImportRunLimitsService } from './runs/import-run-limits.service';
import { ImportAnalyzeProcessor } from './analysis/import-analyze.processor';
import {
  ImportAnalysisPipeline,
  ImportAnalysisStubPipeline,
} from './analysis/import-analysis-pipeline';
import { ImportTargetRegistry } from './registry/import-target-registry';

/**
 * Universal importer (odd/tasks/importador-universal.md, S4 · S7).
 *
 * - `ImportTargetRegistry`: target adapters (products, customers, …) register
 *   themselves on it in `onModuleInit`.
 * - F0 · T0.5: runs, base endpoints and the isolated `import-analyze` queue.
 *   The analysis pipeline is a stub until f1-07 binds the real one to
 *   `ImportAnalysisPipeline`.
 *
 * `StorePrismaService`, Redis and `AuditService` come from global modules, so
 * they are not redeclared here (prisma-singleton audit).
 */
@Module({
  imports: [
    ResponseModule,
    BullModule.registerQueue({ name: IMPORT_ANALYZE_QUEUE }),
  ],
  controllers: [ImportsController],
  providers: [
    ImportTargetRegistry,
    ImportRunsService,
    ImportRunLimitsService,
    ImportAnalyzeProcessor,
    { provide: ImportAnalysisPipeline, useClass: ImportAnalysisStubPipeline },
  ],
  exports: [ImportTargetRegistry, ImportRunsService],
})
export class ImportsModule {}
