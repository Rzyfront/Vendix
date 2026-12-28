import { Module, OnModuleInit } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import { createPaymentInsightsTools } from '../../../../ai-engine/tools/domains/payment-insights.tools';
import { PrismaModule } from '../../../../prisma/prisma.module';
import { NotificationsModule } from '../../notifications/notifications.module';
import { BlockedAttemptsNoticeListener } from './blocked-attempts-notice.listener';
import { BlockedAttemptsReader } from './blocked-attempts.reader';
import { PaymentInsightsScopeService } from './payment-insights-scope.service';
import { PaymentInsightsController } from './payment-insights.controller';
import { PaymentInsightsService } from './payment-insights.service';

/** QUI-1463 — panel «Plata protegida» del módulo Pagos. Solo lee. */
@Module({
  imports: [PrismaModule, ResponseModule, NotificationsModule],
  controllers: [PaymentInsightsController],
  providers: [
    BlockedAttemptsReader,
    PaymentInsightsScopeService,
    PaymentInsightsService,
    BlockedAttemptsNoticeListener,
  ],
})
export class PaymentInsightsModule implements OnModuleInit {
  constructor(
    private readonly tools: AIToolRegistry,
    private readonly insights: PaymentInsightsService,
  ) {}

  onModuleInit(): void {
    this.tools.registerMany(createPaymentInsightsTools({ insights: this.insights }));
  }
}
