import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { PrismaModule } from '../../../prisma/prisma.module';
import { ResponseModule } from '../../../common/responses/response.module';
import { NotificationsModule } from '../../store/notifications/notifications.module';
import { PlansController } from './controllers/plans.controller';
import { PlansService } from './services/plans.service';
import { PartnersController } from './controllers/partners.controller';
import { PartnersService } from './services/partners.service';
import {
  PromotionalController,
  OrgPromoAssignController,
} from './controllers/promotional.controller';
import { PromotionalService } from './services/promotional.service';
import { ActiveSubscriptionsController } from './controllers/active-subscriptions.controller';
import { ActiveSubscriptionsService } from './services/active-subscriptions.service';
import { DunningController } from './controllers/dunning.controller';
import { DunningService } from './services/dunning.service';
import { PayoutsController } from './controllers/payouts.controller';
import { SubscriptionPaymentsController } from './controllers/subscription-payments.controller';
import { PayoutsService } from './services/payouts.service';
import { EventsController } from './controllers/events.controller';
import { EventsService } from './services/events.service';
import { SubscriptionsStatsController } from './controllers/stats.controller';
import { SubscriptionsStatsService } from './services/stats.service';
import { SubscriptionMetricsController } from './controllers/metrics.controller';
import { SubscriptionMetricsService } from './services/subscription-metrics.service';
import { ManualPaymentController } from './controllers/manual-payment.controller';
import { AiTopupAdminController } from './controllers/ai-topup-admin.controller';
import { AiPoolRatesAdminController } from './controllers/ai-pool-rates-admin.controller';
import { AiPoolRatesAdminService } from './services/ai-pool-rates-admin.service';
import { StorePlanActivationController } from './controllers/store-plan-activation.controller';
import { StorePlanActivationService } from './services/store-plan-activation.service';
import { StorePlanActivationCatalogService } from './services/store-plan-activation-catalog.service';
import {
  RewardsController,
  StoreCouponController,
} from './rewards/rewards.controller';
import { RewardsService } from './rewards/rewards.service';
import { RewardNoticesService } from './rewards/reward-notices.service';
import { StoreCouponService } from './rewards/store-coupon.service';
import { EmailModule } from '../../../email/email.module';
import { VendixWhatsappModule } from '../../../vendix-whatsapp/vendix-whatsapp.module';
import { PlatformGatewayModule } from './gateway/gateway.module';
import { SubscriptionFiscalModule } from './fiscal/subscription-fiscal.module';

@Module({
  imports: [
    PrismaModule,
    ResponseModule,
    NotificationsModule,
    EmailModule,
    VendixWhatsappModule,
    PlatformGatewayModule,
    SubscriptionFiscalModule,
    BullModule.registerQueue({ name: 'subscription-payment-retry' }),
  ],
  controllers: [
    PlansController,
    PartnersController,
    PromotionalController,
    OrgPromoAssignController,
    ActiveSubscriptionsController,
    DunningController,
    PayoutsController,
    SubscriptionPaymentsController,
    EventsController,
    SubscriptionsStatsController,
    SubscriptionMetricsController,
    ManualPaymentController,
    AiTopupAdminController,
    AiPoolRatesAdminController,
    StorePlanActivationController,
    RewardsController,
    StoreCouponController,
  ],
  providers: [
    PlansService,
    PartnersService,
    PromotionalService,
    ActiveSubscriptionsService,
    DunningService,
    PayoutsService,
    EventsService,
    SubscriptionsStatsService,
    SubscriptionMetricsService,
    AiPoolRatesAdminService,
    StorePlanActivationService,
    StorePlanActivationCatalogService,
    RewardsService,
    RewardNoticesService,
    StoreCouponService,
  ],
  exports: [
    PlansService,
    PartnersService,
    PromotionalService,
    ActiveSubscriptionsService,
    DunningService,
    PayoutsService,
    EventsService,
    SubscriptionsStatsService,
    SubscriptionMetricsService,
    PlatformGatewayModule,
    SubscriptionFiscalModule,
  ],
})
export class SuperadminSubscriptionsModule {}
