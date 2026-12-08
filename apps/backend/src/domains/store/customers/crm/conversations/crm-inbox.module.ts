import { Module } from '@nestjs/common';
import { ResponseModule } from '../../../../../common/responses/response.module';
import { EmailModule } from '../../../../../email/email.module';
import { CrmConversationsController } from './crm-conversations.controller';
import { CrmConversationsService } from './crm-conversations.service';
import { CrmEmailsController } from './crm-emails.controller';
import { CrmEmailsService } from './crm-emails.service';
import { CrmEmailResendLimiter } from './crm-email-resend-limiter';

/**
 * Inbox of the store CRM (PLAN-CRM §4.3) and its sent emails (QUI-1198).
 * `MessagingModule`, `RedisModule`, `StorageModule`, `AuditModule` and the
 * Prisma services are global; `EmailModule` is not.
 */
@Module({
  imports: [ResponseModule, EmailModule],
  controllers: [CrmConversationsController, CrmEmailsController],
  providers: [CrmConversationsService, CrmEmailsService, CrmEmailResendLimiter],
})
export class CrmInboxModule {}
