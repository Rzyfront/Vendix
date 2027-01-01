import { Module, OnModuleInit, forwardRef } from '@nestjs/common';
import { OrdersService } from './orders.service';
import { OrdersController } from './orders.controller';
import { OrdersBulkController } from './orders-bulk.controller';
import { OrdersBulkService } from './orders-bulk.service';
import { OrdersBulkEditController } from './orders-bulk-edit.controller';
import { OrdersBulkEditService } from './orders-bulk-edit.service';
import { ScheduledOrdersModule } from '../scheduled-orders/scheduled-orders.module';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { S3Module } from '@common/services/s3.module';
import { StockTransfersModule } from './stock-transfers/stock-transfers.module';
import { ReturnOrdersModule } from './return-orders/return-orders.module';
import { PaymentsModule } from '../payments/payments.module';
import { OrderFlowModule } from './order-flow/order-flow.module';
import { SettingsModule } from '../settings/settings.module';
import { ShippingModule } from '../shipping/shipping.module';
import { DispatchNotesModule } from '../dispatch-notes/dispatch-notes.module';
import { DispatchRoutesModule } from '../dispatch-routes/dispatch-routes.module';
import { VendixPrintModule } from '../vendix-print/vendix-print.module';
import { DispatchTicketQueueService } from '../vendix-print/services/dispatch-ticket-queue.service';
import { StockLevelManager } from '../inventory/shared/services/stock-level-manager.service';
import { StockValidatorService } from '../inventory/shared/services/stock-validator.service';
import { SellableStockAllocator } from '../inventory/shared/services/sellable-stock-allocator.service';
import { InventoryAdjustmentsModule } from '../inventory/adjustments/inventory-adjustments.module';
import { InventoryAdjustmentsService } from '../inventory/adjustments/inventory-adjustments.service';
import { InventoryTransactionsService } from '../inventory/transactions/inventory-transactions.service';
import { OrderEtaService } from './services/order-eta.service';
import { SaleTicketClaimController } from './sale-ticket-claim.controller';
import { SaleTicketClaimService } from './services/sale-ticket-claim.service';
import { OrderShippingTaxRepairService } from './services/order-shipping-tax-repair.service';
import { PurchaseOrdersModule } from './purchase-orders/purchase-orders.module';
import { PromotionsModule } from '../promotions/promotions.module';
import { CouponsModule } from '../coupons/coupons.module';
// Vexi tool families owned by this domain. AIToolRegistry comes from the
// @Global() AIEngineModule, so it is injectable WITHOUT importing that module
// here — importing it would risk a cycle, since it is global and this domain
// is one of its data sources.
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createOrdersTools } from '../../../ai-engine/tools/domains/orders.tools';
import { createSalesTools } from '../../../ai-engine/tools/domains/sales.tools';
import { createOrderWriteTools } from '../../../ai-engine/tools/domains/writes.tools';
import { OrderFlowService } from './order-flow/order-flow.service';
import { RefundFlowService } from './order-flow/services/refund-flow.service';
import { ReturnDecisionService } from './order-flow/services/return-decision.service';
import { AnalyticsModule } from '../analytics/analytics.module';
import { CashRegistersModule } from '../cash-registers/cash-registers.module';
import { SalesAnalyticsService } from '../analytics/services/sales-analytics.service';
import { ProductsAnalyticsService } from '../analytics/services/products-analytics.service';
import { SessionsService } from '../cash-registers/sessions/sessions.service';
import { DispatchNotesService } from '../dispatch-notes/dispatch-notes.service';
// Carril B - B3: NotificationsSseService es el hub compartido por tienda que
// el endpoint `@Sse('orders/stream')` consume. OrderSseService lo envuelve
// con un payload tipado para el dominio `orders`.
import { NotificationsModule } from '../notifications/notifications.module';
import { OrderSseService } from './services/order-sse.service';
// Release-853 paso 10 — el cambio de titular se propaga al borrador de la
// factura con `InvoicingService.update`. `forwardRef` defensivo: facturación
// no importa este módulo hoy, pero ambos dominios se referencian vía eventos
// y seeds, y el ciclo rompería el arranque en silencio.
import { InvoicingModule } from '../invoicing/invoicing.module';
import { OrderItemChangesController } from './item-changes/order-item-changes.controller';
import { OrderItemChangesService } from './item-changes/order-item-changes.service';
import { PriceResolverService } from '../products/services/price-resolver.service';
import { KitchenFireModule } from '../kitchen-fire/kitchen-fire.module'; // QUI-650: fire en la misma tx (sin ciclo: KitchenFireModule no importa OrdersModule)
import { OrderLeaseModule } from '../../../common/locks/order-lease.module';
import { OrderHistoryModule } from './order-history/order-history.module'; // Plan order-truth-and-invoice-tz — OrdersService inyecta OrderHistoryService directo (customer_changed / shipping_assigned)
import { ServiceAllocationModule } from '../reservations/service-allocation.module';

