import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { S3Module } from '@common/services/s3.module';
import { PrismaModule } from '../../../../prisma/prisma.module';
import { ApiPartnerDocumentsController } from './documents.controller';
import { ApiPartnerDocumentsService } from './documents.service';

/** «Documentos» of the partner (ODD vendix-factura-api, S17, PR C4). */
@Module({
  imports: [PrismaModule, ResponseModule, S3Module],
  controllers: [ApiPartnerDocumentsController],
  providers: [ApiPartnerDocumentsService],
  exports: [ApiPartnerDocumentsService],
})
export class ApiPartnerDocumentsModule {}
