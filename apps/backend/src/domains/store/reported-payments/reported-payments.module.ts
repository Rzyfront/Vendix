import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { OrderHistoryModule } from '../orders/order-history/order-history.module';
import { PaymentValidationModule } from '../payment-validation/payment-validation.module';
import { SettingsModule } from '../settings/settings.module';
import { ReportedPaymentsController } from './reported-payments.controller';
import { ReportedPaymentsService } from './reported-payments.service';

/** QUI-1519 — avisos de pago del mesero y del comensal. */
@Module({
  imports: [
    PrismaModule,
    ResponseModule,
    SettingsModule,
    NotificationsModule,
    OrderHistoryModule,
    PaymentValidationModule,
  ],
  controllers: [ReportedPaymentsController],
  providers: [ReportedPaymentsService],
  exports: [ReportedPaymentsService],
})
export class ReportedPaymentsModule {}
