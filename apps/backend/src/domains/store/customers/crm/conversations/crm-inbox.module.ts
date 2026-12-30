import { Module, OnModuleInit } from '@nestjs/common';
import { ResponseModule } from '../../../../../common/responses/response.module';
import { EmailModule } from '../../../../../email/email.module';
import { CrmConversationsController } from './crm-conversations.controller';
import { CrmAttachmentsService } from './crm-attachments.service';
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
import { ChatOrdersController } from '../chat-orders/chat-orders.controller';
import { ChatBookingsService } from '../chat-orders/chat-bookings.service';
import { ChatOrdersService } from '../chat-orders/chat-orders.service';
import { PaymentsModule } from '../../../payments/payments.module';
import { ProductOptionsModule } from '../../../product-options/product-options.module';
import { ReservationsModule } from '../../../reservations/reservations.module';
import { SettingsModule } from '../../../settings/settings.module';
import { CrmChatPaymentListener } from './crm-chat-payment.listener';
import { AIToolRegistry } from '../../../../../ai-engine/tools/ai-tool-registry';
import { createQuickReplyTools } from '../../../../../ai-engine/tools/domains/store-lists.tools';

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
  // QUI-1312: PaymentsModule, ProductOptionsModule and SettingsModule (opening
  // hours of the POS), orders from the chat.
  imports: [
    ResponseModule,
    EmailModule,
    PaymentRequestsModule,
    QuotationsModule,
    CrmAgentModule,
    PaymentsModule,
    ProductOptionsModule,
    SettingsModule,
    // QUI-1516: reservations from the chat.
    ReservationsModule,
  ],
  controllers: [
    CrmConversationsController,
    CrmEmailsController,
    CustomerCrmEmailsController,
    // QUI-1218: quick replies of the composer.
    CrmQuickRepliesController,
    CrmChatActionsController,
    ChatOrdersController,
  ],
  providers: [
    CrmAttachmentsService,
    CrmEmailsService,
    CrmEmailResendLimiter,
    CrmEmailReplyReceiverService,
    CrmQuickRepliesService,
    CrmChatActionsService,
    ChatOrdersService,
    ChatBookingsService,
    CrmChatPaymentListener,
    { provide: CRM_EMAIL_REPLY_RECEIVER, useExisting: CrmEmailReplyReceiverService },
    // Default MIME limits (20 MB raw, 10 MB per part), like the document inbox.
    { provide: DocumentEmailMimeService, useFactory: () => new DocumentEmailMimeService() },
  ],
})
export class CrmInboxModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly quickRepliesService: CrmQuickRepliesService,
  ) {}

  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createQuickReplyTools({
        quickRepliesService: this.quickRepliesService,
      }),
    );
  }
}
