import { Module, Global } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { MessagingService } from './messaging.service';
import { PrismaModule } from '../prisma/prisma.module';
import { ChannelEncryptionService } from '../domains/store/integrations/channels/channel-encryption.service';
import { ConsoleMessagingProvider } from './providers/console.provider';
import { MetaCloudMessagingProvider } from './providers/meta-cloud.provider';
import { SnsSmsMessagingProvider } from './providers/sns-sms.provider';
import { SesEmailMessagingProvider } from './providers/ses-email.provider';
import { SmsSpendService } from './spend/sms-spend.service';
import { MessagingPricesService } from './pricing/messaging-prices.service';
import { EmailModule } from '../email/email.module';
import { S3Module } from '../common/services/s3.module';
import { CRM_OUTBOUND_QUEUE } from './queue/crm-outbound.constants';
import { CrmOutboundQueue } from './queue/crm-outbound.queue';
import { CrmOutboundProcessor } from './queue/crm-outbound.processor';
import { CampaignEmailRendererRegistry } from './queue/campaign-email-renderer.registry';
import { LoyaltyCardChannelRegistry } from './queue/loyalty-card-channel.registry';
import { CrmInboxEventsService } from './events/crm-inbox-events.service';
import { OutboundEmailStatusService } from '../email/outbound-log/outbound-email-status.service';
import { SesEmailEventsSqsConsumer } from '../email/outbound-log/ses-email-events-sqs-consumer.service';

@Global()
@Module({
  imports: [
    PrismaModule,
    EmailModule,
    S3Module,
    BullModule.registerQueue({ name: CRM_OUTBOUND_QUEUE }),
  ],
  providers: [
    MessagingService,
    ChannelEncryptionService,
    ConsoleMessagingProvider,
    MetaCloudMessagingProvider,
    SnsSmsMessagingProvider,
    SesEmailMessagingProvider,
    SmsSpendService,
    MessagingPricesService,
    CrmOutboundQueue,
    CrmOutboundProcessor,
    CrmInboxEventsService,
    CampaignEmailRendererRegistry,
    LoyaltyCardChannelRegistry,
    // QUI-1198 S6: delivery events of outbound emails (next to the inbox
    // events they publish; EmailModule cannot import this module).
    OutboundEmailStatusService,
    SesEmailEventsSqsConsumer,
  ],
  exports: [
    MessagingService,
    CrmOutboundQueue,
    CrmInboxEventsService,
    CampaignEmailRendererRegistry,
    LoyaltyCardChannelRegistry,
    SmsSpendService,
    MessagingPricesService,
  ],
})
export class MessagingModule {}
