import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { S3Module } from '@common/services/s3.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { OfficialFiscalController } from './official-fiscal.controller';
import { OfficialFiscalService } from './official-fiscal.service';
import { ReferenceDocumentsController } from './reference-documents.controller';
import { ReferenceDocumentsService } from './reference-documents.service';

@Module({
  imports: [PrismaModule, ResponseModule, S3Module],
  controllers: [OfficialFiscalController, ReferenceDocumentsController],
  providers: [OfficialFiscalService, ReferenceDocumentsService, S3PathHelper],
})
export class OfficialFiscalModule {}
