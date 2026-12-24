import { Module, OnModuleInit } from '@nestjs/common';
import { BulkUploadsModule } from '../bulk-uploads/bulk-uploads.module';
import { BullModule } from '@nestjs/bullmq';
import { ResponseModule } from '../../../common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { AiIngestModule } from '../../../common/ai-ingest/ai-ingest.module';
import { S3Module } from '../../../common/services/s3.module';
import { ModuleFlowGuard } from '../../../common/guards/module-flow.guard';

// Vexi (AI agent) — familia de herramientas contables de sólo lectura.
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createAccountingTools } from '../../../ai-engine/tools/domains/accounting.tools';
import { createFinanceOpsTools } from '../../../ai-engine/tools/domains/finance-ops.tools';
import { createJournalVexTools } from '../../../ai-engine/tools/domains/journal-vex.tools';
import { S3Service } from '../../../common/services/s3.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  DEFAULT_STORE_TIMEZONE,
  resolveStoreTimezone,
} from '../../../common/utils/store-timezone.util';

// Chart of Accounts
import { ChartOfAccountsController } from './chart-of-accounts/chart-of-accounts.controller';
import { ChartOfAccountsService } from './chart-of-accounts/chart-of-accounts.service';
import { DefaultChartOfAccountsSeederService } from '../../../common/services/default-chart-of-accounts-seeder.service';

// Journal Entries
import { JournalEntriesController } from './journal-entries/journal-entries.controller';
import { ThirdPartiesController } from './third-parties/third-parties.controller';
import { JournalEntriesService } from './journal-entries/journal-entries.service';
import { JournalEntryFlowService } from './journal-entries/journal-entry-flow.service';

// Fiscal Periods
import { FiscalPeriodsController } from './fiscal-periods/fiscal-periods.controller';
import { FiscalPeriodsService } from './fiscal-periods/fiscal-periods.service';
import { FiscalPeriodLifecycleService } from './fiscal-periods/fiscal-period-lifecycle.service';

// Reports
import { AccountingReportsController } from './reports/accounting-reports.controller';
import { AccountingReportsService } from './reports/accounting-reports.service';
import { ReportFilterLabelsService } from '../analytics/services/report-filter-labels.service';
import { UnpostedDocumentsService } from './reports/unposted-documents.service';
import { InventoryReconciliationService } from './reports/inventory-reconciliation.service';

// Account Mappings
import { AccountMappingController } from './account-mappings/account-mapping.controller';
import { AccountMappingService } from './account-mappings/account-mapping.service';

// Auto Entries
import { AutoEntryService } from './auto-entries/auto-entry.service';
import { AccountingEventsListener } from './auto-entries/accounting-events.listener';
// Plan Despacho Economía — FASE 5 paso 17. Listener de liquidación de ruta.
import { DispatchSettlementListener } from './listeners/dispatch-settlement.listener';
// AccountsPayableService lo consume DispatchSettlementListener (CxP transportador).
import { AccountsPayableModule } from '../accounts-payable/accounts-payable.module';
import {
  AccountingEntryFailureService,
  ACCOUNTING_ENTRY_RETRY_QUEUE,
} from './auto-entries/accounting-entry-failure.service';
import { AccountingEntryRetryProcessor } from './auto-entries/processors/accounting-entry-retry.processor';
import { ManualRefundDeliveryService } from './auto-entries/manual-refund-delivery.service';
import { EntryFailuresController } from './auto-entries/entry-failures.controller';
import { PlatformOrgService } from '../../../common/services/platform-org.service';

// Bank Reconciliation
import { BankAccountsController } from './bank-reconciliation/bank-accounts.controller';
import { BankAccountsService } from './bank-reconciliation/bank-accounts.service';
import { BankTransactionsController } from './bank-reconciliation/bank-transactions.controller';
import { BankTransactionsService } from './bank-reconciliation/bank-transactions.service';
import { BankStatementsController } from './bank-reconciliation/bank-statements.controller';
import { BankStatementsService } from './bank-reconciliation/bank-statements.service';
import { StatementAiReaderService } from './bank-reconciliation/statement-ai-reader.service';
import { ReconciliationController } from './bank-reconciliation/reconciliation.controller';
import { ReconciliationService } from './bank-reconciliation/reconciliation.service';
import { ReconciliationMatchingService } from './bank-reconciliation/reconciliation-matching.service';
import { BankReconciliationAccessService } from './bank-reconciliation/bank-reconciliation-access.service';
import { StatementReconciliationService } from './bank-reconciliation/statement-reconciliation.service';
import { ReconciliationAdjustmentsService } from './bank-reconciliation/reconciliation-adjustments.service';
import { ReconciliationCauseAiService } from './bank-reconciliation/reconciliation-cause-ai.service';
import { DigitalPaymentMatcherService } from './bank-reconciliation/digital-payment-matcher.service';
import { UnassignedPaymentsController } from './bank-reconciliation/unassigned-payments.controller';
import { UnassignedPaymentsService } from './bank-reconciliation/unassigned-payments.service';

