import { Module } from '@nestjs/common';
import { StoresController } from './stores.controller';
import { StoresService } from './stores.service';
import { StoresDashboardService } from './stores-dashboard.service';
import { AnalyticsModule } from '../../store/analytics/analytics.module';
import { ResponseModule } from '@common/responses/response.module';
import { BrandingGeneratorHelper } from '../../../common/helpers/branding-generator.helper';
import { DomainGeneratorHelper } from '../../../common/helpers/domain-generator.helper';
import { StoreBootstrapHelper } from '@common/helpers/store-bootstrap.helper';

@Module({
  imports: [ResponseModule, AnalyticsModule],
  controllers: [StoresController],
  providers: [
    StoresService,
    StoresDashboardService,
    BrandingGeneratorHelper,
    DomainGeneratorHelper,
    StoreBootstrapHelper,
  ],
  exports: [StoresService, StoresDashboardService],
})
export class StoresModule {}
