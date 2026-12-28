import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { NoticeSilenceModule } from '../notifications/silence/notice-silence.module';
import { PaymentVoiceController } from './payment-voice.controller';
import { PaymentVoiceListener } from './payment-voice.listener';
import { PaymentVoiceService } from './payment-voice.service';

/** QUI-1465 — módulo hoja: escucha los eventos de pagos y nadie lo importa. */
@Module({
  imports: [ResponseModule, PrismaModule, NotificationsModule, NoticeSilenceModule],
  controllers: [PaymentVoiceController],
  providers: [PaymentVoiceService, PaymentVoiceListener],
})
export class PaymentVoiceModule {}