// Bank Reconciliation Parsers
import { StatementReaderService } from './bank-reconciliation/parsers/statement-reader.service';
import { StatementParserFactory } from './bank-reconciliation/parsers/statement-parser.factory';
import { CsvStatementParser } from './bank-reconciliation/parsers/csv-statement.parser';
import { OfxStatementParser } from './bank-reconciliation/parsers/ofx-statement.parser';
import { Mt940StatementParser } from './bank-reconciliation/parsers/mt940-statement.parser';

// Budgets
import { BudgetsController } from './budgets/budgets.controller';
import { BudgetsService } from './budgets/budgets.service';
import { BudgetVarianceService } from './budgets/budget-variance.service';

// Consolidation
import { ConsolidationController } from './consolidation/consolidation.controller';
import { ConsolidationService } from './consolidation/consolidation.service';
import { IntercompanyDetectionService } from './consolidation/intercompany-detection.service';
import { ConsolidatedReportsService } from './consolidation/consolidated-reports.service';

// Fixed Assets
import { FixedAssetsController } from './fixed-assets/fixed-assets.controller';
import { FixedAssetCategoriesController } from './fixed-assets/fixed-asset-categories.controller';
import { FixedAssetsService } from './fixed-assets/fixed-assets.service';
import { FixedAssetCategoriesService } from './fixed-assets/fixed-asset-categories.service';
import { DepreciationCalculatorService } from './fixed-assets/depreciation-calculator.service';
import {
  createBudgetListTools,
  createFixedAssetCategoryTools,
} from '../../../ai-engine/tools/domains/accounting-lists.tools';

