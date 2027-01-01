import { forwardRef, Module, OnModuleInit, Optional } from '@nestjs/common';
import { AuditService } from '../../../../common/audit/audit.service';
import { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import { createCrmCustomerTools } from '../../../../ai-engine/tools/domains/crm-customers.tools';
import { createCrmTagTools } from '../../../../ai-engine/tools/domains/crm-tags.tools';
import { createCrmSegmentTools } from '../../../../ai-engine/tools/domains/crm-segments.tools';
import { createCrmPipelineTools } from '../../../../ai-engine/tools/domains/crm-pipeline.tools';
import { createCrmTaskCampaignTools } from '../../../../ai-engine/tools/domains/crm-tasks-campaigns.tools';
import { createLoyaltyCampaignTools } from '../../../../ai-engine/tools/domains/loyalty-campaign.tools';
import { createCrmInsightTools } from '../../../../ai-engine/tools/domains/crm-insights.tools';
import { createVexWaTemplateDesignTools } from '../../../../ai-engine/tools/domains/vex-wa-template-design.tools';
import { CustomersService } from '../customers.service';
import { ResponseModule } from '../../../../common/responses/response.module';
import { StoreBootstrapHelper } from '../../../../common/helpers/store-bootstrap.helper';
import { CustomersModule } from '../customers.module';
import { NotificationsModule } from '../../notifications/notifications.module';
import { S3Module } from '../../../../common/services/s3.module';
import { DataCollectionModule } from '../../data-collection/data-collection.module';
import { CustomerDataSheetController } from './data-sheet/customer-data-sheet.controller';
import { CustomerDataSheetService } from './data-sheet/customer-data-sheet.service';
import { CustomerCrmController } from './profile/customer-crm.controller';
import { CustomerCrmService } from './profile/customer-crm.service';
import { CustomerCrmOutreachService } from './profile/customer-crm-outreach.service';
import { CrmTagsController } from './tags/crm-tags.controller';
import { CrmTagsService } from './tags/crm-tags.service';
import { CrmTasksController } from './tasks/crm-tasks.controller';
import { CrmTasksService } from './tasks/crm-tasks.service';
import { CrmTaskReminderSource } from './tasks/crm-task-reminders.source';
import { ReminderSourceRegistry } from '../../notifications/reminders/reminder-source.registry';
import { CrmPipelineController } from './pipeline/crm-pipeline.controller';
import { CrmPipelineService } from './pipeline/crm-pipeline.service';
import { CrmStageTemplatesService } from './pipeline/crm-stage-templates.service';
import { CrmPipelineConfigService } from './pipeline/crm-pipeline-config.service';
import { CrmOpportunityAttachmentsService } from './pipeline/crm-opportunity-attachments.service';
import { CrmQuotationListener } from './pipeline/crm-quotation.listener';
import { CrmSegmentsController } from './segments/crm-segments.controller';
import { CrmSegmentsService } from './segments/crm-segments.service';
import { CrmSegmentQueryService } from './segments/crm-segment-query.service';
import { CrmSegmentMembersService } from './segments/crm-segment-members.service';
import { CrmMembershipsController } from './segments/crm-memberships.controller';
import { CrmCampaignsController } from './campaigns/crm-campaigns.controller';
import { CrmAdsController } from './ads/crm-ads.controller';
import { CrmAdsService } from './ads/crm-ads.service';
import { CrmCampaignsService } from './campaigns/crm-campaigns.service';
import { CrmCampaignHistoryService } from './campaigns/crm-campaign-history.service';
import { CrmCampaignFollowUpService } from './campaigns/crm-campaign-follow-up.service';
import { CrmCampaignDispatcher } from './campaigns/crm-campaign.dispatcher';
import { CrmUnsubscribeController } from './campaigns/crm-unsubscribe.controller';
import { CrmUnsubscribeService } from './campaigns/crm-unsubscribe.service';
import { WhatsappTemplatesController } from './templates/whatsapp-templates.controller';
import { WhatsappTemplatesService } from './templates/whatsapp-templates.service';
import { WhatsappTemplatesGraphClient } from './templates/whatsapp-templates-graph.client';
import { CrmAgentModule } from './agent/crm-agent.module';
import { CrmInboxTemplatesController } from './conversations/crm-inbox-templates.controller';
import { CrmInboxTemplatesService } from './conversations/crm-inbox-templates.service';
import { WaTemplateDesignController } from './templates/vex-design/wa-template-design.controller';
import { WaTemplateDesignService } from './templates/vex-design/wa-template-design.service';
import type { AIChatModule } from '../../ai-chat/ai-chat.module';
import { TemplateFlowsModule } from '../../template-flows/template-flows.module';
import { TemplatesCoreModule } from '../../templates/core/templates-core.module';
import { PlanFeatureGateService } from '../../subscriptions/services/plan-feature-gate.service';
import { CrmOpenTrackingController } from './campaigns/crm-open-tracking.controller';
import { CrmCampaignEmailService } from './campaigns/crm-campaign-email.service';
import { EmailModule } from '../../../../email/email.module';

// Carga diferida a propósito: un import estático de ai-chat.module abre un ciclo
// de archivos (ai-chat → vexi → ai-engine → payments → orders → invoicing →
// accounts-receivable → CustomersModule) que, con el build SWC, lee
// CustomersModule antes de inicializarse y el backend no arranca.
type AIChatModuleFile = { AIChatModule: typeof AIChatModule };
function loadAIChatModule(): typeof AIChatModule {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const file = require('../../ai-chat/ai-chat.module') as AIChatModuleFile;
  return file.AIChatModule;
}

/**
 * Customer 360, tags, tasks, sales pipeline, segments and campaigns of the
 * store CRM (PLAN-CRM §4.4-§4.7). The inbox is `CrmInboxModule`.
 * `RedisModule`, `AuditModule`, `MessagingModule` and the Prisma services
 * are global.
 */
@Module({
  imports: [
    ResponseModule,
    // Ciclo explicito: CustomersModule importa este modulo por
    // `CrmSegmentQueryService` (filtro por segmento del listado).
    forwardRef(() => CustomersModule),
    NotificationsModule,
    S3Module,
    DataCollectionModule,
    // QUI-1132 (S4): «Diseñar con Vex» reutiliza el SSE de Vex (AIChatService).
    // Carga diferida: ver `loadAIChatModule`.
    forwardRef(loadAIChatModule),
    // QUI-1132: datos de la tienda en las campañas (TemplateTokenResolver).
    TemplateFlowsModule,
    TemplatesCoreModule,
    EmailModule,
    // QUI-1337: conversación visible para quien elige la plantilla en la Bandeja.
    CrmAgentModule,
  ],
  controllers: [
    CustomerCrmController,
    CustomerDataSheetController,
    CrmTagsController,
    CrmTasksController,
    CrmPipelineController,
    CrmSegmentsController,
    CrmMembershipsController,
    CrmCampaignsController,
    CrmUnsubscribeController,
    WhatsappTemplatesController,
    CrmInboxTemplatesController,
    WaTemplateDesignController,
    CrmOpenTrackingController,
    CrmAdsController,
  ],
  providers: [
    CustomerCrmService,
    CustomerCrmOutreachService,
    CrmTagsService,
    CrmTasksService,
    // Recordatorios de tareas (por vencer, vencida, escalamiento, resumen):
    // los dispara el motor común `ScheduledRemindersJob`.
    CrmTaskReminderSource,
    CrmPipelineService,
    CrmStageTemplatesService,
    CrmPipelineConfigService,
    CrmOpportunityAttachmentsService,
    CustomerDataSheetService,
    CrmQuotationListener,
    CrmSegmentQueryService,
    CrmSegmentsService,
    CrmSegmentMembersService,
    CrmCampaignsService,
    CrmCampaignHistoryService,
    CrmCampaignFollowUpService,
    CrmCampaignDispatcher,
    CrmUnsubscribeService,
    WhatsappTemplatesService,
    WhatsappTemplatesGraphClient,
    CrmInboxTemplatesService,
    WaTemplateDesignService,
    CrmCampaignEmailService,
    CrmAdsService,
    StoreBootstrapHelper,
  ],
  // Flujos (bloque 13): la acción `vendix.crm_task.create` crea tareas por aquí.
  // CustomerCrmService: the Flujos action "asignar etiqueta" uses setTags.
  // CrmSegmentQueryService: el listado de clientes (CustomersController) filtra
  // por segmento con la MISMA evaluacion de reglas que campanas y segmentos.
  // QUI-1225 (F3): pipeline and segment members back the CRM nodes of the flows.
  exports: [
    CrmTasksService,
    CustomerCrmService,
    CrmSegmentQueryService,
    WhatsappTemplatesService,
    CrmPipelineService,
    // QUI-1215: etiquetas y segmentos del cliente para los filtros del disparador de WhatsApp.
    CrmSegmentMembersService,
  ],
})
export class CustomerCrmModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly auditService: AuditService,
    private readonly customersService: CustomersService,
    private readonly customerCrmService: CustomerCrmService,
    private readonly crmTagsService: CrmTagsService,
    private readonly crmTasksService: CrmTasksService,
    private readonly crmPipelineService: CrmPipelineService,
    private readonly crmSegmentsService: CrmSegmentsService,
    private readonly segmentQueryService: CrmSegmentQueryService,
    private readonly segmentMembersService: CrmSegmentMembersService,
    private readonly crmCampaignsService: CrmCampaignsService,
    private readonly reminderSources: ReminderSourceRegistry,
    private readonly crmTaskReminderSource: CrmTaskReminderSource,
    private readonly waTemplateDesign: WaTemplateDesignService,
    @Optional() private readonly planFeatures?: PlanFeatureGateService,
  ) {}

  /**
   * QUI-1042: CRM tool family for Vex and Vexi (customer card, archive,
   * owner, notes, tags, segments, pipeline, tasks, campaigns, bulk actions).
   * Registered here because this module owns the CRM services; the
   * `AIToolRegistry` comes from the `@Global()` engine module, so no new
   * module edge is created (same pattern as `CustomersModule`).
   */
  onModuleInit(): void {
    this.reminderSources.register(this.crmTaskReminderSource);
    const { auditService, customersService } = this;
    this.toolRegistry.registerMany([
      ...createCrmCustomerTools({
        customersService,
        customerCrmService: this.customerCrmService,
        segmentMembersService: this.segmentMembersService,
        auditService,
      }),
      ...createCrmTagTools({
        crmTagsService: this.crmTagsService,
        customerCrmService: this.customerCrmService,
        segmentMembersService: this.segmentMembersService,
        customersService,
        auditService,
      }),
      ...createCrmSegmentTools({
        crmSegmentsService: this.crmSegmentsService,
        segmentQueryService: this.segmentQueryService,
        segmentMembersService: this.segmentMembersService,
        customersService,
        auditService,
      }),
      ...createCrmPipelineTools({
        crmPipelineService: this.crmPipelineService,
        customersService,
        auditService,
      }),
      ...createCrmTaskCampaignTools({
        crmTasksService: this.crmTasksService,
        crmCampaignsService: this.crmCampaignsService,
        crmSegmentsService: this.crmSegmentsService,
        customersService,
        auditService,
      }),
      ...createCrmInsightTools({
        segmentQueryService: this.segmentQueryService,
        customersService,
        crmPipelineService: this.crmPipelineService,
      }),
      // QUI-1492: aparece solo donde Vendix ofrece la fidelidad (área `loyalty`).
      ...createLoyaltyCampaignTools({
        crmCampaignsService: this.crmCampaignsService,
        crmSegmentsService: this.crmSegmentsService,
      }),
      // QUI-1132 (S4): herramientas de «Diseñar con Vex» (solo en el chat del editor).
      ...createVexWaTemplateDesignTools({
        design: this.waTemplateDesign,
        planFeatures: this.planFeatures,
      }),
    ]);
  }
}
