import { SubscriptionFreshPurchaseService } from './services/subscription-fresh-purchase.service';
import { Global, Module, OnModuleInit, forwardRef } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createSubscriptionTools } from '../../../ai-engine/tools/domains/subscriptions.tools';
import { PrismaModule } from '../../../prisma/prisma.module';
import { ResponseModule } from '../../../common/responses/response.module';
import { SubscriptionResolverService } from './services/subscription-resolver.service';
import { SubscriptionAccessService } from './services/subscription-access.service';
import { AIEntitlementsResolverService } from './services/ai-entitlements-resolver.service';
import { AIEntitlementsShadowService } from './services/ai-entitlements-shadow.service';
import { AgentQuotaService } from './services/agent-quota.service';
import { AiPoolService } from './services/ai-pool.service';
import { AiPoolRatesService } from './services/ai-pool-rates.service';
import { AiPoolDetailService } from './services/ai-pool-detail.service';
import { SubscriptionStateService } from './services/subscription-state.service';
import { SubscriptionAccessController } from './controllers/subscription-access.controller';
import { StoreSubscriptionsController } from './controllers/store-subscriptions.controller';
import { SubscriptionCheckoutController } from './controllers/subscription-checkout.controller';
import { AiTopupController } from './controllers/ai-topup.controller';
import { StoreRewardsController } from './controllers/store-rewards.controller';
import { StoreRewardsService } from './services/store-rewards.service';
import { AiTopupService } from './services/ai-topup.service';
import { AiTopupInvoiceQueueService } from './services/ai-topup-invoice-queue.service';
import { AiTopupOffersService } from './services/ai-topup-offers.service';
import { AiTopupPlanAdviceService } from './services/ai-topup-plan-advice.service';
import { AiAccessGuard } from './guards/ai-access.guard';
import { StoreOperationsGuard } from './guards/store-operations.guard';
import { PlanAccessService } from './services/plan-access.service';
import { PlanEmissionGateService } from './services/plan-emission-gate.service';
import { PlanFeatureGateService } from './services/plan-feature-gate.service';
import { SubscriptionBillingService } from './services/subscription-billing.service';
import { SubscriptionPaymentService } from './services/subscription-payment.service';
import { SubscriptionWebhookService } from './services/subscription-webhook.service';
import { SubscriptionProrationService } from './services/subscription-proration.service';
import { PromotionalApplyService } from './services/promotional-apply.service';
import { SubscriptionBillingProfileService } from './services/subscription-billing-profile.service';
import { SubscriptionTermsService } from './services/subscription-terms.service';
// Prevalidador de identidad del adquiriente, reutilizado TAL CUAL desde el
// carril de tiendas. Es `@Injectable()` puro —sin Prisma, sin contexto de
// tienda— así que se declara como provider local en vez de importar
// `InvoicingModule`, que cerraría un ciclo de módulos.
import { CustomerFiscalIdentityValidator } from '../invoicing/validators/customer-fiscal-identity.validator';
import { PromotionalRulesEvaluator } from './evaluators/promotional-rules.evaluator';
import { PartnerCommissionsService } from './services/partner-commissions.service';
import { SubscriptionTrialService } from './services/subscription-trial.service';
import { SubscriptionPaymentMethodsService } from './services/subscription-payment-methods.service';
import { SubscriptionInvoicePdfService } from './services/subscription-invoice-pdf.service';
import { SubscriptionSupportRequestService } from './services/subscription-support-request.service';
import { SubscriptionFraudService } from './services/subscription-fraud.service';
import { SubscriptionManualPaymentService } from './services/subscription-manual-payment.service';
import { SubscriptionRedemptionService } from './services/subscription-redemption.service';
import { SubscriptionStateListener } from './listeners/subscription-state.listener';
import { SubscriptionAccountingListener } from './listeners/subscription-accounting.listener';
import { SubscriptionPaymentBillingWarningListener } from './listeners/subscription-payment-billing-warning.listener';
import { ReconcileStuckPendingJob } from './jobs/reconcile-stuck-pending.job';
import { AiTopupReconcileJob } from './jobs/ai-topup-reconcile.job';
import { SubscriptionGateConfig } from './config/subscription-gate.config';
import { PaymentsModule } from '../payments/payments.module';
import { WompiModule } from '../payments/processors/wompi/wompi.module';
import { PlatformGatewayModule } from '../../superadmin/subscriptions/gateway/gateway.module';
import { NotificationsModule } from '../notifications/notifications.module';