@Module({
  imports: [
    ResponseModule,
    BulkUploadsModule,
    PrismaModule,
    S3Module,
    AccountsPayableModule,
    AiIngestModule,
    BullModule.registerQueue({ name: ACCOUNTING_ENTRY_RETRY_QUEUE }),
  ],
  controllers: [
    ChartOfAccountsController,
    EntryFailuresController,
    JournalEntriesController,
    ThirdPartiesController,
    FiscalPeriodsController,
    AccountingReportsController,
    AccountMappingController,
    BankAccountsController,
    BankTransactionsController,
    BankStatementsController,
    ReconciliationController,
    UnassignedPaymentsController,
    BudgetsController,
    ConsolidationController,
    FixedAssetsController,
    FixedAssetCategoriesController,
  ],
  providers: [
    ModuleFlowGuard,
    ChartOfAccountsService,
    DefaultChartOfAccountsSeederService,
    JournalEntriesService,
    JournalEntryFlowService,
    FiscalPeriodsService,
    FiscalPeriodLifecycleService,
    AccountingReportsService,
    ReportFilterLabelsService,
    UnpostedDocumentsService,
    InventoryReconciliationService,
    AccountMappingService,
    AutoEntryService,
    AccountingEventsListener,
    AccountingEntryFailureService,
    ManualRefundDeliveryService,
    DispatchSettlementListener,
    AccountingEntryRetryProcessor,
    PlatformOrgService,
    BankAccountsService,
    BankTransactionsService,
    BankStatementsService,
    StatementReaderService,
    StatementAiReaderService,
    ReconciliationService,
    ReconciliationMatchingService,
    BankReconciliationAccessService,
    StatementReconciliationService,
    ReconciliationAdjustmentsService,
    ReconciliationCauseAiService,
    DigitalPaymentMatcherService,
    UnassignedPaymentsService,
    StatementParserFactory,
    CsvStatementParser,
    OfxStatementParser,
    Mt940StatementParser,
    BudgetsService,
    BudgetVarianceService,
    ConsolidationService,
    IntercompanyDetectionService,
    ConsolidatedReportsService,
    FixedAssetsService,
    FixedAssetCategoriesService,
    DepreciationCalculatorService,
  ],
  exports: [
    ChartOfAccountsService,
    DefaultChartOfAccountsSeederService,
    JournalEntriesService,
    JournalEntryFlowService,
    FiscalPeriodsService,
    FiscalPeriodLifecycleService,
    AccountingReportsService,
    AccountMappingService,
    AutoEntryService,
    ManualRefundDeliveryService,
    BankAccountsService,
    BankTransactionsService,
    ReconciliationService,
    ReconciliationMatchingService,
    DigitalPaymentMatcherService,
    UnassignedPaymentsService,
    BudgetsService,
    BudgetVarianceService,
    ConsolidationService,
    IntercompanyDetectionService,
    ConsolidatedReportsService,
    FixedAssetsService,
    FixedAssetCategoriesService,
    DepreciationCalculatorService,
  ],
})
export class AccountingModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly reportsService: AccountingReportsService,
    private readonly fiscalPeriodsService: FiscalPeriodsService,
    private readonly journalEntriesService: JournalEntriesService,
    private readonly entryFlowService: JournalEntryFlowService,
    private readonly chartOfAccountsService: ChartOfAccountsService,
    private readonly fiscalScopeService: FiscalScopeService,
    private readonly accountMappingService: AccountMappingService,
    private readonly entryFailureService: AccountingEntryFailureService,
    private readonly fixedAssetsService: FixedAssetsService,
    private readonly budgetVarianceService: BudgetVarianceService,
    private readonly reconciliationService: ReconciliationService,
    private readonly reconciliationMatchingService: ReconciliationMatchingService,
    private readonly consolidationService: ConsolidationService,
    private readonly s3: S3Service,
    private readonly storePrisma: StorePrismaService,
    private readonly budgetsService: BudgetsService,
    private readonly fixedAssetCategoriesService: FixedAssetCategoriesService,
  ) {}

  /**
   * Registra la familia contable de Vexi desde el dominio que posee los datos.
   * `AIToolRegistry` se exporta desde el `@Global() AIEngineModule`, así que la
   * dependencia apunta dominio → motor y no al revés: importar AccountingModule
   * dentro de un módulo global sería un generador de ciclos.
   *
   * Se inyectan los servicios del dominio (no Prisma crudo) porque son ellos
   * los que resuelven la entidad contable / `fiscal_scope` correcta. Desde el
   * paso 15 ni siquiera la etiqueta de `accounting_entities` se lee directa:
   * la resuelve `FiscalScopeService.findAccountingEntityDescription`.
   */
  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createAccountingTools({
        reportsService: this.reportsService,
        fiscalPeriodsService: this.fiscalPeriodsService,
        journalEntriesService: this.journalEntriesService,
        entryFlowService: this.entryFlowService,
        chartOfAccountsService: this.chartOfAccountsService,
        fiscalScopeService: this.fiscalScopeService,
        accountMappingService: this.accountMappingService,
        entryFailureService: this.entryFailureService,
      }),
    );
    // FV2 · TV2: Vex en asientos, trazabilidad y libros auxiliares (lecturas
    // y exportaciones sobre los mismos servicios de las pantallas FT1/FT2).
    this.toolRegistry.registerMany(
      createJournalVexTools({
        journalEntriesService: this.journalEntriesService,
        reportsService: this.reportsService,
        s3: this.s3,
        storeTimezone: (store_id) =>
          store_id
            ? resolveStoreTimezone(this.storePrisma, store_id)
            : Promise.resolve(DEFAULT_STORE_TIMEZONE),
      }),
    );
    // Paso 12 track B: familia finance-ops (F-95..F-100). Mismo módulo dueño,
    // sin imports nuevos: los 5 services ya se proveen aquí.
    this.toolRegistry.registerMany(
      createFinanceOpsTools({
        fixedAssetsService: this.fixedAssetsService,
        budgetVarianceService: this.budgetVarianceService,
        reconciliationService: this.reconciliationService,
        reconciliationMatchingService: this.reconciliationMatchingService,
        consolidationService: this.consolidationService,
      }),
    );
    this.toolRegistry.registerMany(
      createBudgetListTools({
        budgetsService: this.budgetsService,
        fiscalPeriodsService: this.fiscalPeriodsService,
        chartOfAccountsService: this.chartOfAccountsService,
      }),
    );
    this.toolRegistry.registerMany(
      createFixedAssetCategoryTools({
        fixedAssetCategoriesService: this.fixedAssetCategoriesService,
      }),
    );
  }
}
