import { Module, OnModuleInit } from '@nestjs/common';
import { LodgingIndustryGuard } from '@common/guards/lodging-industry.guard';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../../prisma/prisma.module';
import { UnitsController } from './units.controller';
import { UnitsService } from './units.service';
import { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import { createRoomTools } from '../../../../ai-engine/tools/domains/lodging-lists.tools';
import { StoreLookupsService } from '../../../../ai-engine/store-lookups.service';
import { StoreModuleGateService } from '../../../../common/access/store-module-gate.service';

@Module({
  imports: [ResponseModule, PrismaModule],
  controllers: [UnitsController],
  providers: [UnitsService, LodgingIndustryGuard],
  exports: [UnitsService],
})
export class UnitsModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly unitsService: UnitsService,
    private readonly storeLookups: StoreLookupsService,
    private readonly storeModuleGate: StoreModuleGateService,
  ) {}

  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createRoomTools({
        unitsService: this.unitsService,
        lookups: this.storeLookups,
        moduleGate: this.storeModuleGate,
      }),
    );
  }
}
