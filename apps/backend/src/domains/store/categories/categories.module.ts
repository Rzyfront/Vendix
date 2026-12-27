import { Module, OnModuleInit } from '@nestjs/common';
import { MulterModule } from '@nestjs/platform-express';
import { CategoriesService } from './categories.service';
import { CategoriesController } from './categories.controller';

import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createCategoryTools } from '../../../ai-engine/tools/domains/catalog-taxonomy.tools';
import { createCategoryListTools } from '../../../ai-engine/tools/domains/store-lists.tools';
import { StoreLookupsService } from '../../../ai-engine/store-lookups.service';
import { StoreModuleGateService } from '../../../common/access/store-module-gate.service';

@Module({
  imports: [ResponseModule, PrismaModule, MulterModule.register()],
  controllers: [CategoriesController],
  providers: [CategoriesService],
  exports: [CategoriesService],
})
export class CategoriesModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly categoriesService: CategoriesService,
    private readonly storeLookups: StoreLookupsService,
    private readonly storeModuleGate: StoreModuleGateService,
  ) {}

  /** Tools de categorías para el agente. `AIToolRegistry` es global: sin imports extra ni ciclos. */
  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createCategoryTools({ categoriesService: this.categoriesService }),
    );
    this.toolRegistry.registerMany(
      createCategoryListTools({
        categoriesService: this.categoriesService,
        lookups: this.storeLookups,
        moduleGate: this.storeModuleGate,
      }),
    );
  }
}
