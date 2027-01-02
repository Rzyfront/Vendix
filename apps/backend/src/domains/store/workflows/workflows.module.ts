import { Module, OnModuleInit, Optional, forwardRef } from '@nestjs/common';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createWorkflowsTools } from '../../../ai-engine/tools/domains/workflows.tools';
import { createVexFlowDesignTools } from '../../../ai-engine/tools/domains/vex-flow-design.tools';
import { AIChatModule } from '../ai-chat/ai-chat.module';
import { WorkflowVexDesignController } from './vex-design/workflow-vex-design.controller';
import { WorkflowVexDesignService } from './vex-design/workflow-vex-design.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { resolveStoreTimezone } from '../../../common/utils/store-timezone.util';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseModule } from '@common/responses/response.module';
import { S3Module } from '@common/services/s3.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { DocumentsModule } from '../documents/documents.module';
import { CustomerCrmModule } from '../customers/crm/customer-crm.module';
import { PurchaseOrdersModule } from '../orders/purchase-orders/purchase-orders.module';
import { EncryptionService } from '../../../common/services/encryption.service';
import { WorkflowActionsExecutor } from './engine/workflow-actions.executor';
import { WorkflowTriggerFanout } from './engine/workflow-trigger.fanout';
import { WorkflowWebhookDeliveryService } from './webhooks/workflow-webhook-delivery.service';
import { WorkflowWebhookEmitter } from './webhooks/workflow-webhook-emitter.service';
import { WorkflowWebhooksController } from './webhooks/workflow-webhooks.controller';
import { WorkflowWebhooksService } from './webhooks/workflow-webhooks.service';
import { EmailModule } from '../../../email/email.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { NoticeSilenceModule } from '../notifications/silence/notice-silence.module';
import { WorkflowAdvanceService } from './engine/workflow-advance.service';
import { WorkflowAssignmentService } from './engine/workflow-assignment.service';
import { WorkflowCompleteService } from './engine/workflow-complete.service';
import { WorkflowRequirementsService } from './engine/workflow-engine.types';
import { WorkflowEmailService } from './engine/workflow-email.service';
import { WorkflowEngineService } from './engine/workflow-engine.service';
import { WorkflowEventsService } from './engine/workflow-events.service';
import { WorkflowLoaderService } from './engine/workflow-loader.service';
import { WorkflowOutboxDispatcher } from './engine/workflow-outbox.dispatcher';
import { WorkflowAiStepService } from './engine/workflow-ai-step.service';
import { WorkflowAiMediaService } from './engine/workflow-ai-media.service';
import { WorkflowCapabilityToolsService } from './engine/capabilities/workflow-capability-tools.service';
import { WorkflowReferenceService } from './engine/workflow-reference.service';
import { DossierWorkflowRequirementsService } from './engine/workflow-requirements.service';
import { WorkflowStageService } from './engine/workflow-stage.service';
import { WorkflowStartService } from './engine/workflow-start.service';
import { WorkflowTickService } from './engine/workflow-tick.service';
import { WorkflowTimersCron } from './engine/workflow-timers.cron';
import { WorkflowEntryClaimsCron } from './engine/workflow-entry-claims.cron';
import { WorkflowScheduleCron } from './engine/workflow-schedule.cron';
import { WorkflowRecordDateCron } from './engine/workflow-record-date.cron';
import { WorkflowCollectionsController } from './records/workflow-collections.controller';
import { WorkflowCollectionsService } from './records/workflow-collections.service';
import { WorkflowRecordsController } from './records/workflow-records.controller';
import { WorkflowRecordsService } from './records/workflow-records.service';
import { WorkflowMigrationService } from './definitions/workflow-migration.service';
import { WorkGroupsController } from './work-groups.controller';
import { WorkGroupsService } from './work-groups.service';
import { WorkflowDefinitionsController } from './definitions/workflow-definitions.controller';
import { WorkflowDefinitionsService } from './definitions/workflow-definitions.service';
import { WorkflowSimulatorService } from './definitions/workflow-simulator.service';
import { WorkflowAiStepTestService } from './definitions/workflow-ai-step-test.service';
import { WorkflowInstancesController } from './instances/workflow-instances.controller';
import { WorkflowInstancesService } from './instances/workflow-instances.service';
import { DocumentFilesController } from './files/document-files.controller';
import { WorkflowFilesService } from './files/workflow-files.service';
import { WorkflowBoardController } from './board/workflow-board.controller';
import { WorkflowBoardService } from './board/workflow-board.service';
import { WorkflowInboxController } from './inbox/workflow-inbox.controller';
import { WorkflowInboxService } from './inbox/workflow-inbox.service';
import { WorkflowCommentsService } from './instances/workflow-comments.service';
import { WorkflowPublicLinksService } from './public-link/workflow-public-links.service';
import { WorkflowPublicLinkController } from './public-link/workflow-public-link.controller';
import { WorkflowPublicUploadsService } from './public-link/workflow-public-uploads.service';
import { WorkflowUploadSessionsCron } from './public-link/workflow-upload-sessions.cron';
import { WorkflowTrackingController } from './tracking/workflow-tracking.controller';
import { WorkflowTrackingLinksService } from './tracking/workflow-tracking-links.service';
import { WorkflowTrackingPublicService } from './tracking/workflow-tracking-public.service';
import { WorkflowMetricsService } from './metrics/workflow-metrics.service';
import { WorkflowAnalyticsService } from './metrics/workflow-analytics.service';
import { WorkflowAiService } from './ai/workflow-ai.service';
import { WorkflowAiUsageController } from './ai/workflow-ai-usage.controller';
import { WorkflowAiPlanService } from './ai/workflow-ai-plan.service';
import { PlanFeatureGateService } from '../subscriptions/services/plan-feature-gate.service';
import { WorkflowAiUsageService } from './ai/workflow-ai-usage.service';
import { WorkflowInsightsController } from './ai/workflow-insights.controller';
import { WorkflowInsightsCron } from './ai/workflow-insights.cron';
import { WorkflowInsightsService } from './ai/workflow-insights.service';
import { WorkflowAnalyticsController } from './metrics/workflow-analytics.controller';
import { WorkflowTasksController } from './tasks/workflow-tasks.controller';
import { WorkflowPeopleActions } from './engine/actions/people.actions';
import { WorkflowPurchasingActions } from './engine/actions/purchasing.actions';
import { WorkflowOperationsActions } from './engine/actions/operations.actions';
import { WorkflowConnectorsActions } from './engine/actions/connectors.actions';
import { WorkflowDocumentSignActions } from './engine/actions/documents-sign.actions';
import { WorkflowDocumentsActions } from './engine/actions/documents-issue.actions';
import { WorkflowSalesActions } from './engine/actions/sales.actions';
import { AccountsReceivableModule } from '../accounts-receivable/accounts-receivable.module';
import { WorkflowConnectorsController } from './connectors/connectors.controller';
import { WorkflowConnectorsService } from './connectors/connectors.service';
import { WorkflowHttpActions } from './engine/actions/http.actions';
import { WorkflowSecretsController } from './secrets/workflow-secrets.controller';
import { WorkflowSecretsService } from './secrets/workflow-secrets.service';
import { WorkflowHttpTestController } from './secrets/workflow-http-test.controller';
import { WorkflowHttpTestService } from './secrets/workflow-http-test.service';
import { PermissionedWorkflowHttpTestService } from './engine/actions/action-test-permission';
import { ApprovalGateProcessor } from './gates/approval-gate.processor';
import { WorkflowLinksController } from './links/workflow-links.controller';
import { WorkflowLinksService } from './links/workflow-links.service';
import { ExpensesModule } from '../expenses/expenses.module';
import { AccountsPayableModule } from '../accounts-payable/accounts-payable.module';
import { CustomersModule } from '../customers/customers.module';
import { SuppliersModule } from '../inventory/suppliers/suppliers.module';
import { PayrollModule } from '../payroll/payroll.module';
import { ReservationsModule } from '../reservations/reservations.module';
import { InventoryAdjustmentsModule } from '../inventory/adjustments/inventory-adjustments.module';
import { StockTransfersModule } from '../orders/stock-transfers/stock-transfers.module';
import { InvoicingModule } from '../invoicing/invoicing.module';
import { InvoiceDeliveryModule } from '../invoicing/delivery/invoice-delivery.module';
import { OrderFlowModule } from '../orders/order-flow/order-flow.module';
import { OrdersModule } from '../orders/orders.module';
import { QuotationsModule } from '../quotations/quotations.module';
import { ProductOptionsModule } from '../product-options/product-options.module';
import { ProductsModule } from '../products/products.module';
import { StockLevelsModule } from '../inventory/stock-levels/stock-levels.module';
import { WorkflowRecordsActions } from './engine/actions/records.actions';
import { WorkflowCrmActions } from './engine/actions/crm.actions';
import { WorkflowWebhookSendActions } from './engine/actions/webhook-send.actions';
import { WorkflowExternalConnectorActions } from './engine/actions/external-connectors.actions';
import { ExternalConnectorsClient } from './connectors/external-connectors.client';
import { PaymentLinksModule } from '../payment-links/payment-links.module';
import { TemplateFlowsModule } from '../template-flows/template-flows.module';
import { DocumentEmailMimeService } from '../../received-documents/services/document-email-mime.service';
import { WorkflowInboundController } from './inbound/workflow-inbound.controller';
import { WorkflowInboundHooksService } from './inbound/workflow-inbound-hooks.service';
import { WorkflowInboundPublicController } from './inbound/workflow-inbound-public.controller';
import { WorkflowInboundReceiverService } from './inbound/workflow-inbound-receiver.service';
import { WorkflowMailboxReceiverService } from './inbound/workflow-mailbox-receiver.service';
import { WorkflowWhatsappTriggerService } from './inbound/workflow-whatsapp-trigger.service';
import { WorkflowWhatsappInboxController } from './inbound/workflow-whatsapp-inbox.controller';
import { WorkflowWhatsappPendingSignal } from './inbound/workflow-whatsapp-pending.signal';
import { WorkflowWhatsappDiagnosisService } from './inbound/workflow-whatsapp-diagnosis.service';
import { AGENT_RESOLVED_EVENT } from './engine/workflow-agent-step.logic';
import { WhatsappTemplatesService } from '../customers/crm/templates/whatsapp-templates.service';
import { WorkflowWhatsappAgentActions } from './engine/actions/whatsapp-agent.actions';
import { WorkflowWhatsappAgentReadActions } from './engine/actions/whatsapp-agent-read.actions';
import { WorkflowAgentTemplatesService } from './engine/workflow-agent-templates.service';
import { WorkflowAgentStepService } from './engine/workflow-agent-step.service';
import { CrmAgentModule } from '../customers/crm/agent/crm-agent.module';
import { WorkflowMailboxService } from './inbound/workflow-mailbox.service';
import { WORKFLOW_MAILBOX_RECEIVER } from './inbound/workflow-mailbox.types';
import { WorkflowInstanceDebugController } from './instances/workflow-instance-debug.controller';
import { WorkflowInstanceDebugService } from './instances/workflow-instance-debug.service';
import { WorkflowActionTestController } from './definitions/workflow-action-test.controller';
import { WorkflowActionTestService } from './definitions/workflow-action-test.service';
import { WorkflowTemplatesController } from './templates/workflow-templates.controller';
import { WorkflowTemplatesService } from './templates/workflow-templates.service';
import { WorkflowLiveController } from './live/workflow-live.controller';
import { WorkflowLiveListener } from './live/workflow-live.listener';
// P7: plan limits, audit trail, per-flow access and full export.
import { WorkflowLimitsModule } from './limits/workflow-limits.module';
import { WorkflowLimitsController } from './limits/workflow-limits.controller';
import { WorkflowUsageService } from './limits/workflow-usage.service';
import { WorkflowAuditModule } from './audit/workflow-audit.module';
import { WorkflowAuditController } from './audit/workflow-audit.controller';
import { WorkflowAuditQueryService } from './audit/workflow-audit.query';
import { WorkflowAuditExportService } from './audit/workflow-audit.export.service';
import { WorkflowAccessController } from './access/workflow-access.controller';
import { WorkflowAccessService } from './access/workflow-access.service';
import { WorkflowAccessPolicy } from './access/workflow-access.policy';
import { WorkflowExportController } from './export/workflow-export.controller';
import { WorkflowExportService } from './export/workflow-export.service';
import { WorkflowExportBuilder } from './export/workflow-export.builder';
import { WorkflowExportCron } from './export/workflow-export.cron';
import { createWorkGroupTools } from '../../../ai-engine/tools/domains/venue-lists.tools';
import { StoreModuleGateService } from '../../../common/access/store-module-gate.service';

