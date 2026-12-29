import { Module, OnModuleInit, forwardRef } from '@nestjs/common';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createPaymentTools } from '../../../ai-engine/tools/domains/payments.tools';
import { KitchenFireModule } from '../kitchen-fire/kitchen-fire.module';
import { PaymentsController } from './payments.controller';
import { WebhookController } from './webhook.controller';
import { SystemPaymentMethodsController } from './controllers/system-payment-methods.controller';
import { StorePaymentMethodsController } from './controllers/store-payment-methods.controller';
import { OrganizationPaymentPoliciesController } from './controllers/organization-payment-policies.controller';
import { WompiController } from './controllers/wompi.controller';
import { BankAccountsController } from './controllers/bank-accounts.controller';
import { AddiLateController } from './controllers/addi-late.controller';
import { PaymentConnectorsController } from './connectors/payment-connectors.controller';
import { PaymentConnectorsService } from './connectors/payment-connectors.service';
import { PaymentsService } from './payments.service';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { OrdersModule } from '../orders/orders.module';
import { OrderFlowModule } from '../orders/order-flow/order-flow.module';
import { StockLevelManager } from '../inventory/shared/services/stock-level-manager.service';
import { StockValidatorService } from '../inventory/shared/services/stock-validator.service';
import { InventoryTransactionsService } from '../inventory/transactions/inventory-transactions.service';
import { TaxesModule } from '../taxes/taxes.module';
import { SettingsModule } from '../settings/settings.module';
import {
  PaymentGatewayService,
  PaymentValidatorService,
  WebhookHandlerService,
  WompiWebhookValidatorService,
} from './services';
import { WompiReconciliationService } from './services/wompi-reconciliation.service';
import { SystemPaymentMethodsService } from './services/system-payment-methods.service';
import { StorePaymentMethodsService } from './services/store-payment-methods.service';
import { OrganizationPaymentPoliciesService } from './services/organization-payment-policies.service';
import { BankAccountsService } from './services/bank-accounts.service';
import { PaymentEncryptionService } from './services/payment-encryption.service';
import { PriceResolverService } from '../products/services/price-resolver.service';
import { PromotionsModule } from '../promotions/promotions.module';
import { CouponsModule } from '../coupons/coupons.module';
import { CashRegistersModule } from '../cash-registers/cash-registers.module';
import { SessionsService } from '../cash-registers/sessions/sessions.service';
import {
  CashPaymentModule,
  CashOnDeliveryPaymentModule,
  StripeModule,
  PaypalModule,
  BankTransferModule,
  WompiModule,
  VoucherPaymentModule,
} from './processors';
import { CashPaymentProcessor } from './processors/cash/cash.processor';
import { CashOnDeliveryPaymentProcessor } from './processors/cash-on-delivery/cash-on-delivery.processor';
import { StripeProcessor } from './processors/stripe/stripe.processor';
import { PaypalProcessor } from './processors/paypal/paypal.processor';
import { BankTransferProcessor } from './processors/bank-transfer/bank-transfer.processor';
import { WompiProcessor } from './processors/wompi/wompi.processor';
import { VoucherPaymentProcessor } from './processors/voucher/voucher.processor';
import { AddiProcessor } from './processors/addi/addi.processor';
import { AddiPaymentsService } from './services/addi-payments.service';
import { WalletModule } from '../wallet/wallet.module';
import { WalletPaymentProcessor } from '../wallet/services/wallet-payment.processor';
import { PaymentLinksModule } from '../payment-links/payment-links.module';
import { InvoiceDataRequestsModule } from '../invoicing/invoice-data-requests/invoice-data-requests.module';
import { WithholdingTaxModule } from '../withholding-tax/withholding-tax.module';
import { InventorySerialNumbersModule } from '../inventory/serial-numbers/inventory-serial-numbers.module';
import { OrderStockCommitModule } from '../inventory/shared/order-stock-commit.module';
import { TablesModule } from '../tables/tables.module';
import { InvoicingModule } from '../invoicing/invoicing.module';
import { ShippingModule } from '../shipping/shipping.module';
import { OrderHistoryModule } from '../orders/order-history/order-history.module';

