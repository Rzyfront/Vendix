import { Module } from '@nestjs/common';
import { ResponseModule } from '../../../../../common/responses/response.module';
import { CustomersModule } from '../../customers.module';
import { CrmAgentModule } from '../agent/crm-agent.module';
import { CrmContactLinkListener } from './crm-contact-link.listener';
import { CrmContactLinkService } from './crm-contact-link.service';
import { CrmConversationCustomerController } from './crm-conversation-customer.controller';
import { CrmConversationCustomerService } from './crm-conversation-customer.service';

/**
 * QUI-1256 · Links inbox conversations to the customers of the store. Only
 * `StoreModule` imports it, so it closes no cycle with the customers and CRM
 * modules. Prisma, messaging, Redis and audit are global.
 */
@Module({
  imports: [ResponseModule, CrmAgentModule, CustomersModule],
  controllers: [CrmConversationCustomerController],
  providers: [
    CrmContactLinkService,
    CrmContactLinkListener,
    CrmConversationCustomerService,
  ],
  exports: [CrmContactLinkService],
})
export class CrmContactLinkModule {}
