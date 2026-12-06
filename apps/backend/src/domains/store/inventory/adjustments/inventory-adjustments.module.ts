import { Module, OnModuleInit } from '@nestjs/common';
import { BulkUploadsModule } from '../../bulk-uploads/bulk-uploads.module';
import { BulkUploadHandlerRegistry } from '../../bulk-uploads/bulk-upload-handler.registry';
import { InventoryAdjustmentsBulkJobHandler } from './inventory-adjustments-bulk-job.handler';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { InventoryAdjustmentsService } from './inventory-adjustments.service';
import { InventoryAdjustmentsBulkService } from './inventory-adjustments-bulk.service';
import { InventoryCountScannerService } from './inventory-count-scanner.service';
import { InventoryAdjustmentsController } from './inventory-adjustments.controller';
import { InventoryTransactionsModule } from '../transactions/inventory-transactions.module';
import { PrismaModule } from '../../../../prisma/prisma.module';
import { StockLevelManager } from '../shared/services/stock-level-manager.service';
import { ResponseModule } from '@common/responses/response.module';
import { S3Module } from '@common/services/s3.module';
import { AiIngestModule } from '@common/ai-ingest/ai-ingest.module';
import { StoreSkuGeneratorService } from './store-sku-generator.service';
import { ProductReservationsService } from './product-reservations.service';
import { SettingsModule } from '../../settings/settings.module';

@Module({
  controllers: [InventoryAdjustmentsController],
  providers: [
    InventoryAdjustmentsService,
    InventoryAdjustmentsBulkService,
    InventoryAdjustmentsBulkJobHandler,
    InventoryCountScannerService,
    StockLevelManager,
    StoreSkuGeneratorService,
    ProductReservationsService,
  ],
  imports: [
    InventoryTransactionsModule,
    BulkUploadsModule,
    PrismaModule,
    EventEmitterModule,
    ResponseModule,
    SettingsModule,
    S3Module,
    // ia-cargas F5a: the count scan reads sheets, PDFs and photos with the
    // shared ai-ingest pipeline.
    AiIngestModule,
  ],
  exports: [InventoryAdjustmentsService, StoreSkuGeneratorService],
})
export class InventoryAdjustmentsModule implements OnModuleInit {
  constructor(
    private readonly bulkJobRegistry: BulkUploadHandlerRegistry,
    private readonly bulkJobHandler: InventoryAdjustmentsBulkJobHandler,
  ) {}

  onModuleInit(): void {
    // QUI-1009: ajuste masivo de inventario durable.
    this.bulkJobRegistry.register(this.bulkJobHandler);
  }
}
