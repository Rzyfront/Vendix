import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { VendixWhatsappModule } from '../../../vendix-whatsapp/vendix-whatsapp.module';
import { NoticeLinksService } from '../../store/notifications/external/notice-links.service';
import { VendixWhatsappLinkController } from './vendix-whatsapp-link.controller';
import { VendixWhatsappWebhookController } from './vendix-whatsapp-webhook.controller';

@Module({
  imports: [PrismaModule, ResponseModule, VendixWhatsappModule],
  controllers: [VendixWhatsappWebhookController, VendixWhatsappLinkController],
  providers: [NoticeLinksService],
})
export class VendixWhatsappPublicModule {}
