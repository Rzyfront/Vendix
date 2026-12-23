import { Module } from '@nestjs/common';
import { ResponseModule } from '../../../../../common/responses/response.module';
import { EmailModule } from '../../../../../email/email.module';
import { CrmConversationsController } from './crm-conversations.controller';
import { CrmAgentModule } from '../agent/crm-agent.module';
import {
  CrmEmailsController,
  CustomerCrmEmailsController,
} from './crm-emails.controller';
import { CrmEmailsService } from './crm-emails.service';
import { CrmEmailResendLimiter } from './crm-email-resend-limiter';
import { DocumentEmailMimeService } from '../../../../received-documents/services/document-email-mime.service';
import { CrmEmailReplyReceiverService } from '../inbound/crm-email-reply-receiver.service';
import { CRM_EMAIL_REPLY_RECEIVER } from '../inbound/crm-email-reply.types';
import { CrmQuickRepliesController } from '../quick-replies/crm-quick-replies.controller';
import { CrmQuickRepliesService } from '../quick-replies/crm-quick-replies.service';
import { PaymentRequestsModule } from '../../../payment-requests/payment-requests.module';
import { QuotationsModule } from '../../../quotations/quotations.module';
import { CrmChatActionsController } from './crm-chat-actions.controller';
import { CrmChatActionsService } from './crm-chat-actions.service';
import { CrmChatPaymentListener } from './crm-chat-payment.listener';

/**
 * Inbox of the store CRM (PLAN-CRM §4.3), its sent emails and the
 * customers' email replies (QUI-1198). The document-reception consumer finds
 * the reply receiver through `CRM_EMAIL_REPLY_RECEIVER`.
 * `MessagingModule`, `RedisModule`, `StorageModule`, `AuditModule` and the
 * Prisma services are global; `EmailModule` is not.
 */
@Module({
  // QUI-1218: payment links and quotations from the composer.
  // QUI-1215: CrmAgentModule brings the conversations service and the AI state.
  imports: [ResponseModule, EmailModule, PaymentRequestsModule, QuotationsModule, CrmAgentModule],
  controllers: [
    CrmConversationsController,
    CrmEmailsController,
    CustomerCrmEmailsController,
    // QUI-1218: quick replies of the composer.
    CrmQuickRepliesController,
    CrmChatActionsController,
  ],
  providers: [
    CrmEmailsService,
    CrmEmailResendLimiter,
    CrmEmailReplyReceiverService,
    CrmQuickRepliesService,
    CrmChatActionsService,
    CrmChatPaymentListener,
    { provide: CRM_EMAIL_REPLY_RECEIVER, useExisting: CrmEmailReplyReceiverService },
    // Default MIME limits (20 MB raw, 10 MB per part), like the document inbox.
    { provide: DocumentEmailMimeService, useFactory: () => new DocumentEmailMimeService() },
  ],
})
export class CrmInboxModule {}
