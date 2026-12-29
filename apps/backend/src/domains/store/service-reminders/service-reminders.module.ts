import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { EmailModule } from '../../../email/email.module';
import { OrderHistoryModule } from '../orders/order-history/order-history.module';
import { ServiceRemindersController } from './service-reminders.controller';
import { ServiceRemindersService } from './service-reminders.service';
import { TemplateFlowsModule } from '../template-flows/template-flows.module';

@Module({
  // TemplateFlowsModule (QUI-1131): the reminder can send a store template.
  imports: [ResponseModule, NotificationsModule, EmailModule, TemplateFlowsModule, OrderHistoryModule],
  controllers: [ServiceRemindersController],
  providers: [ServiceRemindersService],
  exports: [ServiceRemindersService],
})
export class ServiceRemindersModule {}
