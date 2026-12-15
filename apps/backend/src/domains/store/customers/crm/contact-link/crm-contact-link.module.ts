import { Module } from '@nestjs/common';
import { CrmAgentModule } from '../agent/crm-agent.module';
import { CrmContactLinkListener } from './crm-contact-link.listener';
import { CrmContactLinkService } from './crm-contact-link.service';

/**
 * QUI-1256 · Links inbox conversations to the customers of the store. Only
 * `StoreModule` imports it, so it closes no cycle with the customers and CRM
 * modules. Prisma, messaging, Redis and audit are global.
 */
@Module({
  imports: [CrmAgentModule],
  providers: [
    CrmContactLinkService,
    CrmContactLinkListener,
  ],
  exports: [CrmContactLinkService],
})
export class CrmContactLinkModule {}
