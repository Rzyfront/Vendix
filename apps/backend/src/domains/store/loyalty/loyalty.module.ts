import { BullModule } from '@nestjs/bullmq';
import { Module, type OnModuleInit } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PlatformOrgService } from '@common/services/platform-org.service';
import { QrService } from '@common/services/qr.service';
import { S3Module } from '@common/services/s3.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createLoyaltyTools } from '../../../ai-engine/tools/domains/loyalty.tools';
import { LOYALTY_TOOL_DOMAIN } from '../../../ai-engine/tools/domains/loyalty-tools.shared';
import { CrmUnsubscribeService } from '../customers/crm/campaigns/crm-unsubscribe.service';
import { CustomersModule } from '../customers/customers.module';
import { OrderHistoryModule } from '../orders/order-history/order-history.module';
import { WalletModule } from '../wallet/wallet.module';
import { LoyaltyCampaignChannel } from './campaigns/loyalty-campaign-channel.service';
import { LoyaltyCardsController } from './cards/loyalty-cards.controller';
import { LoyaltyCardsService } from './cards/loyalty-cards.service';
import { LoyaltyCustomersService } from './cards/loyalty-customers.service';
import { LoyaltyTurnService } from './cards/loyalty-turn.service';
import { LoyaltyController } from './loyalty.controller';
import { GooglePassPlatform } from './passes/google/google-pass.platform';
import { GooglePassService } from './passes/google/google-pass.service';
import { GOOGLE_WALLET, GOOGLE_WALLET_URLS, GoogleWalletClient } from './passes/google/google-wallet.client';
import { GoogleWalletLimiter } from './passes/google/google-wallet.limiter';
import { LoyaltyCounterController } from './counter/loyalty-counter.controller';
import { LoyaltyCounterService } from './counter/loyalty-counter.service';
import { LoyaltyEvaluateListener } from './evaluator/loyalty-evaluate.listener';
import { LoyaltyEvaluateProcessor } from './evaluator/loyalty-evaluate.processor';
import { LOYALTY_EVALUATE_QUEUE, LoyaltyEvaluateQueue } from './evaluator/loyalty-evaluate.queue';
import { LoyaltyEvaluatorJob } from './evaluator/loyalty-evaluator.job';
import { LoyaltyEvaluatorService } from './evaluator/loyalty-evaluator.service';
import { LoyaltyBalanceAlert } from './ledger/loyalty-balance.alert';
import { LoyaltyLedgerService } from './ledger/loyalty-ledger.service';
import { LoyaltySecretsService } from './loyalty-secrets.service';
import { LoyaltySalesController } from './sales/loyalty-sales.controller';
import { LoyaltySalesService } from './sales/loyalty-sales.service';
import { IssuerHealthService } from './passes/issuer-health.service';
import { IssuerResolver } from './passes/issuer-resolver.service';
import { IssuerWatchJob } from './passes/issuer-watch.job';
import { LoyaltyIssuersController } from './passes/issuers.controller';
import { IssuersService } from './passes/issuers.service';
import { PassImagesService } from './passes/pass-images.service';
import { PassLogoController } from './passes/pass-logo.controller';
import { PASS_PLATFORMS } from './passes/pass-platform';
import { PassSyncJob } from './passes/pass-sync.job';
import { LoyaltyNoticeMessages } from './notices/loyalty-notice-messages.service';
import { LoyaltyNoticePlanner } from './notices/loyalty-notice-planner.service';
import { LoyaltyNoticeSettingsController } from './notices/loyalty-notice-settings.controller';
import { LoyaltyNoticeSettingsService } from './notices/loyalty-notice-settings.service';
import { LoyaltyNoticesJob } from './notices/loyalty-notices.job';
import { LoyaltyCatalogService } from './programs/loyalty-catalog.service';
import { LoyaltyProgramsService } from './programs/loyalty-programs.service';
import { LoyaltyResultsController } from './results/loyalty-results.controller';
import { LoyaltyResultsService } from './results/loyalty-results.service';
import { LoyaltyCreditService } from './rewards/loyalty-credit.service';
import { LoyaltyRewardSweepJob } from './rewards/loyalty-reward-sweep.job';
import { LoyaltyRewardsController } from './rewards/loyalty-rewards.controller';
import { LoyaltyRewardsService } from './rewards/loyalty-rewards.service';
import { LoyaltyAdminController } from './settings/loyalty-admin.controller';
import { LoyaltyHealthService } from './settings/loyalty-health.service';
import { isLoyaltyAvailable, LoyaltySettingsService } from './settings/loyalty-settings.service';
import { LoyaltyStoreSettingsService } from './settings/loyalty-store-settings.service';

