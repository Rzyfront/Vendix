import { Module } from '@nestjs/common';
import { ResponseModule } from '../../../../common/responses/response.module';
import { PrismaModule } from '../../../../prisma/prisma.module';
import { ExternalNoticesModule } from '../../notifications/external/external-notices.module';
import { NotificationFlowsModule } from '../../notifications/flows/notification-flows.module';
import { CashRegistersModule } from '../cash-registers.module';
import { CloseNoticeController } from './close-notice.controller';
import { CloseNoticeListener } from './close-notice.listener';
import { CloseNoticeProvider } from './close-notice.provider';
import { CloseNoticeSweepJob } from './close-notice-sweep.job';

/** QUI-1379 · Cada cierre de caja, por correo o WhatsApp, a quien la tienda elija. */
@Module({
  imports: [ResponseModule, PrismaModule, CashRegistersModule, NotificationFlowsModule, ExternalNoticesModule],
  controllers: [CloseNoticeController],
  providers: [CloseNoticeProvider, CloseNoticeListener, CloseNoticeSweepJob],
})
export class CloseNoticeModule {}