import { ScheduledOrdersModule } from '../scheduled-orders/scheduled-orders.module';
import { ProductOptionsModule } from '../product-options/product-options.module';
import { ServiceAllocationModule } from '../reservations/service-allocation.module';
import { createPaymentMethodListTools } from '../../../ai-engine/tools/domains/store-lists-read.tools';
@Module({
  imports: [
    ResponseModule,
    PrismaModule,
    OrderStockCommitModule,
    // Pedidos programados: agendamiento dentro de la venta POS. Sin ciclo:
    // ScheduledOrdersModule no importa payments.
    ScheduledOrdersModule,
    // Adiciones: precio y snapshot por línea. Sin ciclo.
    ProductOptionsModule,
    // QUI-1089: reservas por línea creadas dentro de la venta POS. Sin ciclo:
    // ServiceAllocationModule solo depende de Prisma.
    ServiceAllocationModule,
    CashPaymentModule,
    CashOnDeliveryPaymentModule,
    StripeModule,
    PaypalModule,
    BankTransferModule,
    VoucherPaymentModule,
    forwardRef(() => WompiModule),
    WalletModule,
    forwardRef(() => OrdersModule),
    forwardRef(() => OrderFlowModule),
    forwardRef(() => PaymentLinksModule),
    KitchenFireModule,
    TaxesModule,
    SettingsModule,
    PromotionsModule,
    CouponsModule,
    CashRegistersModule,
    InvoiceDataRequestsModule,
    WithholdingTaxModule,
    InventorySerialNumbersModule,
    // Restaurant Suite — table close-out / Wompi reconciliation needs
    // TableSessionsService (session_closed emit + deferred-close reconcile).
    forwardRef(() => TablesModule),
    // A.3 CP-facturacion-fixes: InvoicingService + InvoiceFlowService for the
    // webhook auto-send. No cycle: the invoicing graph never imports payments.
    InvoicingModule,
    // Copia del impuesto del envío (ShippingTaxService) en la venta POS a
    // domicilio. Sin ciclo: ShippingModule solo importa Prisma/Response/Settings.
    ShippingModule,
    // Plan order-truth-and-invoice-tz — writer único de `order_events`.
    // Sin ciclo: OrderHistoryModule solo importa PrismaModule.
    OrderHistoryModule,
  ],
  controllers: [
    // CP-POLLO-ARABE-727 (verificación E2E) — `BankAccountsController` va ANTES
    // que `PaymentsController`. Nest resuelve las rutas en el orden de este
    // arreglo, y `PaymentsController` declara `@Get(':paymentId')` bajo el mismo
    // prefijo `store/payments`: registrado primero, se tragaba
    // `GET /store/payments/bank-accounts` como si `bank-accounts` fuera un id y
    // respondía 404 `PAY_FIND_001` ("Payment not found") al dueño de la tienda.
    // El POST sí funcionaba, así que el defecto solo mataba la lista que el
    // selector de cuentas del cajero necesita (E.1). No mover de lugar.
    BankAccountsController,
    AddiLateController,
    PaymentsController,
    WebhookController,
    SystemPaymentMethodsController,
    StorePaymentMethodsController,
    OrganizationPaymentPoliciesController,
    WompiController,
    PaymentConnectorsController,
  ],
  providers: [
    PaymentsService,
    PaymentGatewayService,
    PaymentValidatorService,
    WebhookHandlerService,
    WebhookController,
    StockLevelManager,
    // No-overselling guard (docs/plans/no-overselling-stock-guard-plan.md,
    // step 4) — re-declared locally, same established pattern as
    // `StockLevelManager` above (see `order-stock-commit.module.ts` docstring).
    // `OrderStockCommitModule` (imported below) provides its own instance but
    // only exports `OrderStockCommitService` + `SellableStockAllocator`, not
    // this one.
    StockValidatorService,
    InventoryTransactionsService,
    SystemPaymentMethodsService,
    StorePaymentMethodsService,
    PaymentConnectorsService,
    OrganizationPaymentPoliciesService,
    BankAccountsService,
    PaymentEncryptionService,
    WompiWebhookValidatorService,
    WompiReconciliationService,
    AddiProcessor,
    AddiPaymentsService,
    PriceResolverService,
  ],
  exports: [
    PaymentsService,
    PaymentGatewayService,
    PaymentValidatorService,
    WebhookHandlerService,
    WebhookController,
    SystemPaymentMethodsService,
    StorePaymentMethodsService,
    OrganizationPaymentPoliciesService,
    BankAccountsService,
    PaymentEncryptionService,
    WompiReconciliationService,
    AddiPaymentsService,
  ],
})
export class PaymentsModule implements OnModuleInit {
  constructor(
    private toolRegistry: AIToolRegistry,
    private paymentsService: PaymentsService,
    private storePaymentMethodsService: StorePaymentMethodsService,
    private paymentGateway: PaymentGatewayService,
    private cashProcessor: CashPaymentProcessor,
    private cashOnDeliveryProcessor: CashOnDeliveryPaymentProcessor,
    private stripeProcessor: StripeProcessor,
    private paypalProcessor: PaypalProcessor,
    private bankTransferProcessor: BankTransferProcessor,
    private wompiProcessor: WompiProcessor,
    private walletProcessor: WalletPaymentProcessor,
    private voucherProcessor: VoucherPaymentProcessor,
    private sessionsService: SessionsService,
    private addiProcessor: AddiProcessor,
  ) {}

  onModuleInit() {
    this.paymentGateway.registerProcessor('cash', this.cashProcessor);
    this.paymentGateway.registerProcessor(
      'cash_on_delivery',
      this.cashOnDeliveryProcessor,
    );
    this.paymentGateway.registerProcessor('card', this.stripeProcessor);
    this.paymentGateway.registerProcessor('paypal', this.paypalProcessor);
    this.paymentGateway.registerProcessor(
      'bank_transfer',
      this.bankTransferProcessor,
    );
    this.paymentGateway.registerProcessor('wompi', this.wompiProcessor);
    this.paymentGateway.registerProcessor('wallet', this.walletProcessor);
    this.paymentGateway.registerProcessor('voucher', this.voucherProcessor);
    this.paymentGateway.registerProcessor('addi', this.addiProcessor);

    // O-30..O-32: cobro POS y reembolsos vía `PaymentsService`. Registro
    // descentralizado: vive aquí (módulo dueño) y no en `AIEngineModule`
    // para no reintroducir el ciclo DI. `AIToolRegistry` viene del módulo
    // global, así que no cuesta ningún import.
    this.toolRegistry.registerMany(
      createPaymentTools({
        paymentsService: this.paymentsService,
        storePaymentMethodsService: this.storePaymentMethodsService,
        sessionsService: this.sessionsService,
      }),
    );
    this.toolRegistry.registerMany(
      createPaymentMethodListTools({
        storePaymentMethodsService: this.storePaymentMethodsService,
      }),
    );
  }
}