/** QUI-1492 — tarjeta de fidelidad (`odd/tasks/fidelidad.md`). */
@Module({
  imports: [
    PrismaModule,
    ResponseModule,
    S3Module,
    CustomersModule,
    OrderHistoryModule,
    WalletModule,
    BullModule.registerQueue({ name: LOYALTY_EVALUATE_QUEUE }),
  ],
  controllers: [
    LoyaltyAdminController,
    LoyaltyController,
    LoyaltyCardsController,
    LoyaltyCounterController,
    LoyaltySalesController,
    LoyaltyIssuersController,
    LoyaltyRewardsController,
    PassLogoController,
    LoyaltyNoticeSettingsController,
    LoyaltyResultsController,
  ],
  providers: [
    LoyaltySettingsService,
    LoyaltySecretsService,
    LoyaltyLedgerService,
    LoyaltyTurnService,
    LoyaltyCardsService,
    LoyaltyCounterService,
    QrService,
    LoyaltyBalanceAlert,
    LoyaltyRewardsService,
    LoyaltyCreditService,
    LoyaltyRewardSweepJob,
    PlatformOrgService,
    LoyaltyEvaluateQueue,
    LoyaltyEvaluateProcessor,
    LoyaltyEvaluateListener,
    LoyaltyEvaluatorService,
    LoyaltyEvaluatorJob,
    LoyaltyHealthService,
    LoyaltySalesService,
    IssuerHealthService,
    IssuerResolver,
    IssuersService,
    IssuerWatchJob,
    PassImagesService,
    PassSyncJob,
    { provide: GOOGLE_WALLET_URLS, useValue: GOOGLE_WALLET },
    GoogleWalletLimiter,
    GoogleWalletClient,
    GooglePassPlatform,
    GooglePassService,
    // Para agregar otra billetera: implementar `PassPlatform` y sumarla aquí.
    {
      provide: PASS_PLATFORMS,
      useFactory: (google: GooglePassPlatform) => [google],
      inject: [GooglePassPlatform],
    },
    LoyaltyNoticePlanner,
    LoyaltyNoticeMessages,
    LoyaltyNoticesJob,
    LoyaltyNoticeSettingsService,
    CrmUnsubscribeService,
    LoyaltyStoreSettingsService,
    LoyaltyCatalogService,
    LoyaltyProgramsService,
    LoyaltyCustomersService,
    LoyaltyCampaignChannel,
    LoyaltyResultsService,
  ],
  exports: [
    LoyaltySettingsService,
    LoyaltySecretsService,
    LoyaltyLedgerService,
    LoyaltyCreditService,
    LoyaltyCardsService,
    LoyaltyRewardsService,
    IssuerResolver,
    PassImagesService,
    GooglePassService,
    LoyaltyNoticePlanner,
  ],
})
export class LoyaltyModule implements OnModuleInit {
  constructor(
    private readonly tools: AIToolRegistry,
    private readonly settings: LoyaltySettingsService,
    private readonly programs: LoyaltyProgramsService,
    private readonly catalog: LoyaltyCatalogService,
    private readonly storeSettings: LoyaltyStoreSettingsService,
    private readonly customers: LoyaltyCustomersService,
    private readonly sales: LoyaltySalesService,
    private readonly results: LoyaltyResultsService,
  ) {}

  /** Vex solo nombra la fidelidad en las tiendas donde Vendix la ofrece. */
  onModuleInit(): void {
    const { programs, catalog, storeSettings, customers, sales, results } = this;
    this.tools.registerAvailability(LOYALTY_TOOL_DOMAIN, async (store_id) =>
      isLoyaltyAvailable(await this.settings.switches(store_id)),
    );
    this.tools.registerMany(createLoyaltyTools({ programs, catalog, storeSettings, customers, sales, results }));
  }
}
