import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PlatformOrgService } from '@common/services/platform-org.service';
import { QrService } from '@common/services/qr.service';
import { S3Module } from '@common/services/s3.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { LoyaltyCustomersService } from './cards/loyalty-customers.service';
import { LoyaltySecretsService } from './loyalty-secrets.service';
import { LoyaltyController } from './loyalty.controller';
import { LoyaltyLedgerService } from './ledger/loyalty-ledger.service';
import { IssuerHealthService } from './passes/issuer-health.service';
import { IssuerResolver } from './passes/issuer-resolver.service';
import { IssuerWatchJob } from './passes/issuer-watch.job';
import { LoyaltyIssuersController } from './passes/issuers.controller';
import { IssuersService } from './passes/issuers.service';
import { PassImagesService } from './passes/pass-images.service';
import { PASS_PLATFORMS } from './passes/pass-platform';
import { PassSyncJob } from './passes/pass-sync.job';
import { LoyaltyCatalogService } from './programs/loyalty-catalog.service';
import { LoyaltyProgramsService } from './programs/loyalty-programs.service';
import { LoyaltyAdminController } from './settings/loyalty-admin.controller';
import { LoyaltySettingsService } from './settings/loyalty-settings.service';
import { LoyaltyStoreSettingsService } from './settings/loyalty-store-settings.service';

/** QUI-1492 — tarjeta de fidelidad (`odd/tasks/fidelidad.md`). */
@Module({
  imports: [PrismaModule, ResponseModule, S3Module],
  controllers: [LoyaltyAdminController, LoyaltyController, LoyaltyIssuersController],
  providers: [
    LoyaltySettingsService,
    LoyaltySecretsService,
    LoyaltyLedgerService,
    PlatformOrgService,
    IssuerHealthService,
    IssuerResolver,
    IssuersService,
    IssuerWatchJob,
    PassImagesService,
    PassSyncJob,
    // Sin billeteras conectadas la cola no toca la base; `fidelidad-google` agrega la suya.
    { provide: PASS_PLATFORMS, useValue: [] },
    LoyaltyStoreSettingsService,
    LoyaltyCatalogService,
    LoyaltyProgramsService,
    LoyaltyCustomersService,
    QrService,
  ],
  exports: [LoyaltySettingsService, LoyaltySecretsService, LoyaltyLedgerService, IssuerResolver, PassImagesService],
})
export class LoyaltyModule {}
