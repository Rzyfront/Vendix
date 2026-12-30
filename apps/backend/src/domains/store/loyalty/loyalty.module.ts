import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PlatformOrgService } from '@common/services/platform-org.service';
import { S3Module } from '@common/services/s3.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { CustomersModule } from '../customers/customers.module';
import { OrderHistoryModule } from '../orders/order-history/order-history.module';
import { LoyaltyCardsController } from './cards/loyalty-cards.controller';
import { LoyaltyCardsService } from './cards/loyalty-cards.service';
import { LoyaltyTurnService } from './cards/loyalty-turn.service';
import { LoyaltySecretsService } from './loyalty-secrets.service';
import { LoyaltyLedgerService } from './ledger/loyalty-ledger.service';
import { IssuerHealthService } from './passes/issuer-health.service';
import { IssuerResolver } from './passes/issuer-resolver.service';
import { IssuerWatchJob } from './passes/issuer-watch.job';
import { LoyaltyIssuersController } from './passes/issuers.controller';
import { IssuersService } from './passes/issuers.service';
import { PassImagesService } from './passes/pass-images.service';
import { PASS_PLATFORMS } from './passes/pass-platform';
import { PassSyncJob } from './passes/pass-sync.job';
import { LoyaltyAdminController } from './settings/loyalty-admin.controller';
import { LoyaltySettingsService } from './settings/loyalty-settings.service';

/** QUI-1492 — tarjeta de fidelidad (`odd/tasks/fidelidad.md`). */
@Module({
  imports: [PrismaModule, ResponseModule, S3Module, CustomersModule, OrderHistoryModule],
  controllers: [LoyaltyAdminController, LoyaltyCardsController, LoyaltyIssuersController],
  providers: [
    LoyaltySettingsService,
    LoyaltySecretsService,
    LoyaltyLedgerService,
    LoyaltyTurnService,
    LoyaltyCardsService,
    PlatformOrgService,
    IssuerHealthService,
    IssuerResolver,
    IssuersService,
    IssuerWatchJob,
    PassImagesService,
    PassSyncJob,
    // Sin billeteras conectadas la cola no toca la base; `fidelidad-google` agrega la suya.
    { provide: PASS_PLATFORMS, useValue: [] },
  ],
  exports: [
    LoyaltySettingsService,
    LoyaltySecretsService,
    LoyaltyLedgerService,
    LoyaltyCardsService,
    IssuerResolver,
    PassImagesService,
  ],
})
export class LoyaltyModule {}
