import { Module, OnModuleInit } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { S3Module } from '@common/services/s3.module';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createVexDesignTools } from '../../../ai-engine/tools/domains/vex-design.tools';
import { AIChatModule } from '../ai-chat/ai-chat.module';
import { AppsController } from './apps.controller';
import { AppMediaController } from './media/app-media.controller';
import { AppMediaModule } from './media/app-media.module';
import { AppMediaPublicController } from './media/app-media-public.controller';
import { AppsService } from './apps.service';
import { VexDesignController } from './vex-design/vex-design.controller';
import { VexDesignService } from './vex-design/vex-design.service';
import { ProductPageAppController } from './product-page/product-page-app.controller';
import { ProductPageAppService } from './product-page/product-page-app.service';
import { ProductPagePublicController } from './product-page/product-page-public.controller';
import { ProductPageViewService } from './product-page/product-page-view.service';
import { ServicePageAppController } from './service-page/service-page-app.controller';
import { ServicePageAppService } from './service-page/service-page-app.service';
import { ServicePagePublicController } from './service-page/service-page-public.controller';
import { ServicePageViewService } from './service-page/service-page-view.service';
import { AppDomainService } from './shared/app-domain.service';
import { AppPageService } from './shared/app-page.service';
import { LodgingReservationsModule } from '../hospitality/reservations/reservations.module';
import { PaymentLinksModule } from '../payment-links/payment-links.module';
import { PromotionsModule } from '../promotions/promotions.module';
import { StorefrontSharedModule } from '../../ecommerce/shared/storefront-shared.module';
import { BookingAppController } from './booking/booking-app.controller';
import { BookingAppService } from './booking/booking-app.service';
import { BookingCheckinService } from './booking/booking-checkin.service';
import { BookingPoliciesService } from './booking/booking-policies';
import { BookingPublicController } from './booking/booking-public.controller';
import { BookingViewService } from './booking/booking-view.service';
import { StoreHomeAppController } from './store-home/store-home-app.controller';
import { StoreHomeAppService } from './store-home/store-home-app.service';
import { StoreHomePublicController } from './store-home/store-home-public.controller';
import { StoreHomeViewService } from './store-home/store-home-view.service';
import { CrmModule } from '../crm/crm.module';
import { StoreBootstrapHelper } from '@common/helpers/store-bootstrap.helper';
import { LandingPageAppController } from './landing/landing-page-app.controller';
import { LandingPageAppService } from './landing/landing-page-app.service';
import { LandingPagePublicController } from './landing/landing-page-public.controller';
import { LandingLeadService } from './landing/landing-lead.service';

/** Apps — catálogo de aplicaciones web por tienda (odd/tasks/apps-module.md). */
@Module({
  // Booking (Fase 4) opens the PMS online check-in link to the guest; the
  // store home (Fase 5) signs the brand logo; the landing page (Fase 6)
  // reuses the CRM contact flow for its leads.
  imports: [
    ResponseModule,
    PrismaModule,
    LodgingReservationsModule,
    S3Module,
    // Store gallery, shared with the print formats (QUI-1200 D3).
    AppMediaModule,
    CrmModule,
    PaymentLinksModule,
    // Fuente única de precio del catálogo y promociones activas para la vista previa.
    StorefrontSharedModule,
    PromotionsModule,
    // Apps F4 — reutiliza el stream SSE existente de Vex (`AIChatService`).
    AIChatModule,
  ],
  controllers: [
    // Antes que AppsController: `store/apps/media` y `store/apps/design-chat` no deben caer en `:kind`.
    AppMediaController,
    AppMediaPublicController,
    VexDesignController,
    ProductPageAppController,
    ProductPagePublicController,
    ServicePageAppController,
    ServicePagePublicController,
    BookingAppController,
    BookingPublicController,
    StoreHomeAppController,
    StoreHomePublicController,
    LandingPageAppController,
    LandingPagePublicController,
    AppsController,
  ],
  providers: [
    VexDesignService,
    AppsService,
    AppDomainService,
    AppPageService,
    ProductPageAppService,
    ProductPageViewService,
    ServicePageAppService,
    ServicePageViewService,
    BookingAppService,
    BookingViewService,
    BookingCheckinService,
    BookingPoliciesService,
    StoreHomeAppService,
    StoreHomeViewService,
    LandingPageAppService,
    LandingLeadService,
    // Default CRM pipeline for the landing leads (same helper as the CRM).
    StoreBootstrapHelper,
  ],
  exports: [AppsService],
})
export class AppsModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly vexDesign: VexDesignService,
  ) {}

  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createVexDesignTools({ design: this.vexDesign }),
    );
  }
}
