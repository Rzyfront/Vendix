import { Module } from '@nestjs/common';
import { CatalogController } from './catalog.controller';
import { CatalogService } from './catalog.service';
import { CatalogCopyService } from './catalog-copy.service';
import { ServicePlanPublicService } from './service-plan-public.service';
import { PrismaModule } from '../../../prisma/prisma.module';
import { ProductsModule } from '../../store/products/products.module';
import { PromotionsModule } from '../../store/promotions/promotions.module';
import { MenusModule } from '../../store/menus/menus.module';
import { StorefrontSharedModule } from '../shared/storefront-shared.module';
import { SettingsModule } from '../../store/settings/settings.module';
import { BusinessHoursService } from '../../store/reservations/business-hours/business-hours.service';

@Module({
  imports: [
    PrismaModule,
    ProductsModule,
    PromotionsModule,
    MenusModule,
    // StorefrontPriceService: fuente unica del precio publicado.
    StorefrontSharedModule,
    // D.3 — PosSearchPathService (cutover smart); SettingsModule no importa
    // CatalogModule ⇒ sin ciclo.
    SettingsModule,
  ],
  controllers: [CatalogController],
  // BusinessHoursService only needs the store Prisma (global): the store hours the
  // public plan quote checks (SERVICE_PLAN_028), same as the scheduling module.
  providers: [CatalogService, CatalogCopyService, ServicePlanPublicService, BusinessHoursService],
  exports: [CatalogService],
})
export class CatalogModule {}
