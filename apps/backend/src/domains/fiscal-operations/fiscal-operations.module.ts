import { Module, OnModuleInit, Optional } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { ResponseModule } from '../../common/responses/response.module';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';

// Vexi (AI agent) — familia fiscal: 7 reads + 7 writes (F-14..F-27).
import { AIToolRegistry } from '../../ai-engine/tools/ai-tool-registry';
import { createFiscalTools } from '../../ai-engine/tools/domains/fiscal.tools';
import { createFiscalVexTools } from '../../ai-engine/tools/domains/fiscal-vex.tools';
import { createYearEndCloseVexTools } from '../../ai-engine/tools/domains/year-end-close-vex.tools';
import { FiscalEmissionPendingService } from '@common/services/fiscal-emission-pending.service';
import { WithholdingTaxModule } from '../store/withholding-tax/withholding-tax.module';
import { WithholdingTaxService } from '../store/withholding-tax/withholding-tax.service';
import { FiscalPeriodLifecycleService } from '../store/accounting/fiscal-periods/fiscal-period-lifecycle.service';
import { PlanEmissionGateService } from '../store/subscriptions/services/plan-emission-gate.service';
import { ExogenousModule } from '../store/exogenous/exogenous.module';
import { StoreFiscalController } from './store-fiscal.controller';
import { OrganizationFiscalController } from './organization-fiscal.controller';
import { FiscalContextResolverService } from './services/fiscal-context-resolver.service';
import { FiscalFlowStateService } from './services/fiscal-flow-state.service';
import { FiscalObligationService } from './services/fiscal-obligation.service';
import { TaxDeclarationDraftService } from './services/tax-declaration-draft.service';
import { FiscalCloseService } from './services/fiscal-close.service';
import { FiscalEvidenceService } from './services/fiscal-evidence.service';
import { FiscalRulesService } from './services/fiscal-rules.service';
import { FiscalAuditService } from './services/fiscal-audit.service';
import { FiscalConfigChecklistService } from './services/fiscal-config-checklist.service';
import { PlatformOrgService } from '@common/services/platform-org.service';
import { FiscalStatusService } from '@common/services/fiscal-status.service';
import { FiscalTaxCalendarService } from './services/fiscal-tax-calendar.service';
import { InvoicingModule } from '../store/invoicing/invoicing.module';
import { InvoicingService } from '../store/invoicing/invoicing.service';
import { FiscalTaxCreditAvailabilityService } from './services/fiscal-tax-credit-availability.service';
import { StoreFiscalTaxCreditAvailabilityController } from './store-fiscal-tax-credit-availability.controller';
import { OrganizationFiscalTaxCreditAvailabilityController } from './organization-fiscal-tax-credit-availability.controller';
import { FiscalCalendarRemindersService } from './services/fiscal-calendar-reminders.service';
import { FiscalCalendarSettingsListener } from './listeners/fiscal-calendar-settings.listener';
import { FiscalOnboardingEventsListener } from './listeners/fiscal-onboarding-events.listener';
import { FiscalCalendarRemindersJob } from './jobs/fiscal-calendar-reminders.job';
import {
  OrganizationFiscalCalendarController,
  StoreFiscalCalendarController,
} from './fiscal-calendar-reminders.controller';

@Module({
  // InvoicingModule solo por `InvoicingService` (F-27 `list_invoices`): el
  // árbol de invoicing no importa este módulo, así que no hay ciclo DI.
  // WithholdingTaxModule solo por `WithholdingTaxService` (FV1
  // `configure_withholding_and_ica`): importa Prisma/Response/Exogenous/Taxes,
  // ninguno importa este módulo, así que no hay ciclo DI.
  imports: [
    PrismaModule,
    ResponseModule,
    ExogenousModule,
    InvoicingModule,
    WithholdingTaxModule,
  ],
  controllers: [
    StoreFiscalController,
    OrganizationFiscalController,
    StoreFiscalTaxCreditAvailabilityController,
    OrganizationFiscalTaxCreditAvailabilityController,
    StoreFiscalCalendarController,
    OrganizationFiscalCalendarController,
  ],
  providers: [
    FiscalContextResolverService,
    FiscalFlowStateService,
    FiscalObligationService,
    FiscalTaxCalendarService,
    TaxDeclarationDraftService,
    PlatformOrgService,
    FiscalCloseService,
    // C1 (Parte C): único cierre/reapertura de fiscal_periods (solo GlobalPrisma).
    FiscalPeriodLifecycleService,
    FiscalEvidenceService,
    FiscalRulesService,
    FiscalAuditService,
    FiscalStatusService,
    FiscalConfigChecklistService,
    FiscalTaxCreditAvailabilityService,
    // Calendario tributario → bitácora (F1-F5).
    FiscalCalendarRemindersService,
    FiscalCalendarSettingsListener,
    // Historial append-only del onboarding fiscal (QUI-1081).
    FiscalOnboardingEventsListener,
    FiscalCalendarRemindersJob,
  ],
  exports: [
    FiscalContextResolverService,
    FiscalFlowStateService,
    FiscalObligationService,
    TaxDeclarationDraftService,
    FiscalCloseService,
    FiscalEvidenceService,
    FiscalRulesService,
    FiscalAuditService,
    FiscalConfigChecklistService,
    FiscalTaxCreditAvailabilityService,
  ],
})
export class FiscalOperationsModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly contextResolver: FiscalContextResolverService,
    private readonly obligations: FiscalObligationService,
    private readonly declarations: TaxDeclarationDraftService,
    private readonly fiscalScope: FiscalScopeService,
    private readonly flowState: FiscalFlowStateService,
    private readonly closeService: FiscalCloseService,
    private readonly checklist: FiscalConfigChecklistService,
    private readonly invoicing: InvoicingService,
    private readonly evidence: FiscalEvidenceService,
    private readonly emissionPending: FiscalEmissionPendingService,
    private readonly withholdingTax: WithholdingTaxService,
    // FV1 · RV0.7: plan lock (@Global SubscriptionsModule).
    @Optional() private readonly planEmissionGate?: PlanEmissionGateService,
  ) {}

  /**
   * Registra la familia fiscal de Vexi desde el dominio que posee los datos.
   * `AIToolRegistry` se exporta desde el `@Global() AIEngineModule`, así que
   * la dependencia apunta dominio → motor y no al revés. `FiscalScopeService`
   * llega vía `PrismaModule` (ya importado): las tools lo usan para la doble
   * resolución fail-closed del NIT (`accounting_entity_id`).
   */
  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createFiscalTools({
        contextResolver: this.contextResolver,
        obligationsService: this.obligations,
        declarationsService: this.declarations,
        fiscalScopeService: this.fiscalScope,
        flowStateService: this.flowState,
        closeService: this.closeService,
        checklistService: this.checklist,
        invoicesService: this.invoicing,
      }),
    );
    // FV1 · TV1: Vex en obligaciones, impuestos y el asistente fiscal.
    this.toolRegistry.registerMany(
      createFiscalVexTools({
        contextResolver: this.contextResolver,
        fiscalScopeService: this.fiscalScope,
        emissionPending: this.emissionPending,
        obligationsService: this.obligations,
        evidenceService: this.evidence,
        withholdingTaxService: this.withholdingTax,
        planEmissionGate: this.planEmissionGate,
      }),
    );
    // FV7 · TV7: Vex en el cierre de año (simular, cerrar y reabrir).
    this.toolRegistry.registerMany(
      createYearEndCloseVexTools({
        contextResolver: this.contextResolver,
        fiscalScopeService: this.fiscalScope,
        closeService: this.closeService,
      }),
    );
  }
}
