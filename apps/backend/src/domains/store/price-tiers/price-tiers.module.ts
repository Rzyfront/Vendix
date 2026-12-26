import { Module, OnModuleInit } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { PriceTiersController } from './price-tiers.controller';
import { PriceTiersService } from './price-tiers.service';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createPriceTierListTools } from '../../../ai-engine/tools/domains/store-lists-read.tools';

@Module({
  imports: [ResponseModule, PrismaModule],
  controllers: [PriceTiersController],
  providers: [PriceTiersService],
  exports: [PriceTiersService],
})
export class PriceTiersModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly priceTiersService: PriceTiersService,
  ) {}

  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createPriceTierListTools({
        priceTiersService: this.priceTiersService,
      }),
    );
  }
}
