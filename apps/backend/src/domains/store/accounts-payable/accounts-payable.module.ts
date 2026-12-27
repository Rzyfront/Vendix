import { Module } from '@nestjs/common';
import { AccountsPayableController } from './accounts-payable.controller';
import { AccountsPayableService } from './accounts-payable.service';
import { ApAgingService } from './services/ap-aging.service';
import { ApSchedulingService } from './services/ap-scheduling.service';
import { ApBankExportService } from './services/ap-bank-export.service';
import { PurchaseDueRuleController } from './purchase-due-rule.controller';
import { PurchaseDueRuleService } from './services/purchase-due-rule.service';
import { ApEventsListener } from './listeners/ap-events.listener';
import { ResponseModule } from '../../../common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { ApDueNotificationsJob } from './jobs/ap-due-notifications.job';
import { WithholdingTaxModule } from '../withholding-tax/withholding-tax.module';

@Module({
  // WithholdingTaxModule: retención tardía en el pago (R9 · DT-76).
  imports: [PrismaModule, ResponseModule, WithholdingTaxModule],
  controllers: [AccountsPayableController, PurchaseDueRuleController],
  providers: [
    AccountsPayableService,
    ApAgingService,
    ApSchedulingService,
    ApBankExportService,
    PurchaseDueRuleService,
    ApEventsListener,
    // QUI-647 Fase 3 — barrido diario de vencimientos de cuotas de CxP.
    ApDueNotificationsJob,
  ],
  exports: [AccountsPayableService],
})
export class AccountsPayableModule {}
