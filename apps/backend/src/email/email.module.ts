import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EmailService } from './email.service';
import { EmailController } from './email.controller';
import { EmailBrandingService } from './services/email-branding.service';
import { EmailTemplateService } from './services/email-template.service';
import { PrismaModule } from '../prisma/prisma.module';
import { OutboundEmailRecorderService } from './outbound-log/outbound-email-recorder.service';
import { OutboundEmailReplyToService } from './outbound-log/outbound-email-reply-to.service';
import { OutboundEmailCustomerLinkListener } from './outbound-log/outbound-email-customer-link.listener';

@Module({
  imports: [ConfigModule, PrismaModule],
  controllers: [EmailController],
  providers: [
    EmailService,
    EmailBrandingService,
    EmailTemplateService,
    OutboundEmailRecorderService,
    OutboundEmailReplyToService,
    OutboundEmailCustomerLinkListener,
  ],
  exports: [EmailService, EmailBrandingService, EmailTemplateService],
})
export class EmailModule {}
