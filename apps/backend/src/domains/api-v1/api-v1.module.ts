import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { PrismaModule } from '../../prisma/prisma.module';
import { ApiKeysModule } from '../store/integrations/api-keys/api-keys.module';
import { InvoiceDeliveryModule } from '../store/invoicing/delivery/invoice-delivery.module';
import { SuppliersModule } from '../store/inventory/suppliers/suppliers.module';
import { InvoicingModule } from '../store/invoicing/invoicing.module';
import { DianPayrollModule } from '../store/payroll/providers/dian-payroll/dian-payroll.module';
import { WorkflowsModule } from '../store/workflows/workflows.module';
import { ApiV1InvoicesController } from './api-v1-invoices.controller';
import {
  ApiV1CreditNotesController,
  ApiV1DebitNotesController,
} from './api-v1-notes.controller';
import { ApiV1PayrollController } from './api-v1-payroll.controller';
import {
  ApiV1SupportAdjustmentNotesController,
  ApiV1SupportDocumentsController,
} from './api-v1-support-documents.controller';
import { ApiV1WorkflowsController } from './api-v1-workflows.controller';
import { ApiV1DocumentsService } from './fiscal/api-v1-documents.service';
import { ApiV1FiscalEnvironmentService } from './fiscal/api-v1-fiscal-environment.service';
import { ApiV1IdempotencyService } from './fiscal/api-v1-idempotency.service';
import { ApiV1NotesService } from './fiscal/api-v1-notes.service';
import { ApiV1PayrollService } from './fiscal/api-v1-payroll.service';
import { ApiV1SupportDocumentsService } from './fiscal/api-v1-support-documents.service';
import { ApiV1TestModeService } from './fiscal/api-v1-test-mode.service';
import { EncryptionService } from '../../common/services/encryption.service';
import { ApiV1WebhookDispatcher } from './webhooks/api-v1-webhook-dispatcher.service';
import { ApiV1WebhookEmitter } from './webhooks/api-v1-webhook-emitter.service';
import { ApiV1WebhookEventsListener } from './webhooks/api-v1-webhook-events.listener';
import { ApiV1WebhooksController } from './webhooks/api-v1-webhooks.controller';
import { ApiV1WebhooksService } from './webhooks/api-v1-webhooks.service';

/**
 * `/api/v1/*`: public API authenticated with store API keys.
 *  - `v1/workflows`: Flujos.
 *  - `v1/invoices`, `v1/credit-notes`, `v1/debit-notes`: electronic invoicing
 *    (Vendix Factura API pilot, S8), thin over the existing invoicing services;
 *    test keys only get stateless simulations (P26).
 *  - `v1/support-documents`, `v1/support-adjustment-notes`: support documents
 *    and their adjustment notes (post-pilot F1), same pattern.
 *  - `v1/payroll-documents`: individual electronic payroll that arrives
 *    already liquidated, emitted with the ERP DSPNE engine (post-pilot F2).
 *    `PlanEmissionGateService` comes from the global SubscriptionsModule.
 *  - `v1/webhooks`: document event subscriptions of the store (post-piloto
 *    F4); deliveries are signed and retried by `ApiV1WebhookDispatcher`.
 */
@Module({
  imports: [
    ApiKeysModule,
    WorkflowsModule,
    InvoicingModule,
    InvoiceDeliveryModule,
    DianPayrollModule,
    SuppliersModule,
    PrismaModule,
    ResponseModule,
  ],
  controllers: [
    ApiV1WorkflowsController,
    ApiV1InvoicesController,
    ApiV1CreditNotesController,
    ApiV1DebitNotesController,
    ApiV1PayrollController,
    ApiV1SupportDocumentsController,
    ApiV1SupportAdjustmentNotesController,
    ApiV1WebhooksController,
  ],
  providers: [
    FiscalScopeService,
    ApiV1DocumentsService,
    ApiV1FiscalEnvironmentService,
    ApiV1IdempotencyService,
    ApiV1NotesService,
    ApiV1PayrollService,
    ApiV1SupportDocumentsService,
    ApiV1TestModeService,
    EncryptionService,
    ApiV1WebhooksService,
    ApiV1WebhookEmitter,
    ApiV1WebhookEventsListener,
    ApiV1WebhookDispatcher,
  ],
})
export class ApiV1Module {}
