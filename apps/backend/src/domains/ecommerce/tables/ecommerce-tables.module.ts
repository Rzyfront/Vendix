import { Module, OnModuleInit, forwardRef } from '@nestjs/common';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createComensalTools } from '../../../ai-engine/tools/domains/tables.tools';
import { PrismaModule } from '../../../prisma/prisma.module';
import { TablesModule } from '../../store/tables/tables.module';
import { SettingsModule } from '../../store/settings/settings.module';
import { CustomersModule } from '../../store/customers/customers.module';
import { MenusModule } from '../../store/menus/menus.module';
import { KitchenFireModule } from '../../store/kitchen-fire/kitchen-fire.module';
import { NotificationsModule } from '../../store/notifications/notifications.module';
import { WompiModule } from '../../store/payments/processors/wompi/wompi.module';
import { PaymentValidationModule } from '../../store/payment-validation/payment-validation.module';
import { ReportedPaymentsModule } from '../../store/reported-payments/reported-payments.module';
import { PaymentsModule } from '../../store/payments/payments.module';
import { EcommerceTablesController } from './ecommerce-tables.controller';
import { EcommerceTablesService } from './ecommerce-tables.service';

/**
 * EcommerceTablesModule — QR-por-mesa (Pasos 6 + 8)
 *
 * Public-facing table QR resolution + auto-pedido a la cuenta.
 *
 * Depends on:
 *   - TablesModule:           TablesService (getActiveSession, update),
 *                             TableSessionsService (openTableSessionPublic, addItems)
 *   - SettingsModule:         SettingsService (store currency fallback)
 *   - CustomersModule:        CustomersService (resolveTableGuestCustomer —
 *                             welcome-wizard "cliente presentado")
 *   - MenusModule:            MenuAvailabilityCheckerService (carta window gating)
 *   - KitchenFireModule:      KitchenFireService (prepareFireContext, fireOrderItemsInTx,
 *                             emitKitchenFiredAfterCommit — auto-fire path)
 *   - NotificationsModule:    NotificationsSseService (staff SSE for require_staff)
 *   - PaymentValidationModule: PaymentReceiptUploadService (comprobante del comensal)
 *   - ReportedPaymentsModule: ReportedPaymentsService (el comensal avisa su pago)
 *   - WompiModule:            WompiProcessor / WompiClientFactory (mesa checkout QR flow)
 *   - PaymentsModule:         PaymentGatewayService / StorePaymentMethodsService /
 *                             WebhookHandlerService (mesa checkout orchestration)
 *
 * PaymentsModule is wrapped in forwardRef because it internally depends on
 * WompiModule via forwardRef; importing both into EcommerceTablesModule at the
 * same time re-introduces the cycle at this level, so we break it defensively
 * (same pattern as CheckoutModule).
 *
 * Tenant isolation: `StorePrismaService` auto-scope (via PrismaModule).
 * The store_id is resolved from the ecommerce domain by
 * `DomainResolverMiddleware` and stored in `RequestContextService`.
 */
@Module({
  imports: [
    PrismaModule,
    TablesModule,
    SettingsModule,
    CustomersModule,
    MenusModule,
    KitchenFireModule,
    NotificationsModule,
    WompiModule,
    PaymentValidationModule,
    ReportedPaymentsModule,
    forwardRef(() => PaymentsModule),
  ],
  controllers: [EcommerceTablesController],
  providers: [EcommerceTablesService],
  exports: [EcommerceTablesService],
})
export class EcommerceTablesModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly ecommerceTablesService: EcommerceTablesService,
  ) {}

  /**
   * K-10/K-11: registro descentralizado en el módulo dueño del servicio.
   * Vive aquí (y no en `TablesModule`) porque este módulo ya importa
   * `TablesModule`: registrar allí reintroduciría el ciclo DI.
   */
  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createComensalTools({
        ecommerceTablesService: this.ecommerceTablesService,
      }),
    );
  }
}