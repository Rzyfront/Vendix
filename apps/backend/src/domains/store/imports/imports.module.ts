import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ResponseModule } from '@common/responses/response.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { AiIngestModule } from '@common/ai-ingest/ai-ingest.module';
import {
  IMPORT_ANALYZE_AI_QUEUE,
  IMPORT_ANALYZE_QUEUE,
  IMPORT_APPLY_QUEUE,
} from './contracts/imports-contract';
import { ImportArchiveAttachmentsController } from './archive/attachments/import-archive-attachments.controller';
import { ImportArchiveAttachmentsRepository } from './archive/attachments/import-archive-attachments.repository';
import { ImportArchiveAttachmentsService } from './archive/attachments/import-archive-attachments.service';
import { ImportArchiveBackfillRepository } from './archive/backfill/import-archive-backfill.repository';
import { ImportArchiveBackfillService } from './archive/backfill/import-archive-backfill.service';
import { ImportArchiveErasureController } from './archive/erasure/import-archive-erasure.controller';
import { ImportArchiveErasureRepository } from './archive/erasure/import-archive-erasure.repository';
import { ImportArchiveSetErasureService } from './archive/erasure/import-archive-set-erasure.service';
import { ImportArchiveStoreLock } from './archive/erasure/import-archive-store-lock';
import { ImportPersonErasureService } from './archive/erasure/import-person-erasure.service';
import { ImportArchiveModule } from './archive/import-archive.module';
import { ImportArchiveController } from './archive/import-archive.controller';
import { ImportArchiveExportProcessor } from './archive/import-archive-export.processor';
import { IMPORT_ARCHIVE_EXPORT_QUEUE, ImportArchiveExportService } from './archive/import-archive-export.service';
import { ImportArchiveQueryService } from './archive/import-archive-query.service';
import { ImportFromArchiveController } from './archive/import-from-archive.controller';
import { ImportFromArchiveService } from './archive/import-from-archive.service';
import { CustomerSalesHistoryController } from './archive/sales-history/customer-sales-history.controller';
import { CustomerSalesHistoryService } from './archive/sales-history/customer-sales-history.service';
import { ImportSourceArchiveController } from './archive/import-source-archive.controller';
import { ImportAiModule } from './ai/import-ai.module';
import { ImportsController } from './imports.controller';
import { ImportRunsService } from './runs/import-runs.service';
import { ImportRunLimitsService } from './runs/import-run-limits.service';
import { ImportAnalyzeProcessor } from './analysis/import-analyze.processor';
import { ImportAnalyzeAiProcessor } from './analysis/import-analyze-ai.processor';
import { ImportAnalysisPipeline } from './analysis/import-analysis-pipeline';
import { ImportFastLanePipeline } from './analysis/import-fast-lane.pipeline';
import { ImportTableAnalysisService } from './analysis/import-table-analysis.service';
import {
  ImportAnalysisAlertPort,
  ImportCascadePort,
  ImportDecisionCardsPort,
  ImportStagingWriterPort,
  ImportStoredSourcePort,
} from './analysis/import-analysis.ports';
import { ImportCascadeService } from './classify/cascade/import-cascade.service';
import { IMPORT_CASCADE_PROVIDERS } from './classify/cascade/import-cascade.providers';
import { IMPORT_SOURCE_PROFILE_PROVIDERS } from './classify/catalog/source-profile-catalog';
import { ImportStagingDecisionsService } from './staging/import-staging-decisions.service';
import { ImportStagingWriterService } from './staging/import-staging-writer.service';
import { ImportAnalysisRunWriter } from './analysis/import-analysis-run.writer';
import { ImportRereadRescueService } from './analysis/import-reread-rescue.service';
import { AiEstimatePort } from './analysis/ai-estimate.port';
import { ImportAiLaneReader } from './analysis/import-ai-lane-reader';
import { AiConsentService } from './ai/ai-consent.service';
import { PageRereadService } from './extract/document/page-reread.service';
import { ImportAiController } from './ai/import-ai.controller';
import { ImportAiCostEstimator } from './ai/import-ai-cost-estimator';
import {
  GenericDocumentExtractor,
  ImportAiReadPause,
} from './extract/document/generic-document.extractor';
import { AiPauseService } from './analysis/ai-pause.service';
import { ImportAiTablesService } from './analysis/import-ai-tables.service';
import { ImportAiLaneDispatcher } from './analysis/import-ai-lane.dispatcher';
import { ImportAiLaneSlotsService } from './analysis/import-ai-lane-slots.service';
import { ImportProgressPublisher } from './progress/import-progress.publisher';
import { ImportTargetRegistry } from './registry/import-target-registry';
import { InventoryAdjustmentsModule } from '../inventory/adjustments/inventory-adjustments.module';
import { InventoryAdjustmentsImportTargetsRegistrar } from './adapters/inventory-adjustments-import-targets.registrar';
import { ImportCleanupModule } from './cleanup/import-cleanup.module';
import { PlatformAlertService } from '@common/platform-alerts/platform-alert.service';
import { ImportSplitController } from './split/import-split.controller';
import { ImportPeriodsStage } from './split/import-periods.rules';
import { ImportSplitStage } from './split/import-split.rules';
import { ImportYearSplitService } from './runs/import-year-split.service';
import { ImportSplitService } from './split/import-split.service';
import { ImportIngestModule } from './ingest/import-ingest.module';
import { ImportDuplicateFileCheck } from './ingest/duplicate-file.check';
import { ImportIngestService } from './ingest/import-ingest.service';
import { IMPORT_STAGING_EXPORTS, IMPORT_STAGING_PROVIDERS } from './staging/import-staging.providers';
import { ImportApplyLauncher } from './staging/import-apply-launcher';
import { ImportApplyLockService } from './apply/import-apply-lock.service';
import { ImportApplyRepository } from './apply/import-apply.repository';
import { ImportApplyRunner } from './apply/import-apply.runner';
import { ImportApplyProcessor } from './apply/import-apply.processor';
import { ImportApplyQueueLauncher } from './apply/import-apply.launcher';
import { IMPORT_APPLY_PORT_PROVIDERS } from './apply/import-apply.providers';
import {
  BullImportApplyJobProbe,
  ImportApplyJobProbe,
  ImportApplyReconciler,
} from './apply/import-apply.reconciler';
import { ImportRunTransitionHooks } from './runs/import-run-hooks';
import { ImportRunOutcomesService } from './runs/import-run-outcomes.service';
import { ImportRunControlService } from './runs/import-run-control.service';
import { ImportRowOutcomesController } from './outcomes/import-row-outcomes.controller';
import { ImportRowOutcomesService } from './outcomes/import-row-outcomes.service';
import { ImportHistoryController } from './history/import-history.controller';
import { ImportHistoryService } from './history/import-history.service';
import { ImportReportsController } from './reports/import-reports.controller';
import { ReconciliationController } from './reports/migration-reconciliation/reconciliation.controller';
import { ReconciliationService } from './reports/migration-reconciliation/reconciliation.service';
import { ImportReportsService } from './reports/import-reports.service';
import { ImportRevertsController } from './revert/import-reverts.controller';
import {
  IMPORT_REVERT_PROVIDERS,
  ImportRevertEngine,
  ImportRevertService,
} from './revert/import-revert.service';
import { ImportRevertRecovery, ImportRevertRunner } from './revert/import-revert.runner';
import { AccountingModule } from '../accounting/accounting.module';
import { OpeningBalancesImportTargetsRegistrar } from './adapters/accounting/opening-balances.import-target';
import { ImportStockEntryCheck } from './accounting/import-stock-entry.check';
import { AgentImportCounterService } from './vex/agent-import-counter.service';
import { ImportToolsRegistrar } from './vex/import-tools.registrar';
import { ImportVexEligibility } from './vex/import-vex-eligibility';

