import { Module, OnModuleInit } from '@nestjs/common';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createProductionTools } from '../../../ai-engine/tools/domains/menus.tools';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { InventoryModule } from '../inventory/inventory.module';
import { InventoryAdjustmentsService } from '../inventory/adjustments/inventory-adjustments.service';
import { OrderStockCommitModule } from '../inventory/shared/order-stock-commit.module';
import { RecipesModule } from '../recipes/recipes.module';
import { S3Module } from '@common/services/s3.module';
import { SseBusModule } from '@common/sse-bus/sse-bus.module';
import { OrderSequenceService } from '../manufacturing/orders/order-sequence.service';
import { ProductionSaleLinkService } from './production-sale-link.service';
import { ProductionOrdersController } from './production-orders.controller';
import { ProductionOrdersService } from './production-orders.service';
import { ProductionSseService } from './production-sse.service';
import { ProductionSessionsController } from './sessions/production-sessions.controller';
import { ProductionSessionsService } from './sessions/production-sessions.service';

/**
 * ProductionOrdersModule — Restaurant Suite Fase C
 *
 * Provides the sub-recipe batch production flow. It depends on the
 * InventoryModule to reuse the singleton `StockLevelManager` and the
 * `InventoryTransactionsService` it owns (consumption + production
 * movements are audited through the same machinery as retail stock).
 *
 * No cross-store module is imported: tenant isolation is enforced by
 * `StorePrismaService` (auto-scope by `store_id`).
 */
@Module({
  imports: [
    ResponseModule,
    PrismaModule,
    InventoryModule,
    // QUI-995: sale-linked orders (delivery commit, add-ons, detail).
    OrderStockCommitModule,
    RecipesModule,
    S3Module,
    // QUI-949: lleva las actualizaciones del worker a las pestañas de la API.
    SseBusModule,
  ],
  controllers: [ProductionOrdersController, ProductionSessionsController],
  providers: [
    ProductionOrdersService,
    ProductionSaleLinkService,
    OrderSequenceService,
    ProductionSseService,
    // Sesión de producción del día (tienda + usuario + día de negocio).
    ProductionSessionsService,
  ],
  exports: [
    ProductionOrdersService,
    ProductionSaleLinkService,
    ProductionSseService,
    ProductionSessionsService,
  ],
})
export class ProductionOrdersModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly productionOrdersService: ProductionOrdersService,
    // Viene de `InventoryAdjustmentsModule`, re-exportado por `InventoryModule`.
    private readonly adjustmentsService: InventoryAdjustmentsService,
  ) {}

  /**
   * K-15: registro descentralizado en el módulo dueño, no en
   * `AIEngineModule` (ciclo DI). `AIToolRegistry` viene del módulo global.
   */
  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createProductionTools({
        productionOrdersService: this.productionOrdersService,
        adjustmentsService: this.adjustmentsService,
      }),
    );
  }
}
