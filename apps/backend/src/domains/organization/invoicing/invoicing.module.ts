import { Module } from '@nestjs/common';
import { OrgDianConfigModule } from './dian-config/dian-config.module';
import { OrgInvoiceResolutionsModule } from './invoice-resolutions/invoice-resolutions.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { ResponseModule } from '../../../common/responses/response.module';
import { S3Module } from '../../../common/services/s3.module';
import { OrgInvoicingController } from './invoicing.controller';
import { OrgFiscalEstablishmentsController } from './establishments/establishments.controller';
import { OrgInvoicingService } from './invoicing.service';
import { OrgInvoicingOperationsService } from './org-invoicing-operations.service';
import { OrgStoreOperationsGate } from '../accounting/org-store-operations.gate';
import { InvoicingModule as StoreInvoicingModule } from '../../store/invoicing/invoicing.module';
import { ReceivedDocumentsModule as SharedReceivedDocumentsModule } from '../../received-documents/received-documents.module';
import { OrganizationReceivedDocumentsController } from '../../received-documents/organization-received-documents.controller';
import { OrganizationDocumentReceptionConnectionsController } from '../../received-documents/organization-document-reception-connections.controller';

@Module({
  imports: [
    PrismaModule,
    ResponseModule,
    S3Module,
    OrgDianConfigModule,
    OrgInvoiceResolutionsModule,
    SharedReceivedDocumentsModule,
    // F7a: the organization operates the store's invoicing services.
    StoreInvoicingModule,
  ],
  controllers: [
    OrganizationDocumentReceptionConnectionsController,
    OrganizationReceivedDocumentsController,
    OrgFiscalEstablishmentsController,
    OrgInvoicingController,
  ],
  providers: [OrgInvoicingService, OrgInvoicingOperationsService, OrgStoreOperationsGate],
  exports: [
    OrgDianConfigModule,
    OrgInvoiceResolutionsModule,
    OrgInvoicingService,
  ],
})
export class OrgInvoicingModule {}
