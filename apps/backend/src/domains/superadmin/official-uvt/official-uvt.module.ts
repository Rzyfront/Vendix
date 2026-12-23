import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { ResponseModule } from '@common/responses/response.module';
import { OfficialUvtController } from './official-uvt.controller';
import { OfficialUvtService } from './official-uvt.service';

@Module({
  imports: [PrismaModule, ResponseModule],
  controllers: [OfficialUvtController],
  providers: [OfficialUvtService],
})
export class OfficialUvtModule {}
