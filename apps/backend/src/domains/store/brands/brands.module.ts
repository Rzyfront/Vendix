import { Module, OnModuleInit } from '@nestjs/common';
import { MulterModule } from '@nestjs/platform-express';
import { BrandsService } from './brands.service';
import { BrandsController } from './brands.controller';
import { ResponseModule } from '@common/responses/response.module';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { PrismaModule } from '../../../prisma/prisma.module';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createBrandTools } from '../../../ai-engine/tools/domains/catalog-taxonomy.tools';
import { createBrandListTools } from '../../../ai-engine/tools/domains/store-lists.tools';
import { StoreLookupsService } from '../../../ai-engine/store-lookups.service';
import { StoreModuleGateService } from '../../../common/access/store-module-gate.service';

@Module({
  imports: [ResponseModule, PrismaModule, MulterModule.register()],
  controllers: [BrandsController],
  providers: [BrandsService, PermissionsGuard],
  exports: [BrandsService],
})
export class BrandsModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly brandsService: BrandsService,
    private readonly storeLookups: StoreLookupsService,
    private readonly storeModuleGate: StoreModuleGateService,
  ) {}

  /** Tools de marcas para el agente. `AIToolRegistry` es global: sin imports extra ni ciclos. */
  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createBrandTools({ brandsService: this.brandsService }),
    );
    this.toolRegistry.registerMany(
      createBrandListTools({
        brandsService: this.brandsService,
        lookups: this.storeLookups,
        moduleGate: this.storeModuleGate,
      }),
    );
  }
}
