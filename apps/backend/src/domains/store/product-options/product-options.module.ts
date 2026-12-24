import { Module, OnModuleInit } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { S3Module } from '@common/services/s3.module';
import { ProductOptionsService } from './product-options.service';
import { OptionPricingService } from './option-pricing.service';
import { ProductOptionsController } from './product-options.controller';
import { EcommerceProductOptionsController } from './ecommerce-product-options.controller';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createProductOptionGroupTools } from '../../../ai-engine/tools/domains/venue-lists.tools';
import { StoreLookupsService } from '../../../ai-engine/store-lookups.service';
import { StoreModuleGateService } from '../../../common/access/store-module-gate.service';

/** Adiciones de producto. Inerte mientras `product_options.enabled` sea false. */
@Module({
  imports: [ResponseModule, PrismaModule, S3Module],
  controllers: [ProductOptionsController, EcommerceProductOptionsController],
  providers: [ProductOptionsService, OptionPricingService],
  exports: [ProductOptionsService, OptionPricingService],
})
export class ProductOptionsModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly productOptionsService: ProductOptionsService,
    private readonly storeLookups: StoreLookupsService,
    private readonly storeModuleGate: StoreModuleGateService,
  ) {}

  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createProductOptionGroupTools({
        productOptionsService: this.productOptionsService,
        lookups: this.storeLookups,
        moduleGate: this.storeModuleGate,
      }),
    );
  }
}
