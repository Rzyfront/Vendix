import { Module } from '@nestjs/common';
import { CartController } from './cart.controller';
import { CartService } from './cart.service';
import { PrismaModule } from '../../../prisma/prisma.module';
import { StorageModule } from '../../../storage.module';
import { SettingsModule } from '../../store/settings/settings.module';
import { InventoryModule } from '../../store/inventory/inventory.module';
import { ProductsModule } from '../../store/products/products.module';
import { PromotionsModule } from '../../store/promotions/promotions.module';
import { MenusModule } from '../../store/menus/menus.module';
import { ProductOptionsModule } from '../../store/product-options/product-options.module';
import { StorefrontSharedModule } from '../shared/storefront-shared.module';

@Module({
  imports: [
    PrismaModule,
    StorageModule,
    SettingsModule,
    InventoryModule,
    ProductsModule,
    // PromotionEngineService is used to estimate promotional discounts in
    // the cart summary endpoint. No write — pure quote.
    PromotionsModule,
    // MenuAvailabilityCheckerService enforces strict carta schedule on add.
    MenusModule,
    // StorefrontPriceService: misma aritmetica de precio que catalogo y
    // checkout. Sin el, el carrito volvia a resolver por su cuenta y publicaba
    // el precio de la unidad donde la vitrina publicaba el del paquete.
    StorefrontSharedModule,
    // Adiciones: misma validación y precio que caja, mesa y checkout.
    ProductOptionsModule,
  ],
  controllers: [CartController],
  providers: [CartService],
  exports: [CartService],
})
export class CartModule {}
