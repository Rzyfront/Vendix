import { Module } from '@nestjs/common';
import { CatalogModule } from './catalog/catalog.module';
import { CartModule } from './cart/cart.module';
import { WishlistModule } from './wishlist/wishlist.module';
import { CheckoutModule } from './checkout/checkout.module';
import { AccountModule } from './account/account.module';
import { EcommerceLegalModule } from './legal/ecommerce-legal.module';
import { EcommerceReviewsModule } from './reviews/reviews.module';
import { EcommerceReservationsModule } from './reservations/ecommerce-reservations.module';
import { EcommerceCustomerQueueModule } from './customer-queue/ecommerce-customer-queue.module';
import { EcommerceInvoiceDataModule } from './invoice-data/ecommerce-invoice-data.module';
import { EcommerceDataCollectionModule } from './data-collection/ecommerce-data-collection.module';
import { EcommerceWorkflowsPublicModule } from './workflows-public/ecommerce-workflows-public.module';
import { EcommerceTablesModule } from './tables/ecommerce-tables.module';
import { EcommercePromotionsModule } from './promotions/ecommerce-promotions.module';
import { GeocodingModule } from './geocoding/geocoding.module';
import { RoutingModule } from './routing/routing.module';
import { ServiceSessionAccessModule } from './service-sessions/service-session-access.module';
import { EcommerceHospitalityModule } from './hospitality/ecommerce-hospitality.module';
import { EcommerceLoyaltyModule } from './loyalty/ecommerce-loyalty.module';
import { PaymentRequestsPublicModule } from './payment-requests/payment-requests-public.module';
import { VexiPublicModule } from './vexi-public/vexi-public.module';

/**
 * 🛒 Ecommerce Domain Module
 *
 * Provides customer-facing ecommerce functionality:
 * - CatalogModule: Public product browsing
 * - CartModule: Shopping cart management
 * - WishlistModule: User favorites
 * - CheckoutModule: Order placement
 * - AccountModule: Customer profile and orders
 * - EcommerceReviewsModule: Product reviews and ratings
 * - EcommerceTablesModule: QR-por-mesa table resolution + auto-pedido
 */
@Module({
  imports: [
    CatalogModule,
    CartModule,
    WishlistModule,
    CheckoutModule,
    AccountModule,
    EcommerceLegalModule,
    EcommerceReviewsModule,
    EcommerceReservationsModule,
    EcommerceCustomerQueueModule,
    EcommerceInvoiceDataModule,
    EcommerceDataCollectionModule,
    EcommerceWorkflowsPublicModule,
    EcommerceTablesModule,
    EcommercePromotionsModule,
    GeocodingModule,
    RoutingModule,
    ServiceSessionAccessModule,
    EcommerceHospitalityModule,
    PaymentRequestsPublicModule,
    EcommerceLoyaltyModule,
    // Vexi público F2: chat de cara al cliente en las apps públicas.
    VexiPublicModule,
  ],
})
export class EcommerceDomainModule {}
