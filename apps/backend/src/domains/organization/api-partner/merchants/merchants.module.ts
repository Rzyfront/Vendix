import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../../prisma/prisma.module';
import { StoreBootstrapHelper } from '@common/helpers/store-bootstrap.helper';
import { SettingsModule } from '../../settings/settings.module';
import { ApiPartnerMerchantsController } from './merchants.controller';
import { ApiPartnerMerchantsService } from './merchants.service';

/** Comercios del aliado API (ODD vendix-factura-api, S4, PR A4). */
@Module({
  imports: [PrismaModule, ResponseModule, SettingsModule],
  controllers: [ApiPartnerMerchantsController],
  providers: [ApiPartnerMerchantsService, StoreBootstrapHelper],
  exports: [ApiPartnerMerchantsService],
})
export class ApiPartnerMerchantsModule {}
