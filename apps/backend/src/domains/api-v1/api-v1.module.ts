import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { PrismaModule } from '../../prisma/prisma.module';
import { ApiKeysModule } from '../store/integrations/api-keys/api-keys.module';
import { InvoiceDeliveryModule } from '../store/invoicing/delivery/invoice-delivery.module';
import { InvoicingModule } from '../store/invoicing/invoicing.module';
import { WorkflowsModule } from '../store/workflows/workflows.module';
import { ApiV1InvoicesController } from './api-v1-invoices.controller';
import {
  ApiV1CreditNotesController,
  ApiV1DebitNotesController,
} from './api-v1-notes.controller';
import { ApiV1WorkflowsController } from './api-v1-workflows.controller';
import { ApiV1DocumentsService } from './fiscal/api-v1-documents.service';
import { ApiV1FiscalEnvironmentService } from './fiscal/api-v1-fiscal-environment.service';
import { ApiV1IdempotencyService } from './fiscal/api-v1-idempotency.service';
import { ApiV1NotesService } from './fiscal/api-v1-notes.service';
import { ApiV1TestModeService } from './fiscal/api-v1-test-mode.service';

/**
 * `/api/v1/*`: public API authenticated with store API keys.
 *  - `v1/workflows`: Flujos.
 *  - `v1/invoices`, `v1/credit-notes`, `v1/debit-notes`: electronic invoicing
 *    (Vendix Factura API pilot, S8), thin over the existing invoicing services;
 *    test keys only get stateless simulations (P26).
 */
@Module({
  imports: [
    ApiKeysModule,
    WorkflowsModule,
    InvoicingModule,
    InvoiceDeliveryModule,
    PrismaModule,
    ResponseModule,
  ],
  controllers: [
    ApiV1WorkflowsController,
    ApiV1InvoicesController,
    ApiV1CreditNotesController,
    ApiV1DebitNotesController,
  ],
  providers: [
    FiscalScopeService,
    ApiV1DocumentsService,
    ApiV1FiscalEnvironmentService,
    ApiV1IdempotencyService,
    ApiV1NotesService,
    ApiV1TestModeService,
  ],
})
export class ApiV1Module {}
