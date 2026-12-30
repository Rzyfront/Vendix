import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { CustomersModule } from '../customers/customers.module';
import { OrderHistoryModule } from '../orders/order-history/order-history.module';
import { LoyaltyCardsController } from './cards/loyalty-cards.controller';
import { LoyaltyCardsService } from './cards/loyalty-cards.service';
import { LoyaltyTurnService } from './cards/loyalty-turn.service';
import { LoyaltySecretsService } from './loyalty-secrets.service';
import { LoyaltyLedgerService } from './ledger/loyalty-ledger.service';
import { LoyaltyAdminController } from './settings/loyalty-admin.controller';
import { LoyaltySettingsService } from './settings/loyalty-settings.service';

/** QUI-1492 — tarjeta de fidelidad (`odd/tasks/fidelidad.md`). */
@Module({
  imports: [PrismaModule, ResponseModule, CustomersModule, OrderHistoryModule],
  controllers: [LoyaltyAdminController, LoyaltyCardsController],
  providers: [
    LoyaltySettingsService,
    LoyaltySecretsService,
    LoyaltyLedgerService,
    LoyaltyTurnService,
    LoyaltyCardsService,
  ],
  exports: [
    LoyaltySettingsService,
    LoyaltySecretsService,
    LoyaltyLedgerService,
    LoyaltyCardsService,
  ],
})
export class LoyaltyModule {}
