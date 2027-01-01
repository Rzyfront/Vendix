import { Module } from '@nestjs/common';

import { PrismaModule } from '../../../prisma/prisma.module';
import { ResponseModule } from '../../../common/responses/response.module';
import { S3Module } from '../../../common/services/s3.module';
import { PlatformOrgService } from '../../../common/services/platform-org.service';
import { InvoicingModule } from '../../store/invoicing/invoicing.module';
import { DianDirectModule } from '../../store/invoicing/providers/dian-direct/dian-direct.module';

import { VendorSupportDocumentsController } from './vendor-support-documents/vendor-support-documents.controller';
import { VendorSupportDocumentsService } from './vendor-support-documents/vendor-support-documents.service';
import { VendorSupportFiscalService } from './vendor-support-documents/vendor-support-fiscal.service';
import { PlatformInvoicePdfService } from '../subscriptions/fiscal/platform-invoice-pdf.service';
import { VendorSupportPdfService } from './vendor-support-documents/vendor-support-pdf.service';
import { VendorSupportAdjustmentsService } from './vendor-support-documents/vendor-support-adjustments.service';
import { VendorSupportFiscalListener } from './vendor-support-documents/vendor-support-fiscal.listener';

@Module({
  imports: [PrismaModule, ResponseModule, S3Module, DianDirectModule, InvoicingModule],
  controllers: [VendorSupportDocumentsController],
  providers: [
    VendorSupportDocumentsService,
    VendorSupportFiscalService,
    VendorSupportFiscalListener,
    VendorSupportPdfService,
    VendorSupportAdjustmentsService,
    // Sin estado: solo arma el PDF con el emisor de la plataforma.
    PlatformInvoicePdfService,
    PlatformOrgService,
  ],
  exports: [VendorSupportDocumentsService, VendorSupportFiscalService],
})
export class SuperadminInvoicingModule {}
