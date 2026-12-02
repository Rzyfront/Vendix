import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { DocumentsModule } from '../documents/documents.module';
import { WithholdingReceivedCertificatesController } from './withholding-received-certificates.controller';
import { WithholdingReceivedCertificatesService } from './withholding-received-certificates.service';

/**
 * QUI-576 — certificates received from withholding agent customers. Its own
 * module, not `WithholdingTaxModule`: that one is imported by payments,
 * orders and invoicing, and pulling `DocumentsModule` (notifications, email,
 * workflow audit) into it would risk a module cycle. Nobody imports this one.
 */
@Module({
  imports: [PrismaModule, ResponseModule, DocumentsModule],
  controllers: [WithholdingReceivedCertificatesController],
  providers: [WithholdingReceivedCertificatesService],
})
export class WithholdingReceivedCertificatesModule {}
