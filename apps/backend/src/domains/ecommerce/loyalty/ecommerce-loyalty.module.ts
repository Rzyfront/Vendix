import { Module } from '@nestjs/common';
import { S3Module } from '@common/services/s3.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { PublicDomainsModule } from '../../public/domains/public-domains.module';
import { LoyaltyModule } from '../../store/loyalty/loyalty.module';
import { SubscriptionsModule } from '../../store/subscriptions/subscriptions.module';
import { TablesModule } from '../../store/tables/tables.module';
import { EcommerceLoyaltyController } from './ecommerce-loyalty.controller';
import { EcommerceLoyaltyService } from './ecommerce-loyalty.service';
import { LoyaltyLimitsService } from './loyalty-limits.service';
import { LoyaltySiteService } from './loyalty-site.service';

/** QUI-1492 — activar y ver la tarjeta de fidelidad desde la tienda en línea. */
@Module({
  imports: [
    PrismaModule,
    S3Module,
    PublicDomainsModule,
    LoyaltyModule,
    SubscriptionsModule,
    TablesModule,
  ],
  controllers: [EcommerceLoyaltyController],
  providers: [EcommerceLoyaltyService, LoyaltyLimitsService, LoyaltySiteService],
})
export class EcommerceLoyaltyModule {}
