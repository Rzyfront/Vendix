import { PlanEmissionGateService } from '../subscriptions/services/plan-emission-gate.service';
import { Module, OnModuleInit, Optional } from '@nestjs/common';
import { BulkUploadsModule } from '../bulk-uploads/bulk-uploads.module';
import { BulkUploadHandlerRegistry } from '../bulk-uploads/bulk-upload-handler.registry';
import { EmployeesBulkJobHandler } from './employees/employees-bulk-job.handler';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createPayrollTools } from '../../../ai-engine/tools/domains/payroll.tools';
import { createPayrollVexTools } from '../../../ai-engine/tools/domains/payroll-vex.tools';
import { createCostCenterVexTools } from '../../../ai-engine/tools/domains/cost-center-vex.tools';
import { S3Service } from '../../../common/services/s3.service';
import { CostCentersController } from './cost-centers/cost-centers.controller';
import { CostCentersService } from './cost-centers/cost-centers.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { PayrollSettingsService } from '@common/services/payroll-settings.service';
import { StorePayrollSettingsModule } from './payroll-settings.module';
import { ReportsModule } from '../reports/reports.module';
import { PayrollReportsExportService } from '../reports/payroll/payroll-reports-export.service';
import { PayrollReportsService } from '../reports/payroll/payroll-reports.service';
import { ResponseModule } from '../../../common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { AuthModule } from '../../auth/auth.module';
import { S3Module } from '../../../common/services/s3.module';
import { PayrollTestSetModule } from './dian-test-set/payroll-test-set.module';
import { PayrollProviderModule } from './providers/payroll-provider.module';
import { EmployeesController } from './employees/employees.controller';
import { EmployeesService } from './employees/employees.service';
import { EmployeeFiscalProfileService } from './employees/employee-fiscal-profile.service';
import { EmployeesBulkController } from './employees/employees-bulk.controller';
import { EmployeesBulkService } from './employees/employees-bulk.service';
import { PayrollRunsController } from './payroll-runs/payroll-runs.controller';
import { PayrollRunsService } from './payroll-runs/payroll-runs.service';
import { PayrollFlowService } from './payroll-runs/payroll-flow.service';
import { PayrollCalculationService } from './calculation/payroll-calculation.service';
import { PayrollRulesService } from './calculation/payroll-rules.service';
import { PayrollRulesController } from './calculation/payroll-rules.controller';
import { PaystubController } from './paystubs/paystub.controller';
import { PaystubService } from './paystubs/paystub.service';
import { DefaultPanelUIService } from '../../../common/services/default-panel-ui.service';
import { AdvancesController } from './advances/advances.controller';
import { AdvancesService } from './advances/advances.service';
import { ExpensesModule } from '../expenses/expenses.module';
import { CashRegistersModule } from '../cash-registers/cash-registers.module';
import { NoveltiesController } from './novelties/novelties.controller';
import { NoveltiesService } from './novelties/novelties.service';
import { SettlementsController } from './settlements/settlements.controller';
import { SettlementsService } from './settlements/settlements.service';
import { SettlementCalculationService } from './settlements/settlement-calculation.service';
import { SettlementFlowService } from './settlements/settlement-flow.service';
import { PayrollBankExportService } from './bank-export/payroll-bank-export.service';
import { PilaReportController } from './pila/pila-report.controller';
import { PilaReportService } from './pila/pila-report.service';
import { BANK_BATCH_BUILDER_REGISTRY } from './bank-export/interfaces/bank-batch-builder.interface';
import { BancolombiaBatchBuilder } from './bank-export/builders/bancolombia-batch.builder';
import { DaviviendaBatchBuilder } from './bank-export/builders/davivienda-batch.builder';
import { createSettlementListTools } from '../../../ai-engine/tools/domains/store-lists-read.tools';

