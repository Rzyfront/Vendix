import { Module, forwardRef } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { DispatchNotesService } from './dispatch-notes.service';
import { DispatchNotesController } from './dispatch-notes.controller';
import { ReceiptScanProcessor } from './receipt-scan.processor';
import { DispatchNoteFlowService } from './dispatch-note-flow/dispatch-note-flow.service';
import { DispatchNotePdfModule } from './pdf/dispatch-note-pdf.module';
import { DispatchNumberGenerator } from './utils/dispatch-number-generator';
import { RouteNumberGenerator } from '../dispatch-routes/utils/route-number-generator';
import { DispatchNoteEventsListener } from './listeners/dispatch-note-events.listener';
import { DispatchFulfillmentListener } from './listeners/dispatch-fulfillment.listener';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { S3Module } from '../../../common/services/s3.module';
import { InventoryModule } from '../inventory/inventory.module';
// QUI-431 — explicit import so the serial pool + enforcement services are
// available for injection into DispatchNoteFlowService / the events listener.
// (InventoryModule already re-exports this module; the explicit import documents
// the dependency and is harmless.)
import { InventorySerialNumbersModule } from '../inventory/serial-numbers/inventory-serial-numbers.module';
import { OrderStockCommitModule } from '../inventory/shared/order-stock-commit.module';
import { PurchaseOrdersModule } from '../orders/purchase-orders/purchase-orders.module';
// QUI-498 — order ↔ remisión unification: import OrderFlowModule so the events
// listener can inject OrderFlowService and reconcile the linked order's state
// (and clear the COD balance) from a standalone remisión delivered/invoiced.
// Acyclic: OrderFlowModule does NOT import DispatchNotesModule (nor transitively
// via Prisma/Response/CashRegisters/Settings/Serials/OrderStockCommit).
import { DispatchCouriersModule } from '../dispatch-couriers/dispatch-couriers.module';
import { KitchenFireModule } from '../kitchen-fire/kitchen-fire.module';
import { OrderHistoryModule } from '../orders/order-history/order-history.module';
import { OrderFlowModule } from '../orders/order-flow/order-flow.module';
// ADR-15 §4 (CP-pos-exclusive-tax-double-charge, unificación
// remisión-gateway) — `DispatchNotesController` llama `PrintGatewayService`
// en `POST /:id/pdf` en vez de a `DispatchNotePdfService` directo.
// La arista es de UN SOLO sentido: `PrintFormatsModule` NO importa este
// módulo, toma `DispatchNotePdfService` del módulo hoja `DispatchNotePdfModule`
// (el porqué, con el error de arranque medido, está en
// `pdf/dispatch-note-pdf.module.ts`). El `forwardRef` de acá se queda porque
// `PrintFormatsModule` sí tiene otras aristas que vuelven a este dominio por
// `store.module.ts`, y cuesta cero.
import { PrintFormatsModule } from '../print-formats/print-formats.module';
import { AiIngestModule } from '../../../common/ai-ingest/ai-ingest.module';
import { ReceiptScanReaderService } from './receipt-scan-reader.service';
import { ReturnReplacementService } from './return-replacement.service';
import { CreditNoteBalanceService } from '../invoicing/credit-notes/credit-note-balance.service';

@Module({
  imports: [
    ResponseModule,
    PrismaModule,
    S3Module,
    // ia-cargas F5a: the receipt scan reads PDFs and photos by pages.
    AiIngestModule,
    // ADR-15 §4 — el PDF de la remisión vive en su propio módulo hoja, que
    // también consume `PrintFormatsModule`. Ver `pdf/dispatch-note-pdf.module.ts`.
    DispatchNotePdfModule,
    InventoryModule,
    InventorySerialNumbersModule,
    OrderStockCommitModule,
    PurchaseOrdersModule,
    OrderFlowModule,
    // Despacho rápido: tableros, historial y nombres de domiciliario.
    KitchenFireModule,
    OrderHistoryModule,
    DispatchCouriersModule,
    // Async purchase-receipt OCR scanner. BullMQ root is already configured
    // globally (embeddings/ai-generation); each domain only registers its own
    // queue. Producer: DispatchNotesService.enqueueReceiptScan; consumer:
    // ReceiptScanProcessor.
    BullModule.registerQueue({ name: 'receipt-scan' }),
    // ADR-15 §4 — ver comentario del import de `PrintFormatsModule` arriba.
    forwardRef(() => PrintFormatsModule),
  ],
  controllers: [DispatchNotesController],
  providers: [
    DispatchNotesService,
    DispatchNoteFlowService,
    DispatchNumberGenerator,
    RouteNumberGenerator,
    // QUI-1127 fase 2 — $0 replacement shipment from a partial-delivery return.
    ReturnReplacementService,
    // QUI-1383: reads the credit notes of a return. Declared here (it only needs
    // StorePrismaService), as OrderFlowModule does, not to import InvoicingModule.
    CreditNoteBalanceService,
    DispatchNoteEventsListener,
    // Bug C — recomputes orders.dispatch_fulfillment on confirm/deliver/void
    // so a fully-remitida order stops showing as despachable.
    DispatchFulfillmentListener,
    // receipt-scan queue worker — injects DispatchNotesService and restores the
    // tenant RequestContext from the job payload before running the OCR.
    ReceiptScanProcessor,
    // ia-cargas F5a: document side of the receipt scan (S3 copy of the
    // upload + shared page reader).
    ReceiptScanReaderService,
  ],
  exports: [
    DispatchNotesService,
    // QUI-1127: the route partial-delivery settle numbers the customer-return
    // note it creates (tx-aware generator) and receives it post-commit through
    // the regular flow. DispatchRoutesModule imports this module (acyclic).
    DispatchNumberGenerator,
    DispatchNoteFlowService,
    // QUI-1383: las devoluciones por resolver muestran su reposición.
    ReturnReplacementService,
    // ADR-15 §4 — se re-exporta el módulo hoja, no el proveedor suelto: quien
    // importe `DispatchNotesModule` sigue viendo `DispatchNotePdfService` sin
    // que exista una segunda declaración del servicio.
    DispatchNotePdfModule,
  ],
})
export class DispatchNotesModule {}
