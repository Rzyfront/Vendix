import { Module, OnModuleInit } from '@nestjs/common';
import { LodgingIndustryGuard } from '@common/guards/lodging-industry.guard';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../../prisma/prisma.module';
import { ProductsModule } from '../../products/products.module';
import { UnitTypesController } from './unit-types.controller';
import { UnitTypesService } from './unit-types.service';
import { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import { createRoomTypeTools } from '../../../../ai-engine/tools/domains/lodging-lists.tools';
import { StoreModuleGateService } from '../../../../common/access/store-module-gate.service';

@Module({
  imports: [ResponseModule, PrismaModule, ProductsModule],
  controllers: [UnitTypesController],
  providers: [UnitTypesService, LodgingIndustryGuard],
  exports: [UnitTypesService],
})
export class UnitTypesModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly unitTypesService: UnitTypesService,
    private readonly storeModuleGate: StoreModuleGateService,
  ) {}

  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createRoomTypeTools({
        unitTypesService: this.unitTypesService,
        moduleGate: this.storeModuleGate,
      }),
    );
  }
}