@Module({
  imports: [
    ResponseModule,
    // QUI-1399: un anticipo sale de la caja o del banco como el pago de un gasto.
    ExpensesModule,
    CashRegistersModule,
    BulkUploadsModule,
    PrismaModule,
    S3Module,
    PayrollProviderModule.register(),
    // Electronic payroll test set and activation (QUI-1427).
    PayrollTestSetModule,
    // FV3 · TV3: Vex reads/writes the minimal settings and exports the same
    // payroll reports. Neither module imports this one: no DI cycle.
    StorePayrollSettingsModule,
    ReportsModule,
    // Access link of the accounts created by the employee import.
    AuthModule,
  ],
  controllers: [
    EmployeesController,
    EmployeesBulkController,
    PayrollRunsController,
    PayrollRulesController,
    AdvancesController,
    NoveltiesController,
    SettlementsController,
    PaystubController,
    PilaReportController,
    // FV6 fix1: centros de costo de la tienda.
    CostCentersController,
  ],
  providers: [
    EmployeesService,
    EmployeeFiscalProfileService,
    EmployeesBulkService,
    EmployeesBulkJobHandler,
    PayrollRunsService,
    PayrollFlowService,
    PayrollCalculationService,
    PayrollRulesService,
    DefaultPanelUIService,
    AdvancesService,
    NoveltiesService,
    SettlementsService,
    SettlementCalculationService,
    SettlementFlowService,
    PaystubService,
    PayrollBankExportService,
    PilaReportService,
    CostCentersService,
    {
      provide: BANK_BATCH_BUILDER_REGISTRY,
      useFactory: () => [
        new BancolombiaBatchBuilder(),
        new DaviviendaBatchBuilder(),
      ],
    },
  ],
  exports: [
    EmployeesService,
    EmployeesBulkService,
    // Flujos: a rejected payroll approval request cancels the run.
    PayrollFlowService,
    PayrollRunsService,
    PayrollRulesService,
    AdvancesService,
    NoveltiesService,
    SettlementsService,
    // F7b: the organization drives the contract settlements flow.
    SettlementFlowService,
    PaystubService,
    PayrollBankExportService,
    CostCentersService,
  ],
})
export class PayrollModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly payrollRunsService: PayrollRunsService,
    private readonly payrollFlowService: PayrollFlowService,
    private readonly pilaReportService: PilaReportService,
    private readonly employeesService: EmployeesService,
    private readonly employeeFiscalProfileService: EmployeeFiscalProfileService,
    private readonly noveltiesService: NoveltiesService,
    private readonly advancesService: AdvancesService,
    private readonly settlementsService: SettlementsService,
    private readonly settlementFlowService: SettlementFlowService,
    private readonly payrollBankExportService: PayrollBankExportService,
    private readonly bulkJobRegistry: BulkUploadHandlerRegistry,
    private readonly employeesBulkJobHandler: EmployeesBulkJobHandler,
    private readonly payrollCalculationService: PayrollCalculationService,
    private readonly payrollRulesService: PayrollRulesService,
    private readonly paystubService: PaystubService,
    private readonly payrollSettingsService: PayrollSettingsService,
    private readonly payrollReportsExport: PayrollReportsExportService,
    private readonly payrollReports: PayrollReportsService,
    private readonly fiscalScopeService: FiscalScopeService,
    private readonly s3: S3Service,
    private readonly costCenters: CostCentersService,
    // FV0 · TV0.5: plan lock in the N3 previews (@Global SubscriptionsModule).
    @Optional() private readonly planEmissionGate?: PlanEmissionGateService,
  ) {}

  /**
   * Registra la familia payroll (F-50..F-70) para el agente. Vive aquí y no
   * en `AIEngineModule` porque ese módulo es `@Global()`: importar un
   * dominio por familia genera ciclos de dependencia. `AIToolRegistry` se
   * exporta global, así que la dependencia apunta del dominio al motor y este
   * módulo no importa nada extra.
   */
  onModuleInit(): void {
    // QUI-1009: carga masiva durable de empleados.
    this.bulkJobRegistry.register(this.employeesBulkJobHandler);

    this.toolRegistry.registerMany(
      createPayrollTools({
        payrollRunsService: this.payrollRunsService,
        payrollFlowService: this.payrollFlowService,
        pilaReportService: this.pilaReportService,
        employeesService: this.employeesService,
        employeeFiscalProfileService: this.employeeFiscalProfileService,
        noveltiesService: this.noveltiesService,
        advancesService: this.advancesService,
        settlementsService: this.settlementsService,
        settlementFlowService: this.settlementFlowService,
        payrollBankExportService: this.payrollBankExportService,
        planEmissionGate: this.planEmissionGate,
      }),
    );

    // FV3 · TV3: Vex en nómina (empleados, perfil de retención, crear nómina
    // con vista previa, configuración y exportaciones).
    this.toolRegistry.registerMany(
      createPayrollVexTools({
        employeesService: this.employeesService,
        employeeFiscalProfileService: this.employeeFiscalProfileService,
        payrollRunsService: this.payrollRunsService,
        payrollCalculationService: this.payrollCalculationService,
        payrollRulesService: this.payrollRulesService,
        payrollSettingsService: this.payrollSettingsService,
        fiscalScopeService: this.fiscalScopeService,
        payrollReportsExport: this.payrollReportsExport,
        paystubService: this.paystubService,
        s3: this.s3,
      }),
    );

    // FV6 · TV6 + fix1: Vex y el centro de costo (consulta, reporte,
    // exportación, crear y editar).
    this.toolRegistry.registerMany(
      createCostCenterVexTools({
        costCenters: this.costCenters,
        payrollReports: this.payrollReports,
        payrollReportsExport: this.payrollReportsExport,
        s3: this.s3,
      }),
    );
    this.toolRegistry.registerMany(
      createSettlementListTools({
        settlementsService: this.settlementsService,
      }),
    );
  }
}