/**
 * Flujos: motor (start / completeTask / claim / transition / cancel / tick),
 * grupos de trabajo, despachador de outbox y temporizadores. Operación (bloque 8): bandeja `inbox`, tablero `board`, comentarios, enlace público y correo.
 * Controladores (bloque 4):
 * `store/workflows/{definitions,instances,tasks}` y `store/work-groups`.
 * `WorkflowRequirementsService` se evalúa contra el expediente de la instancia (`DocumentsModule`):
 * `upload` y `file_field` por el expediente; `issued_document` / `signature` por el documento emitido vigente (P4).
 */
@Module({
  imports: [
    PrismaModule,
    NotificationsModule,
    // QUI-1395: the step e-mail waits in the quiet hours or pause of the person.
    NoticeSilenceModule,
    EmailModule,
    ResponseModule,
    DocumentsModule,
    S3Module,
    // Bloque 13 / P1.2: acciones Vendix por los mismos servicios de la UI.
    // P1.3: los mismos servicios aplican el efecto de un candado resuelto.
    PurchaseOrdersModule,
    CustomerCrmModule,
    ExpensesModule,
    AccountsPayableModule,
    CustomersModule,
    SuppliersModule,
    PayrollModule,
    ReservationsModule,
    InventoryAdjustmentsModule,
    StockTransfersModule,
    InvoicingModule,
    InvoiceDeliveryModule,
    OrderFlowModule,
    OrdersModule,
    // QUI-1225 (F3): quotation and payment link nodes.
    QuotationsModule,
    // QUI-1225 (F3): search records and stock nodes.
    ProductsModule,
    // QUI-1547: options a product makes choose or charges apart (order of a chat).
    ProductOptionsModule,
    StockLevelsModule,
    forwardRef(() => PaymentLinksModule),
    // QUI-1225: «Cobrar cartera» node and AI tool.
    AccountsReceivableModule,
    // QUI-1131/QUI-1132: nodos «Enviar correo/WhatsApp con plantilla» (TemplateDispatchService).
    TemplateFlowsModule,
    // P7.1 / P7.2: shared with DocumentsModule (storage limit, download audit).
    WorkflowLimitsModule,
    WorkflowAuditModule,
    // QUI-1094: «Diseñar con Vex» reutiliza el stream SSE de Vex (`AIChatService`).
    AIChatModule,
    // QUI-1215: chats de WhatsApp (estado de la IA, asignar, notas, envío automático).
    CrmAgentModule,
  ],
  controllers: [
    WorkflowDefinitionsController,
    WorkflowInstancesController,
    WorkflowTasksController,
    WorkflowInboxController,
    WorkflowBoardController,
    WorkflowAnalyticsController,
    // P6.3/P6.4: AI consumption of the plan and weekly AI summaries.
    WorkflowAiUsageController,
    // QUI-1094: «Diseñar con Vex» en el editor de flujos.
    WorkflowVexDesignController,
    WorkflowInsightsController,
    // QUI-1215 (P1 A): aprobar desde el buzón lo que la IA pidió permiso.
    WorkflowWhatsappInboxController,
    WorkGroupsController,
    DocumentFilesController,
    WorkflowWebhooksController,
    WorkflowLinksController,
    WorkflowPublicLinkController,
    WorkflowTrackingController,
    WorkflowCollectionsController,
    WorkflowRecordsController,
    // P3.1 / P3.3: webhook de entrada y buzón por flujo (admin + público).
    WorkflowInboundController,
    WorkflowInboundPublicController,
    WorkflowSecretsController,
    WorkflowHttpTestController,
    WorkflowConnectorsController,
    // P5.2: depurador de instancias y "probar esta acción"; P5.4: galería.
    WorkflowInstanceDebugController,
    WorkflowActionTestController,
    WorkflowTemplatesController,
    // P5.6: actualización en vivo (SSE sobre NOTIFY workflow_live).
    WorkflowLiveController,
    // P7: uso del plan, auditoría, permisos por flujo y exportación completa.
    WorkflowLimitsController,
    WorkflowAuditController,
    WorkflowAccessController,
    WorkflowExportController,
  ],
  providers: [
    WorkGroupsService,
    WorkflowInstanceDebugService,
    WorkflowActionTestService,
    WorkflowTemplatesService,
    WorkflowLiveListener,
    WorkflowDefinitionsService,
    WorkflowSimulatorService,
    WorkflowAiStepTestService,
    WorkflowMigrationService,
    WorkflowInstancesService,
    WorkflowMetricsService,
    WorkflowAnalyticsService,
    // P6.3: single gateway for every AI call of Flows (quota, ledger, alerts).
    WorkflowAiService,
    WorkflowAiUsageService,
    // QUI-1094: plan gate of the AI nodes (flow level).
    WorkflowAiPlanService,
    // P6.4: weekly AI narrative of the analytics (hourly cron, Monday 08:00 store time).
    WorkflowInsightsService,
    WorkflowInsightsCron,
    WorkflowFilesService,
    WorkflowCommentsService,
    WorkflowInboxService,
    WorkflowBoardService,
    WorkflowPublicLinksService,
    WorkflowEmailService,
    WorkflowLoaderService,
    WorkflowEventsService,
    WorkflowReferenceService,
    WorkflowAssignmentService,
    WorkflowStageService,
    WorkflowAdvanceService,
    WorkflowStartService,
    WorkflowCompleteService,
    WorkflowTickService,
    WorkflowEngineService,
    WorkflowOutboxDispatcher,
    WorkflowAiStepService,
    // QUI-1094: audio AI nodes (transcription / voice).
    WorkflowAiMediaService,
    WorkflowCapabilityToolsService,
    WorkflowTimersCron,
    WorkflowEntryClaimsCron,
    WorkflowScheduleCron,
    // P3.6: registros personalizados y su disparador por fecha.
    WorkflowCollectionsService,
    WorkflowRecordsService,
    WorkflowRecordDateCron,
    // Bloque 13: webhooks salientes, disparadores por evento y acciones Vendix.
    EncryptionService,
    WorkflowWebhookEmitter,
    WorkflowWebhookDeliveryService,
    WorkflowWebhooksService,
    WorkflowTriggerFanout,
    // QUI-1215: disparador de WhatsApp con filtros, prioridad y silencio.
    WorkflowWhatsappTriggerService,
    WorkflowWhatsappPendingSignal,
    // QUI-1547: «por qué la IA no respondió» (solo lectura).
    WorkflowWhatsappDiagnosisService,
    WorkflowActionsExecutor,
    // P1.2: registro de acciones; P1.3: candado de aprobación; P1.4: vínculos.
    WorkflowPeopleActions,
    WorkflowPurchasingActions,
    WorkflowOperationsActions,
    // P3.2: nodo HTTP genérico con secretos de la tienda.
    WorkflowSecretsService,
    WorkflowHttpActions,
    // "Probar" del nodo HTTP: exige el permiso de la acción, no solo diseñar.
    { provide: WorkflowHttpTestService, useClass: PermissionedWorkflowHttpTestService },
    WorkflowConnectorsActions,
    // P4.2: enviar un documento emitido a firmar.
    WorkflowDocumentSignActions,
    // P4.1: emitir un documento desde una plantilla.
    WorkflowDocumentsActions,
    // QUI-1215: pasar el chat a una persona y terminar el turno de la IA.
    WorkflowWhatsappAgentActions,
    // QUI-1215 B: «Responder con IA» and its read tools.
    WorkflowWhatsappAgentReadActions,
    WorkflowAgentStepService,
    WorkflowAgentTemplatesService,
    WorkflowSalesActions,
    WorkflowRecordsActions,
    WorkflowCrmActions,
    WorkflowWebhookSendActions,
    WorkflowExternalConnectorActions,
    ExternalConnectorsClient,
    WorkflowConnectorsService,
    ApprovalGateProcessor,
    WorkflowLinksService,
    // P3.4 / P3.5: subida por partes, limpieza de sesiones y portal de seguimiento.
    WorkflowPublicUploadsService,
    WorkflowUploadSessionsCron,
    WorkflowTrackingLinksService,
    WorkflowTrackingPublicService,
    WorkflowInboundHooksService,
    WorkflowInboundReceiverService,
    WorkflowMailboxService,
    WorkflowMailboxReceiverService,
    // The reception consumer resolves the receiver by token (ModuleRef) to avoid a module cycle.
    { provide: WORKFLOW_MAILBOX_RECEIVER, useExisting: WorkflowMailboxReceiverService },
    // Mail attachments up to 25 MB (the document pipeline keeps its own 10 MB instance).
    {
      provide: DocumentEmailMimeService,
      useFactory: () => new DocumentEmailMimeService({ part_bytes: 25 * 1024 * 1024 }),
    },
    {
      provide: WorkflowRequirementsService,
      useClass: DossierWorkflowRequirementsService,
    },
    // P7.1: usage snapshot of the plan limits (counters + AI quota).
    WorkflowUsageService,
    // P7.2: list / verify / XLSX of the audit trail.
    WorkflowAuditQueryService,
    WorkflowAuditExportService,
    // P7.3: who designs, sees and acts on each flow.
    WorkflowAccessPolicy,
    WorkflowAccessService,
    // QUI-1094: borrador efímero de «Diseñar con Vex».
    WorkflowVexDesignService,
    // P7.6: full ZIP export, processed in the background and expired after 7 days.
    WorkflowExportService,
    WorkflowExportBuilder,
    WorkflowExportCron,
  ],
  exports: [
    WorkflowEngineService,
    WorkGroupsService,
    WorkflowRequirementsService,
    WorkflowMetricsService,
    // Reused by the `/api/v1/workflows` API-key surface (domains/api-v1).
    WorkflowDefinitionsService,
    WorkflowInstancesService,
    WorkflowInboxService,
    // Used by the public form and the tracking portal (`ecommerce/workflows-public`).
    WorkflowPublicUploadsService,
    WorkflowTrackingLinksService,
    WorkflowTrackingPublicService,
    // P6.3: the document read (DocumentChecksModule) records its tokens here.
    WorkflowAiService,
  ],
})
export class WorkflowsModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly definitions: WorkflowDefinitionsService,
    private readonly instances: WorkflowInstancesService,
    private readonly metrics: WorkflowMetricsService,
    private readonly engine: WorkflowEngineService,
    private readonly prisma: StorePrismaService,
    private readonly globalPrisma: GlobalPrismaService,
    private readonly vexDesign: WorkflowVexDesignService,
    private readonly workGroups: WorkGroupsService,
    private readonly storeModuleGate: StoreModuleGateService,
    private readonly templates: WorkflowTemplatesService,
    private readonly simulator: WorkflowSimulatorService,
    private readonly whatsappDiagnosis: WorkflowWhatsappDiagnosisService,
    private readonly whatsappTemplates: WhatsappTemplatesService,
    @Optional() private readonly planFeatures?: PlanFeatureGateService,
  ) {}

  /**
   * Block 11 — AI tools (propose → confirm → execute; every write, publishing
   * included, runs only after the user confirms its card).
   * Decentralized registration in the owning module, like the other domains.
   */
  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createWorkflowsTools({
        definitions: this.definitions,
        instances: this.instances,
        metrics: this.metrics,
        engine: this.engine,
        templates: this.templates,
        simulator: this.simulator,
        diagnosis: this.whatsappDiagnosis,
        whatsappTemplates: this.whatsappTemplates,
        agentResults: async (instanceIds) => {
          const store_id = RequestContextService.getContext()?.store_id;
          if (!store_id) return new Map();
          const rows = await this.prisma.workflow_instance_events.findMany({
            where: {
              store_id,
              instance_id: { in: instanceIds },
              type: AGENT_RESOLVED_EVENT,
            },
            orderBy: { seq: 'asc' },
            select: { instance_id: true, payload: true },
          });
          // Ascending: the last turn of each request wins.
          return new Map<number, unknown>(
            rows.map((r) => [r.instance_id, r.payload]),
          );
        },
        chatFilterNames: async (kind, ids) => {
          const ctx = RequestContextService.getContext();
          const store_id = ctx?.store_id;
          if (!store_id) return new Map();
          const where = { store_id, id: { in: ids } };
          const select = { id: true, name: true };
          if (kind === 'users') {
            const rows = await this.prisma.store_users.findMany({
              where: { store_id, user_id: { in: ids } },
              select: {
                user: { select: { id: true, first_name: true, last_name: true } },
              },
            });
            // Review r21 (m11): never expose staff full names to an external AI with personal_data disabled.
            const hidePeople = ctx.hide_payroll_people === true;
            return new Map(
              rows.map(({ user }) => [
                user.id,
                hidePeople
                  ? `Usuario #${user.id}`
                  : `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim(),
              ]),
            );
          }
          const rows =
            kind === 'tags'
              ? await this.prisma.crm_tags.findMany({ where, select })
              : await this.prisma.crm_segments.findMany({ where, select });
          return new Map(rows.map((r) => [r.id, r.name]));
        },
        findInstanceIdByTaskId: async (taskId) => {
          const store_id = RequestContextService.getContext()?.store_id;
          if (!store_id) return null;
          const row = await this.prisma.workflow_tasks.findFirst({
            where: { id: taskId, store_id },
            select: { instance_id: true },
          });
          return row?.instance_id ?? null;
        },
        findInstanceIdByReference: async (reference) => {
          const store_id = RequestContextService.getContext()?.store_id;
          if (!store_id) return null;
          const row = await this.prisma.workflow_instances.findFirst({
            where: {
              store_id,
              reference: { equals: reference, mode: 'insensitive' },
            },
            select: { id: true },
          });
          return row?.id ?? null;
        },
        storeTimezone: (store_id) =>
          resolveStoreTimezone(this.prisma, store_id),
        storeIndustries: async (store_id) => {
          const store = await this.globalPrisma.stores.findUnique({
            where: { id: store_id },
            select: { industries: true },
          });
          return store?.industries ?? null;
        },
      }),
    );
    // QUI-1094: herramientas de «Diseñar con Vex» (solo en el chat del editor).
    this.toolRegistry.registerMany(
      createVexFlowDesignTools({
        design: this.vexDesign,
        planFeatures: this.planFeatures,
      }),
    );
    this.toolRegistry.registerMany(
      createWorkGroupTools({
        workGroupsService: this.workGroups,
        moduleGate: this.storeModuleGate,
      }),
    );
  }
}
