import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { LoyaltySecretsService } from './loyalty-secrets.service';
import { LoyaltyAdminController } from './settings/loyalty-admin.controller';
import { LoyaltySettingsService } from './settings/loyalty-settings.service';

/** QUI-1492 — tarjeta de fidelidad (`odd/tasks/fidelidad.md`). */
@Module({
  imports: [PrismaModule, ResponseModule],
  controllers: [LoyaltyAdminController],
  providers: [LoyaltySettingsService, LoyaltySecretsService],
  exports: [LoyaltySettingsService, LoyaltySecretsService],
})
export class LoyaltyModule {}
