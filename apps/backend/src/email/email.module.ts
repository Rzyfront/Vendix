import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EmailService } from './email.service';
import { EmailController } from './email.controller';
import { EmailBrandingService } from './services/email-branding.service';
import { EmailTemplateService } from './services/email-template.service';
import { PrismaModule } from '../prisma/prisma.module';
import { OutboundEmailRecorderService } from './outbound-log/outbound-email-recorder.service';
import { OutboundEmailReplyToService } from './outbound-log/outbound-email-reply-to.service';

@Module({
  imports: [ConfigModule, PrismaModule],
  controllers: [EmailController],
  providers: [
    EmailService,
    EmailBrandingService,
    EmailTemplateService,
    OutboundEmailRecorderService,
    OutboundEmailReplyToService,
  ],
  // QUI-1279: the recorder is exported for the flow connectors that send with
  // the store's own account (SMTP, Resend, SendGrid), outside EmailService.
  exports: [
    EmailService,
    EmailBrandingService,
    EmailTemplateService,
    OutboundEmailRecorderService,
  ],
})
export class EmailModule {}
