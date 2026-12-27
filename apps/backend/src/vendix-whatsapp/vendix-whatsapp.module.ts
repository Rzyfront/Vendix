import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { EmailModule } from '../email/email.module';
import { PrismaModule } from '../prisma/prisma.module';
import { WhatsappTemplatesGraphClient } from '../domains/store/customers/crm/templates/whatsapp-templates-graph.client';
import { ChannelEncryptionService } from '../domains/store/integrations/channels/channel-encryption.service';
import { NotificationRecipientsService } from '../domains/store/notifications/notification-recipients.service';
import { VendixWhatsappAccessService } from './assistant/vendix-whatsapp-access.service';
import { VendixWhatsappAssistantQueue } from './assistant/vendix-whatsapp-assistant.queue';
import { VendixWhatsappMediaService } from './assistant/vendix-whatsapp-media.service';
import { VendixWhatsappConfigService } from './config/vendix-whatsapp-config.service';
import { VendixWhatsappInboundProcessor } from './inbound/vendix-whatsapp-inbound.processor';
import { VendixWhatsappInboundQueue } from './inbound/vendix-whatsapp-inbound.queue';
import { VendixWhatsappInboundService } from './inbound/vendix-whatsapp-inbound.service';
import { VendixWhatsappWebhookService } from './inbound/vendix-whatsapp-webhook.service';
import { VendixWhatsappLinksService } from './links/vendix-whatsapp-links.service';
import { VendixWhatsappSenderService } from './sender/vendix-whatsapp-sender.service';
import { VendixWhatsappStoresService } from './stores/vendix-whatsapp-stores.service';
import { VendixWhatsappTemplatesService } from './templates/vendix-whatsapp-templates.service';
import { VendixWhatsappUsageService } from './usage/vendix-whatsapp-usage.service';
import { VENDIX_WHATSAPP_ASSISTANT_QUEUE, VENDIX_WHATSAPP_INBOUND_QUEUE } from './vendix-whatsapp.constants';

/**
 * QUI-1380 — canal de WhatsApp propio de Vendix. Los avisos viven en
 * `NotificationsModule` y quien responde preguntas en
 * `VendixWhatsappAssistantModule`; ambos importan este, que no los conoce.
 */
@Module({
  imports: [
    PrismaModule,
    EmailModule,
    BullModule.registerQueue(
      { name: VENDIX_WHATSAPP_INBOUND_QUEUE },
      { name: VENDIX_WHATSAPP_ASSISTANT_QUEUE },
    ),
  ],
  providers: [
    ChannelEncryptionService,
    WhatsappTemplatesGraphClient,
    NotificationRecipientsService,
    VendixWhatsappConfigService,
    VendixWhatsappUsageService,
    VendixWhatsappTemplatesService,
    VendixWhatsappStoresService,
    VendixWhatsappSenderService,
    VendixWhatsappLinksService,
    VendixWhatsappAccessService,
    VendixWhatsappMediaService,
    VendixWhatsappAssistantQueue,
    VendixWhatsappInboundQueue,
    VendixWhatsappInboundService,
    VendixWhatsappInboundProcessor,
    VendixWhatsappWebhookService,
  ],
  exports: [
    VendixWhatsappAccessService,
    VendixWhatsappMediaService,
    VendixWhatsappConfigService,
    VendixWhatsappUsageService,
    VendixWhatsappTemplatesService,
    VendixWhatsappStoresService,
    VendixWhatsappSenderService,
    VendixWhatsappLinksService,
    VendixWhatsappWebhookService,
  ],
})
export class VendixWhatsappModule {}