/**
 * Universal importer (odd/tasks/importador-universal.md, S4 · S6 · S7).
 *
 * - `ImportTargetRegistry`: target adapters (products, customers, …) register
 *   themselves on it in `onModuleInit`.
 * - Two analysis lanes (u2-03, §3.2), both restoring the tenant with
 *   `runIsolated`: `import-analyze` (fast: E0–E2 and stages 4–7, never AI)
 *   and `import-analyze-ai` (AI reading, enqueued only by
 *   `ImportAiLaneDispatcher` once `ai_consent` exists). `AiEstimatePort`
 *   is `ImportAiCostEstimator` (u4-04); `ImportAiLaneReader` is the
 *   generic document reader of u4-02 (`extract/document/`), and
 *   `ImportAiReadPause` is `AiPauseService` (u4-05: pause, `ai-resume`, the
 *   resume barrier of the deferred jobs and the actions of the pauses).
 * - u6-24: stages 3–7 of the fast lane (`ImportTableAnalysisService`): the
 *   cascade (`IMPORT_CASCADE_PROVIDERS`, on the same registry the adapters
 *   fill) with the source-system profiles (`IMPORT_SOURCE_PROFILE_PROVIDERS`)
 *   and the staging, through the ports of `analysis/import-analysis.ports.ts`.
 *   With the cascade mounted, the load also remembers the confirmed mapping.
 * - u4-09: the tables the AI read go through that same cascade
 *   (`ImportAiTablesService`), when the read closes or stops half way.
 * - u4-06: `POST …/pages/reread` and the page viewer (`PageRereadService`).
 * - u4-04: `POST …/ai-read` (`ImportAiController`, `AiConsentService`) and
 *   the live `ai_consent` of the run view.
 * - u2-04: staging, decisions and the editable preview API
 *   (`staging/`, `IMPORT_STAGING_PROVIDERS`); sources come through
 *   `ImportIngestModule` (u1-03) and `ai_plan_enabled` from `ImportAiModule`.
 * - u2-05: the load (`apply/`): queue `import-apply`, its runner and the
 *   cross locks with the legacy jobs (`ImportApplyLockService`, exported for
 *   the reconciler of u2-07). `ImportApplyQueueLauncher` replaces the
 *   placeholder launcher of u2-04 (declared after the staging providers, so
 *   it wins the token).
 * - u2-07: state machine services. `ImportRunOutcomesService` is bound to
 *   the post-move seam `ImportRunTransitionHooks` (bell to the author and
 *   `import.run.finished`); `ImportRunControlService` cancels in every
 *   status, closes a `partial` and creates the «Corregir ahora»
 *   child; `ImportApplyReconciler` (every minute, worker only) recovers dead
 *   loads, approvals past their life and expired drafts.
 * - u2-08: downloads «lo importado» and «filas con error» (`reports/`).
 * - u6-13: the report that compares a migration with the previous system
 *   (`reports/migration-reconciliation/`): its totals are kept when the load
 *   ends; behind `IMPORT_ENABLED_SCOPE.reconciliation`.
 * - u3-13: the undo engine (`revert/`): preview, start, status and approval
 *   request (`ImportRevertsController`), its job inside `import-apply`
 *   (routed by name in `ImportApplyProcessor`, same locks), the recovery of
 *   dead undos and the D-1 notice `import_undo_expiring` (worker crons).
 * - u6-21: the result of every row and the count of a run (`outcomes/`),
 *   written by the load and never purged with the staging.
 * - u6-22: the initial stock of what the run creates and its entries
 *   (`ImportStockEntryCheck`, `stock_entry` of the run view).
 * - u6-01: the kept original (`archive/`): copied before «Importar», then
 *   downloaded or deleted by `ImportSourceArchiveController`.
 * - u6-02: the historical archive (`archive/import-archive-writer.service.ts`):
 *   every row of the file, written after the load by a job of `import-apply`.
 * - u6-04: what it keeps, only to consult it (`ImportArchiveController`): sets,
 *   rows and their Excel, made in its own queue `import-archive-export`.
 * - u6-16: the archive of the imports made before u6-02 (`archive/backfill/`,
 *   every minute, worker only) and «Importar ahora»
 *   (`ImportFromArchiveController`): a new import of a kept original.
 * - u6-14: its attachments (`archive/attachments/`, a ZIP with PDFs and images)
 *   and what is deleted of it (`archive/erasure/`): a whole set or the data of a
 *   person. One change per store at a time (`ImportArchiveStoreLock`).
 * - u6-06: the sales it keeps, in the profile of their customer
 *   (`CustomerSalesHistoryController`).
 * - u5-05: the one history of the store (`history/`): imports plus the
 *   legacy loads, read-only.
 * - u5-10: the repeated file (`ImportDuplicateFileCheck`): `duplicate_of` of
 *   the run view and the 409 of a file another open import already has.
 * - u6-25: the stock target (`inventory_adjustments`) registers here; it also
 *   loads the «Cantidad» of a Products table. Products, customers, suppliers
 *   and members register from `BulkImportModule`, which owns their writers.
 * - u3-10: the opening balances target registers here; it stays deferred
 *   (`IMPORT_DEFERRED_KINDS`) until O5.
 * - u5-11: the Vex tools (`vex/`). The playbook `importar-datos.md` names them,
 *   so the backend does not boot without this provider; they stay hidden until O5.
 * - u5-12a: what an assistant may load from the chat (`ImportVexEligibility`)
 *   and its rows per conversation (`AgentImportCounterService`, exported for
 *   the legacy loads of u5-12b).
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
    // Release of the kept originals (`ImportSourceArchiveService`, u6-01).
    ImportCleanupModule,
    // Historical archive (u6-02): its job runs in `ImportApplyProcessor`.
    ImportArchiveModule,
    // Writer of the stock target (`InventoryAdjustmentsService`).
    InventoryAdjustmentsModule,
    // Accounts of the initial stock (`AccountMappingService`, u6-22) and the
    // journal writer, periods and mappings of the opening balances (u3-10).
    AccountingModule,
    BullModule.registerQueue(
      { name: IMPORT_ANALYZE_QUEUE },
      { name: IMPORT_ANALYZE_AI_QUEUE },
      { name: IMPORT_APPLY_QUEUE },
      { name: IMPORT_ARCHIVE_EXPORT_QUEUE },
    ),
  ],
  // `ImportHistoryController` and `ImportArchiveController` go first: `GET
  // store/imports/history` and `…/archive` must win over `GET
  // store/imports/:public_id` (Express resolves in order).
  controllers: [
    ImportHistoryController,
    ImportArchiveController,
    ImportFromArchiveController,
    ImportArchiveAttachmentsController,
    ImportArchiveErasureController,
    CustomerSalesHistoryController,
    ImportsController,
    ImportReportsController,
    ReconciliationController,
    ImportAiController,
    ImportSplitController,
    ImportSourceArchiveController,
    ImportRowOutcomesController,
    ImportRevertsController,
  ],
  providers: [
    ImportTargetRegistry,
    ImportRunsService,
    ImportRunLimitsService,
    ImportAnalyzeProcessor,
    ImportAnalyzeAiProcessor,
    ImportProgressPublisher,
    ImportAnalysisRunWriter,
    ImportRereadRescueService,
    ImportAiLaneSlotsService,
    ImportAiLaneDispatcher,
    { provide: ImportAnalysisPipeline, useClass: ImportFastLanePipeline },
    ...IMPORT_CASCADE_PROVIDERS,
    ...IMPORT_SOURCE_PROFILE_PROVIDERS,
    ImportTableAnalysisService,
    { provide: ImportCascadePort, useExisting: ImportCascadeService },
    { provide: ImportStagingWriterPort, useExisting: ImportStagingWriterService },
    { provide: ImportDecisionCardsPort, useExisting: ImportStagingDecisionsService },
    { provide: ImportStoredSourcePort, useExisting: ImportIngestService },
    { provide: ImportAnalysisAlertPort, useExisting: PlatformAlertService },
    { provide: AiEstimatePort, useClass: ImportAiCostEstimator },
    AiConsentService,
    PageRereadService,
    { provide: ImportAiLaneReader, useClass: GenericDocumentExtractor },
    ImportAiTablesService,
    AiPauseService,
    { provide: ImportAiReadPause, useExisting: AiPauseService },
    ...IMPORT_STAGING_PROVIDERS,
    ImportApplyRepository,
    ImportApplyLockService,
    ImportApplyRunner,
    ImportApplyProcessor,
    ...IMPORT_APPLY_PORT_PROVIDERS,
    { provide: ImportApplyLauncher, useClass: ImportApplyQueueLauncher },
    ImportRunOutcomesService,
    { provide: ImportRunTransitionHooks, useExisting: ImportRunOutcomesService },
    ImportRunControlService,
    { provide: ImportApplyJobProbe, useClass: BullImportApplyJobProbe },
    ImportApplyReconciler,
    ImportReportsService,
    ReconciliationService,
    ...IMPORT_REVERT_PROVIDERS,
    ImportRevertEngine,
    ImportRevertService,
    ImportRevertRunner,
    ImportRevertRecovery,
    ImportRowOutcomesService,
    ImportStockEntryCheck,
    ImportHistoryService,
    ImportDuplicateFileCheck,
    ImportArchiveQueryService,
    CustomerSalesHistoryService,
    ImportArchiveExportService,
    ImportArchiveExportProcessor,
    ImportArchiveBackfillRepository,
    ImportArchiveBackfillService,
    ImportFromArchiveService,
    ImportArchiveStoreLock,
    ImportArchiveAttachmentsRepository,
    ImportArchiveAttachmentsService,
    ImportArchiveErasureRepository,
    ImportArchiveSetErasureService,
    ImportPersonErasureService,
    InventoryAdjustmentsImportTargetsRegistrar,
    OpeningBalancesImportTargetsRegistrar,
    AgentImportCounterService,
    ImportVexEligibility,
    ImportToolsRegistrar,
    ImportSplitService,
    { provide: ImportSplitStage, useExisting: ImportSplitService },
    ImportYearSplitService,
    { provide: ImportPeriodsStage, useExisting: ImportYearSplitService },
  ],
  exports: [
    ImportTargetRegistry,
    ImportRunsService,
    ImportProgressPublisher,
    ImportAiLaneDispatcher,
    ...IMPORT_STAGING_EXPORTS,
    ImportApplyLockService,
    ImportRunControlService,
    AgentImportCounterService,
  ],
})
export class ImportsModule {}
