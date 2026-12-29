import { Module, OnModuleInit, forwardRef } from '@nestjs/common';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { requestKitchenAutoFire } from '../kitchen-fire/kitchen-auto-fire.util';
import { createTablesTools } from '../../../ai-engine/tools/domains/tables.tools';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { SettingsModule } from '../settings/settings.module';
import { KitchenFireModule } from '../kitchen-fire/kitchen-fire.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { CashRegistersModule } from '../cash-registers/cash-registers.module';
import { InventoryModule } from '../inventory/inventory.module';
import { OrderFlowModule } from '../orders/order-flow/order-flow.module';
import { QrService } from '@common/services/qr.service';
import { S3Module } from '@common/services/s3.module';
import { TablesController } from './tables.controller';
import { TablesService } from './tables.service';
import { TableSessionsController } from './table-sessions.controller';
import { TableSessionsService } from './table-sessions.service';
import { SplitOrderController } from './split-order.controller';
import { SplitOrderService } from './split-order.service';
import { SplitAccountPaymentService } from './split-account-payment.service';
import { SplitEffectsSweepJob } from './jobs/split-effects-sweep.job';
import { PaymentsModule } from '../payments/payments.module';
import { OrderHistoryModule } from '../orders/order-history/order-history.module';
import { PromotionsModule } from '../promotions/promotions.module';
import { ProductOptionsModule } from '../product-options/product-options.module';

/**
 * TablesModule — Restaurant Suite Fase E
 *
 * Owns the "open check" lifecycle for the table-based service flow:
 *
 *   tables (CRUD + floor map)
 *   ├── table_sessions (open / add-items / close)
 *   └── split-order (split-by-items / split-by-amount on a draft order)
 *
 * Cross-module wiring:
 *   - The split service is exposed here because it acts on the draft
 *     order that backs a table session, but it is exported so the
 *     upcoming POS module (Fase H) can re-use the split endpoint for
 *     non-table orders (e.g. take-away split with friends).
 *
 * Does NOT import OrdersModule: the session flow creates a draft order
 * directly via the scoped `prisma.orders.create` (no need for the full
 * retail `OrdersService.create` machinery — the kitchen-fire / payments
 * flows that depend on it run later, after the session is open).
 */
@Module({
  imports: [
    forwardRef(() => PaymentsModule),
    ResponseModule,
    PrismaModule,
    SettingsModule,
    KitchenFireModule,
    NotificationsModule,
    CashRegistersModule,
    InventoryModule,
    OrderFlowModule,
    S3Module,
    OrderHistoryModule,
    // Cuenta abierta con promo: sin ciclo (PromotionsModule sólo importa
    // Prisma/Response/Coupons).
    PromotionsModule,
    // QUI-1277: adiciones en la cuenta de mesa.
    ProductOptionsModule,
  ],
  controllers: [
    TablesController,
    TableSessionsController,
    SplitOrderController,
  ],
  providers: [
    TablesService,
    TableSessionsService,
    SplitOrderService,
    SplitAccountPaymentService,
    SplitEffectsSweepJob,
    QrService,
  ],
  exports: [
    TablesService,
    TableSessionsService,
    SplitOrderService,
    SplitAccountPaymentService,
  ],
})
export class TablesModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly tablesService: TablesService,
    private readonly tableSessionsService: TableSessionsService,
    private readonly splitOrderService: SplitOrderService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /**
   * K-6/K-7/K-8/K-9 — tables tools. Registro descentralizado en el módulo dueño
   * (no en `AIEngineModule`, para no reintroducir el ciclo DI).
   */
  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createTablesTools({
        tablesService: this.tablesService,
        tableSessionsService: this.tableSessionsService,
        splitOrderService: this.splitOrderService,
        sendToKitchen: (order_id) => {
          const store_id = RequestContextService.getStoreId();
          if (store_id) requestKitchenAutoFire(this.eventEmitter, { store_id, order_id, source: 'vex' });
        },
      }),
    );
  }
}
