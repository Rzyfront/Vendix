import { Module, OnModuleInit } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { S3Module } from '@common/services/s3.module';
import { InventoryModule } from '../inventory/inventory.module';
import { RecipesModule } from '../recipes/recipes.module';
import { ProductionOrdersModule } from '../production/production.module';
import { FormulasController } from './formulas/formulas.controller';
import { FormulasService } from './formulas/formulas.service';
import { ManufacturingOrdersController } from './orders/manufacturing-orders.controller';
import { ManufacturingOrdersService } from './orders/manufacturing-orders.service';
import { ProductionOrdersListService } from './orders/production-orders-list.service';
import { OrderSequenceService } from './orders/order-sequence.service';
import { ManufacturingBatchDocumentService } from './orders/batch-document/manufacturing-batch-document.service';
import { ManufacturingPlantsController } from './plants/manufacturing-plants.controller';
import { ManufacturingPlantsService } from './plants/manufacturing-plants.service';
import { ManufacturingReportsController } from './reports/manufacturing-reports.controller';
import { ManufacturingReportsService } from './reports/manufacturing-reports.service';
import { ReportFilterLabelsService } from '../analytics/services/report-filter-labels.service';
import { ManufacturingSettingsController } from './settings/manufacturing-settings.controller';
import { ManufacturingSettingsService } from './settings/manufacturing-settings.service';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createProductionPlantTools } from '../../../ai-engine/tools/domains/venue-lists.tools';
import { StoreLookupsService } from '../../../ai-engine/store-lookups.service';
import { StoreModuleGateService } from '../../../common/access/store-module-gate.service';

/**
 * Módulo de Manufactura ("un motor, dos pieles"): reutiliza RecipesService y
 * ProductionOrdersService; solo agrega fórmulas, órdenes con consecutivo,
 * líneas planificado/consumido, costo real, lote, configuración y plantas (QUI-1013).
 */
@Module({
  imports: [
    ResponseModule,
    PrismaModule,
    S3Module,
    InventoryModule,
    RecipesModule,
    ProductionOrdersModule,
  ],
  controllers: [
    FormulasController,
    ManufacturingOrdersController,
    ManufacturingSettingsController,
    ManufacturingPlantsController,
    ManufacturingReportsController,
  ],
  providers: [
    FormulasService,
    ManufacturingOrdersService,
    ProductionOrdersListService,
    ManufacturingBatchDocumentService,
    ManufacturingSettingsService,
    OrderSequenceService,
    ManufacturingPlantsService,
    ManufacturingReportsService,
    ReportFilterLabelsService,
  ],
  exports: [FormulasService, ManufacturingOrdersService],
})
export class ManufacturingModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly plantsService: ManufacturingPlantsService,
    private readonly storeLookups: StoreLookupsService,
    private readonly storeModuleGate: StoreModuleGateService,
  ) {}

  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createProductionPlantTools({
        plantsService: this.plantsService,
        lookups: this.storeLookups,
        moduleGate: this.storeModuleGate,
      }),
    );
  }
}
