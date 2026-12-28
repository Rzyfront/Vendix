import { Module, forwardRef } from '@nestjs/common';
import { OrderFlowService } from './order-flow.service';
import { ScheduledOrderRetentionService } from './scheduled-order-retention/scheduled-order-retention.service'; // QUI-1015
import { FinishPendingSweepJob } from './jobs/finish-pending-sweep.job';
import {
  OrderFlowController,
  OrderRefundsController,
} from './order-flow.controller';
import { UndoAddedItemsController } from './undo-added-items.controller'; // QUI-1458
import { MoneyRefundsController } from './money-refunds.controller';
import { ReturnedMoneyService } from './services/returned-money.service';
import { ReturnDecisionsController } from './return-decisions.controller';
import { ReturnDecisionService } from './services/return-decision.service';
import { PrismaModule } from '../../../../prisma/prisma.module';
import { ResponseModule } from '@common/responses/response.module';
import { RefundCalculationService } from './services/refund-calculation.service';
import { RefundCoverageService } from './services/refund-coverage.service';
import { CreditNoteBalanceService } from '../../invoicing/credit-notes/credit-note-balance.service';
import { RefundFlowService } from './services/refund-flow.service';
import { RefundMethodsService } from './services/refund-methods.service';
import { RefundTicketService } from './services/refund-ticket.service';
import { CreditSaleReplacementService } from './services/credit-sale-replacement.service'; // QUI-1341
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import { StockValidatorService } from '../../inventory/shared/services/stock-validator.service';
import { InventoryTransactionsService } from '../../inventory/transactions/inventory-transactions.service';
import { CashRegistersModule } from '../../cash-registers/cash-registers.module';
import { SettingsModule } from '../../settings/settings.module';
import { OrderEtaService } from '../services/order-eta.service';
import { OrderAutoFulfillmentListener } from './listeners/order-auto-fulfillment.listener';
import { KitchenOrderDeliveredListener } from './listeners/kitchen-order-delivered.listener';
import { AutoDeliveryListener } from './listeners/auto-delivery.listener'; // QUI-1458
import { UndoAddedItemsService } from './services/undo-added-items.service'; // QUI-1458
import { KitchenOrderDeliveryRevertedListener } from './listeners/kitchen-order-delivery-reverted.listener';
import { ReturnCreditNoteAcceptedListener } from './listeners/return-credit-note-accepted.listener';
import { PaymentFromDispatchRouteListener } from './listeners/payment-from-dispatch-route.listener';
import { InventorySerialNumbersModule } from '../../inventory/serial-numbers/inventory-serial-numbers.module';
import { OrderStockCommitModule } from '../../inventory/shared/order-stock-commit.module';
import { WalletModule } from '../../wallet/wallet.module'; // QUI-457
import { PaymentsModule } from '../../payments/payments.module'; // refund-gateway-fix: W2-A needs PaymentGatewayService
import { OrdersModule } from '../orders.module'; // QUI-777: OrderSseService vive acá — el listener KDS lo usa para emitir `order.status_changed`
import { ShippingModule } from '../../shipping/shipping.module'; // ShippingTaxService en shipOrder (sin ciclo: ShippingModule solo importa Prisma/Response/Settings)
import { KitchenFireModule } from '../../kitchen-fire/kitchen-fire.module'; // Seam cancelOrderItem: cancel KDS pending in-tx + SSE post-commit (sin ciclo: KitchenFireModule no importa este módulo)
import { AccountingModule } from '../../accounting/accounting.module';
import { OrderHistoryModule } from '../order-history/order-history.module'; // Plan order-truth-and-invoice-tz — único escritor de order_events (sin ciclo: OrderHistoryModule solo importa PrismaModule)
import { WithholdingTaxModule } from '../../withholding-tax/withholding-tax.module'; // PLAN-pago-multimetodo-pendientes paso 2 — `payment.received` resuelve retención sufrida (sin ciclo: WithholdingTaxModule solo importa Prisma/Response)

import { ServiceAllocationModule } from '../../reservations/service-allocation.module';
@Module({
  imports: [
    PrismaModule,
    ResponseModule,
    CashRegistersModule,
    SettingsModule,
    InventorySerialNumbersModule,
    OrderStockCommitModule,
    KitchenFireModule,
    AccountingModule,
    ShippingModule,
    WalletModule,
    OrderHistoryModule,
    WithholdingTaxModule,
    // QUI-1089: OrderLineBookingsService (cancelar la orden cancela sus
    // reservas). Sin ciclo: ServiceAllocationModule solo depende de Prisma.
    ServiceAllocationModule,
    // QUI-777: OrderSseService vive en OrdersModule y OrdersModule ya importa
    // OrderFlowModule (línea 54) — ciclo. `forwardRef` rompe el ciclo en DI.
    forwardRef(() => OrdersModule),
    // refund-gateway-fix: PaymentGatewayService.reversePaymentWithProcessor()
    // is called from RefundFlowService.dispatchRefundProcessor. Reverse the
    // forwardRef that PaymentsModule already declares against us (line 69 of
    // payments.module.ts) so DI resolves on both sides of the cycle.
    forwardRef(() => PaymentsModule),
  ],
  controllers: [OrderFlowController, UndoAddedItemsController, OrderRefundsController, MoneyRefundsController, ReturnDecisionsController],
  providers: [
    OrderFlowService,
    // QUI-1015: retention of the advance when a scheduled order is cancelled. All
    // its collaborators come from modules already imported here (no cycle).
    ScheduledOrderRetentionService,
    RefundCalculationService,
    RefundCoverageService,
    // nc-reembolso: la cobertura refund↔NC lee el saldo acreditado con el
    // MISMO cálculo de la guarda anti-exceso. Re-declarado local (sólo
    // depende de StorePrismaService) para no importar InvoicingModule.
    CreditNoteBalanceService,
    RefundFlowService,
    RefundMethodsService,
    ReturnedMoneyService, // QUI-1397
    ReturnDecisionService, // QUI-1402
    RefundTicketService,
    CreditSaleReplacementService,
    StockLevelManager,
    // docs/plans/no-overselling-stock-guard-plan.md step 4 — re-declared
    // locally per the established pattern (see `OrderStockCommitModule`'s
    // own doc comment); `SellableStockAllocator` is already resolvable here
    // via the `OrderStockCommitModule` import above.
    StockValidatorService,
    InventoryTransactionsService,
    OrderEtaService,
    // P3.4: ORG-scope auto-fulfillment of ecommerce orders.
    OrderAutoFulfillmentListener,
    // Restaurant: KDS delivered -> order processing->delivered bridge.
    KitchenOrderDeliveredListener,
    // Restaurant: KDS reversa -> order delivered->processing bridge.
    KitchenOrderDeliveryRevertedListener,
    // QUI-1458: «Entregas automáticas» y el «Deshacer» al agregar.
    AutoDeliveryListener,
    UndoAddedItemsService,
    // COD: dispatch route settlement -> COD order balance bridge (paso 7).
    PaymentFromDispatchRouteListener,
    // QUI-1383: nota crédito de una entrega parcial aceptada -> baja la deuda.
    ReturnCreditNoteAcceptedListener,
    // B07/B11: retries the close of orders paid but left pending close.
    FinishPendingSweepJob,
  ],
  exports: [
    OrderFlowService,
    RefundFlowService,
    RefundTicketService,
    ReturnedMoneyService,
    ReturnDecisionService,
    OrderEtaService,
    CreditSaleReplacementService,
  ],
})
export class OrderFlowModule {}
