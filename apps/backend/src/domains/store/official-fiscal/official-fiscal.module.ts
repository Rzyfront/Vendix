import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { S3Module } from '@common/services/s3.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { OfficialFiscalQueryService } from './official-fiscal-query.service';
import { StoreOfficialFiscalController } from './official-fiscal.controller';

@Module({
  imports: [PrismaModule, ResponseModule, S3Module],
  controllers: [StoreOfficialFiscalController],
  providers: [OfficialFiscalQueryService],
  exports: [OfficialFiscalQueryService],
})
export class StoreOfficialFiscalModule {}
