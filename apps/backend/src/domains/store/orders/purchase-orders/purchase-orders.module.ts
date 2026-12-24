import { Module, OnModuleInit } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import { createPurchasingTools } from '../../../../ai-engine/tools/domains/purchasing.tools';
import { createBulkPurchaseOrderTools } from '../../../../ai-engine/tools/domains/bulk-purchase-orders.tools';
import { PurchaseOrdersController } from './purchase-orders.controller';
import { PurchaseOrdersService } from './purchase-orders.service';
import { PurchaseVatContributionService } from './purchase-vat-contribution.service';
import { SuppliersService } from '../../inventory/suppliers/suppliers.service';
import { InventoryAdjustmentsService } from '../../inventory/adjustments/inventory-adjustments.service';
import { InvoiceScannerService } from './invoice-scanner.service';
import { PaymentReceiptScanProcessor } from './payment-receipt-scan.processor';
import { InvoiceRevalidateProcessor } from './invoice-revalidate.processor';
import { InvoiceScanProcessor } from './invoice-scan.processor';
import { PurchaseOrderReceiveProcessor } from './purchase-order-receive.processor';
import { PurchaseOrderReceiveQueueService } from './purchase-order-receive-queue.service';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../../prisma/prisma.module';
import { InventoryModule } from '../../inventory/inventory.module';
import { S3Module } from '@common/services/s3.module';
import { SettingsModule } from '../../settings/settings.module';
import { AccountsPayableModule } from '../../accounts-payable/accounts-payable.module';
import { AiIngestModule } from '@common/ai-ingest/ai-ingest.module';
import { WithholdingTaxModule } from '../../withholding-tax/withholding-tax.module';

@Module({
  imports: [
    ResponseModule,
    PrismaModule,
    InventoryModule,
    S3Module,
    SettingsModule,
    // FASE 3 — el PurchaseOrdersService inyecta AccountsPayableService para
    // espejar pagos PO→AP y backfill de anticipos.
    AccountsPayableModule,
    // R9 · DT-76 — LateWithholdingService (retención tardía en el pago).
    WithholdingTaxModule,
    // ia-cargas F3 — lector común de documentos (páginas, texto nativo primero)
    // y extracción con esquema para facturas, revalidación y comprobantes.
    AiIngestModule,
    // FASE TRACK B2 — cola dedicada `payment-receipt-scan` para OCR async
    // de comprobantes de pago (calque de dispatch-notes `receipt-scan` y
    // expenses `expense-scan`). El root BullMQ ya está configurado
    // globalmente por AIQueueModule; aquí solo registramos la cola del dominio.
    BullModule.registerQueue({ name: 'payment-receipt-scan' }),
    // QUI-855 paso 8a — cola dedicada `invoice-revalidate` (revalidación con IA
    // de la precarga de compras; 202 + job_id + poll con IDOR por tienda).
    BullModule.registerQueue({ name: 'invoice-revalidate' }),
    // Escaneo IA async de facturas de compra (202 + job_id + poll con IDOR).
    BullModule.registerQueue({ name: 'invoice-scan' }),
    // Recepción asíncrona por lotes de 100 de OC grandes (202 + job_id + poll).
    BullModule.registerQueue({ name: 'purchase-order-receive' }),
  ],
  controllers: [PurchaseOrdersController],
  providers: [
    PurchaseOrdersService,
    PurchaseVatContributionService,
    InvoiceScannerService,
    PaymentReceiptScanProcessor,
    InvoiceRevalidateProcessor,
    InvoiceScanProcessor,
    PurchaseOrderReceiveQueueService,
    PurchaseOrderReceiveProcessor,
  ],
  exports: [PurchaseOrdersService, PurchaseOrderReceiveQueueService],
})
export class PurchaseOrdersModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly purchaseOrdersService: PurchaseOrdersService,
    // Viene de `SuppliersModule`, re-exportado por `InventoryModule` (ya
    // importado arriba): se inyecta sin agregar ninguna arista al grafo.
    private readonly suppliersService: SuppliersService,
    // Viene de `InventoryAdjustmentsModule`, re-exportado por `InventoryModule`.
    private readonly adjustmentsService: InventoryAdjustmentsService,
  ) {}

  /**
   * O-33..O-36: compras vía `PurchaseOrdersService` (dueño de la máquina de
   * estados de la OC y de la guarda PO_VARIANT_001). Registro
   * descentralizado en el módulo dueño, no en `AIEngineModule` (ciclo DI).
   */
  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createPurchasingTools({
        purchaseOrdersService: this.purchaseOrdersService,
        suppliersService: this.suppliersService,
        adjustmentsService: this.adjustmentsService,
      }),
    );

    // `create_purchase_orders`: una orden por proveedor en una sola aprobación.
    this.toolRegistry.registerMany(
      createBulkPurchaseOrderTools({
        purchaseOrdersService: this.purchaseOrdersService,
      }),
    );
  }
}
