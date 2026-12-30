import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PlatformOrgService } from '@common/services/platform-org.service';
import { PrismaModule } from '../../../prisma/prisma.module';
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
import { LoyaltyAdminController } from './settings/loyalty-admin.controller';
import { LoyaltySettingsService } from './settings/loyalty-settings.service';

/** QUI-1492 — tarjeta de fidelidad (`odd/tasks/fidelidad.md`). */
@Module({
  imports: [
    PrismaModule,
    ResponseModule,
    BullModule.registerQueue({ name: LOYALTY_EVALUATE_QUEUE }),
  ],
  controllers: [LoyaltyAdminController, LoyaltySalesController],
  providers: [
    LoyaltySettingsService,
    LoyaltySecretsService,
    LoyaltyLedgerService,
    LoyaltyBalanceAlert,
    PlatformOrgService,
    LoyaltyEvaluateQueue,
    LoyaltyEvaluateProcessor,
    LoyaltyEvaluateListener,
    LoyaltyEvaluatorService,
    LoyaltyEvaluatorJob,
    LoyaltySalesService,
  ],
  exports: [LoyaltySettingsService, LoyaltySecretsService, LoyaltyLedgerService],
})
export class LoyaltyModule {}