@Global()
@Module({
  imports: [
    PrismaModule,
    ResponseModule,
    forwardRef(() => PaymentsModule),
    // SaaS billing path: WompiProcessor (called directly, bypassing
    // per-store PaymentGatewayService) + PlatformGatewayService for
    // platform-level credentials.
    WompiModule,
    PlatformGatewayModule,
    // SubscriptionPaymentBillingWarningListener inyecta NotificationsService
    // para emitir la campana del comerciante. Sin este import el grafo de Nest
    // no resuelve y la app no arranca en NINGUN rol (tumbó prod el 2026-08-14).
    NotificationsModule,
    BullModule.registerQueue(
      { name: 'commission-accrual' },
      { name: 'email-notifications' },
    ),
  ],
  controllers: [
    SubscriptionAccessController,
    StoreSubscriptionsController,
    SubscriptionCheckoutController,
    // Cuotas de IA T7 — recarga paga de tokens.
    AiTopupController,
    StoreRewardsController,
  ],
  providers: [
    SubscriptionResolverService,
    SubscriptionAccessService,
    AIEntitlementsResolverService,
    AIEntitlementsShadowService,
    AgentQuotaService,
    AiPoolService,
    // QUI-1477 — equivalencias del saldo único y su detalle.
    AiPoolRatesService,
    AiPoolDetailService,
    SubscriptionStateService,
    AiAccessGuard,
    StoreOperationsGuard,
    PlanAccessService,
    // QUI-680: plan check of the EMISSION (invoicing/payroll), consumed by the
    // invoicing and payroll gates through this @Global module.
    PlanEmissionGateService,
    PlanFeatureGateService,
    SubscriptionGateConfig,
    SubscriptionBillingService,
    SubscriptionPaymentService,
    SubscriptionWebhookService,
    SubscriptionProrationService,
    PromotionalApplyService,
    CustomerFiscalIdentityValidator,
    SubscriptionBillingProfileService,
    SubscriptionTermsService,
    PromotionalRulesEvaluator,
    PartnerCommissionsService,
    SubscriptionTrialService,
    SubscriptionPaymentMethodsService,
    SubscriptionInvoicePdfService,
    SubscriptionSupportRequestService,
    SubscriptionFraudService,
    SubscriptionManualPaymentService,
    SubscriptionRedemptionService,
    SubscriptionFreshPurchaseService,
    // Listener: auto-promotes pending_payment / grace_* / blocked subs to
    // `active` on `subscription.payment.succeeded`. Registered as a provider
    // so NestJS instantiates it; the @OnEvent decorator wires the
    // EventEmitterModule subscription.
    SubscriptionStateListener,
    // Listener: writes platform-side accounting entries (asientos automaticos
    // SaaS) on subscription invoice/payment/refund events. NestJS needs it as
    // a provider so the @OnEvent wiring is active.
    SubscriptionAccountingListener,
    // Listener: stamps `billing_warning_logs` and broadcasts the bell +
    // enqueues the transactional email on
    // `subscription.payment.no_credential`. Wired as a provider so the
    // @OnEvent decorator activates.
    SubscriptionPaymentBillingWarningListener,
    // Cron safety-net: catches subscriptions stuck in pending_payment whose
    // last payment is already succeeded (synchronous webhook promotion +
    // listener both missed). Runs every 5 minutes, idempotent.
    // ScheduleModule.forRoot() is loaded once from JobsModule; the cron
    // registry is global so registering this provider here is enough.
    ReconcileStuckPendingJob,
    AiTopupReconcileJob,
    // Cuotas de IA T7 — recarga paga de tokens (consumida por la bolsa de IA).
    AiTopupService,
    AiTopupInvoiceQueueService,
    AiTopupOffersService,
    AiTopupPlanAdviceService,
    StoreRewardsService,
  ],
  exports: [
    AiPoolRatesService,
    AiTopupService,
    AiTopupInvoiceQueueService,
    AiTopupOffersService,
    SubscriptionResolverService,
    SubscriptionAccessService,
    AIEntitlementsResolverService,
    AIEntitlementsShadowService,
    AgentQuotaService,
    AiPoolService,
    SubscriptionStateService,
    AiAccessGuard,
    StoreOperationsGuard,
    PlanAccessService,
    PlanEmissionGateService,
    PlanFeatureGateService,
    SubscriptionGateConfig,
    SubscriptionBillingService,
    SubscriptionPaymentService,
    SubscriptionWebhookService,
    SubscriptionProrationService,
    PromotionalApplyService,
    SubscriptionBillingProfileService,
    SubscriptionTermsService,
    PartnerCommissionsService,
    SubscriptionTrialService,
    SubscriptionPaymentMethodsService,
    SubscriptionInvoicePdfService,
    SubscriptionSupportRequestService,
    SubscriptionFraudService,
    SubscriptionManualPaymentService,
    SubscriptionRedemptionService,
    SubscriptionFreshPurchaseService,
  ],
})
export class SubscriptionsModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly subscriptionAccessService: SubscriptionAccessService,
    private readonly subscriptionBillingService: SubscriptionBillingService,
    private readonly subscriptionPaymentService: SubscriptionPaymentService,
    private readonly subscriptionStateService: SubscriptionStateService,
    private readonly subscriptionProrationService: SubscriptionProrationService,
    private readonly subscriptionResolverService: SubscriptionResolverService,
  ) {}

  /**
   * Registra la familia subscriptions (F-71..F-81) para el agente. Vive aquí
   * y no en `AIEngineModule` porque ese módulo es `@Global()`: importar un
   * dominio por familia genera ciclos de dependencia. `AIToolRegistry` se
   * exporta global, así que la dependencia apunta del dominio al motor y este
   * módulo no importa nada extra.
   */
  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createSubscriptionTools({
        subscriptionAccessService: this.subscriptionAccessService,
        subscriptionBillingService: this.subscriptionBillingService,
        subscriptionPaymentService: this.subscriptionPaymentService,
        subscriptionStateService: this.subscriptionStateService,
        subscriptionProrationService: this.subscriptionProrationService,
        subscriptionResolverService: this.subscriptionResolverService,
      }),
    );
  }
}
