import { Module, OnModuleInit } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { requestKitchenAutoFire } from '../kitchen-fire/kitchen-auto-fire.util';
import { QuotationsService } from './quotations.service';
import { QuotationsController } from './quotations.controller';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { OrdersModule } from '../orders/orders.module';
import { EmailModule } from '../../../email/email.module';
import { QuotationProfilesModule } from '../backend-quotations-profiles/quotation-profiles.module';
import { TaxesModule } from '../taxes/taxes.module';
import { ProfilesModule } from '../invoicing/profiles/profiles.module';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createQuotationTools } from '../../../ai-engine/tools/domains/quotations.tools';

@Module({
  imports: [
    ResponseModule,
    PrismaModule,
    OrdersModule,
    EmailModule,
    QuotationProfilesModule,
    TaxesModule,
    ProfilesModule,
  ],
  controllers: [QuotationsController],
  providers: [QuotationsService],
  exports: [QuotationsService],
})
export class QuotationsModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly quotations: QuotationsService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createQuotationTools({
        quotationsService: this.quotations,
        sendToKitchen: (order_id) => {
          const store_id = RequestContextService.getStoreId();
          if (store_id) requestKitchenAutoFire(this.eventEmitter, { store_id, order_id, source: 'vex' });
        },
      }),
    );
  }
}
