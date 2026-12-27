import { Module } from '@nestjs/common';
import { GeoIpModule } from '@common/geoip/geoip.module';
import { AuditModule } from '../../../common/audit/audit.module';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { StoreSecurityController } from './store-security.controller';
import { StoreSecurityService } from './store-security.service';

@Module({
  imports: [ResponseModule, PrismaModule, AuditModule, GeoIpModule],
  controllers: [StoreSecurityController],
  providers: [StoreSecurityService],
})
export class StoreSecurityModule {}