@Module({
  imports: [
    ResponseModule,
    PrismaModule,
    S3Module,
    OrderLeaseModule, // lease por orden de las operaciones masivas
    StockTransfersModule,
    ReturnOrdersModule,
    forwardRef(() => PaymentsModule),
    OrderFlowModule,
    SettingsModule,
    ShippingModule,
    DispatchNotesModule,
    DispatchRoutesModule,
    // El tiquete de la remisión que confirma el asistente de IA. No importa órdenes: sin ciclo.
    VendixPrintModule,
    // QUI-1412: reprogramar en lote. No importa órdenes: sin ciclo.
    ScheduledOrdersModule,
    PurchaseOrdersModule,
    // Sources for the `sales` and `orders` Vexi tool families. Both modules
    // only import ResponseModule + PrismaModule, so neither introduces a cycle.
    AnalyticsModule,
    CashRegistersModule,
    PromotionsModule,
    CouponsModule,
    // Carril B - B3: necesario para inyectar NotificationsSseService.
    NotificationsModule,
    // Release-853 paso 10: propagación del titular al borrador de factura.
    forwardRef(() => InvoicingModule),
    OrderHistoryModule,
    ServiceAllocationModule,
    KitchenFireModule,
    // Las herramientas de reembolso dicen qué productos manejan inventario.
    InventoryAdjustmentsModule,
  ],
  controllers: [
    OrdersController,
    OrdersBulkController,
    OrdersBulkEditController,
    OrderItemChangesController,
    SaleTicketClaimController,
  ],
  providers: [
    OrdersService,
    OrdersBulkService,
    OrdersBulkEditService,
    OrderItemChangesService,
    // Sin dependencias; mismo patrón que PaymentsModule (precio de tarifa).
    PriceResolverService,
    StockLevelManager,
    StockValidatorService,
    SellableStockAllocator,
    InventoryTransactionsService,
    OrderEtaService,
    SaleTicketClaimService,
    // Carril B - B3: hub tipado de eventos de orden para SSE.
    OrderSseService,
    // B5: reparación de la copia del impuesto del envío.
    OrderShippingTaxRepairService,
  ],
  exports: [OrdersService, OrderFlowModule, OrderEtaService, OrderSseService],
})
export class OrdersModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly ordersService: OrdersService,
    private readonly dispatchNotesService: DispatchNotesService,
    private readonly sessionsService: SessionsService,
    private readonly salesAnalyticsService: SalesAnalyticsService,
    private readonly productsAnalyticsService: ProductsAnalyticsService,
    // Único escritor legítimo de `orders.state` (QUI-557). Viene de
    // `OrderFlowModule`, que este módulo ya importa y reexporta.
    private readonly orderFlowService: OrderFlowService,
    // Dueño de preview/create de reembolsos (O-25/O-26). También lo exporta
    // `OrderFlowModule`, ya importado arriba: cero imports nuevos.
    private readonly refundFlowService: RefundFlowService,
    // Guarda no-overselling para crear/editar órdenes (O-19/O-20).
    // Provider local de este módulo (ver `providers`).
    private readonly stockValidatorService: StockValidatorService,
    // Dueño del carril masivo preview/transition (O-28). Provider local de
    // este módulo (ver `providers`): cero imports nuevos.
    private readonly ordersBulkService: OrdersBulkService,
    private readonly adjustmentsService: InventoryAdjustmentsService,
    private readonly returnDecisionService: ReturnDecisionService,
    private readonly dispatchTickets: DispatchTicketQueueService,
  ) {}

  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createSalesTools({
        salesAnalyticsService: this.salesAnalyticsService,
        productsAnalyticsService: this.productsAnalyticsService,
      }),
    );

    this.toolRegistry.registerMany(
      createOrdersTools({
        ordersService: this.ordersService,
        dispatchNotesService: this.dispatchNotesService,
        sessionsService: this.sessionsService,
        orderFlowService: this.orderFlowService,
        dispatchTickets: this.dispatchTickets,
        refundFlowService: this.refundFlowService,
        stockValidatorService: this.stockValidatorService,
        ordersBulkService: this.ordersBulkService,
        adjustmentsService: this.adjustmentsService,
        returnDecisionService: this.returnDecisionService,
      }),
    );

    // `update_order_status` y `create_dispatch_note`. Se registran aquí porque
    // este módulo ya inyecta `OrderFlowService` y `DispatchNotesService`; que
    // Productos o Inventario las registraran obligaría a importar este dominio.
    this.toolRegistry.registerMany(
      createOrderWriteTools({
        orderFlowService: this.orderFlowService,
        dispatchNotesService: this.dispatchNotesService,
        dispatchTickets: this.dispatchTickets,
      }),
    );
  }
}
