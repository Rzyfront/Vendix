import { Module } from '@nestjs/common';
import { ResponseModule } from '../../../../common/responses/response.module';
import { PrismaModule } from '../../../../prisma/prisma.module';
import { EmailModule } from '../../../../email/email.module';
import { MessagingModule } from '../../../../messaging/messaging.module';
import { VendixWhatsappModule } from '../../../../vendix-whatsapp/vendix-whatsapp.module';
import { NotificationFlowsModule } from '../flows/notification-flows.module';
import { NotificationRecipientsService } from '../notification-recipients.service';
import { NoticeSilenceModule } from '../silence/notice-silence.module';
import { NoticeDeliveriesJob } from './notice-deliveries.job';
import { NoticeDeliveriesService } from './notice-deliveries.service';
import { NoticeLinksService } from './notice-links.service';
import { NoticeProviderRegistry } from './notice-provider.registry';
import { NoticePublicController } from './notice-public.controller';
import { NoticeRecipientsController } from './notice-recipients.controller';
import { NoticeRecipientsService } from './notice-recipients.service';
import { NoticeSenderService } from './notice-sender.service';
import { NoticeTargetsService } from './notice-targets.service';
import { NOTICE_WHATSAPP_CHANNEL } from './notice-whatsapp.channel';
import { StoreWhatsappNoticeChannel } from './store-whatsapp-notice.channel';
import { VendixWhatsappNoticeChannel } from './vendix-whatsapp-notice.channel';

/**
 * QUI-1379 · Avisos a destinatarios elegidos por la tienda. Aparte de
 * `NotificationsModule` para que un módulo pueda registrar su aviso sin
 * arrastrar la campana, los recordatorios ni la facturación.
 */
@Module({
  imports: [
    ResponseModule,
    PrismaModule,
    EmailModule,
    MessagingModule,
    NotificationFlowsModule,
    VendixWhatsappModule,
    // QUI-1395: horario sin molestar y pausa de quien lo recibe por WhatsApp.
    NoticeSilenceModule,
  ],
  controllers: [NoticeRecipientsController, NoticePublicController],
  providers: [
    NotificationRecipientsService,
    NoticeProviderRegistry,
    NoticeLinksService,
    NoticeTargetsService,
    VendixWhatsappNoticeChannel,
    NoticeSenderService,
    NoticeDeliveriesService,
    NoticeRecipientsService,
    // Cron: solo corre en el worker (la API desmonta los @Cron en main.ts).
    NoticeDeliveriesJob,
    { provide: NOTICE_WHATSAPP_CHANNEL, useClass: StoreWhatsappNoticeChannel },
  ],
  exports: [NoticeProviderRegistry, NoticeDeliveriesService],
})
export class ExternalNoticesModule {}
