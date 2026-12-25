import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { CUSTOMER_CONTACT_CHANGED } from '../../customer-contact.events';
import { CrmContactLinkService } from './crm-contact-link.service';

interface CustomerEvent {
  store_id?: number | null;
  customer_id?: number | null;
}

/**
 * QUI-1256: a person who wrote before being a customer (WhatsApp, SMS or
 * email) keeps their conversations when the store registers them or corrects
 * their phone or email. Never throws back into the emitter: the customer is
 * already saved. Replaces the email-only listener of QUI-1198 (S8).
 */
@Injectable()
export class CrmContactLinkListener {
  private readonly logger = new Logger(CrmContactLinkListener.name);

  constructor(private readonly links: CrmContactLinkService) {}

  @OnEvent('customer.created', { async: true })
  @OnEvent('customer.updated', { async: true })
  @OnEvent(CUSTOMER_CONTACT_CHANGED, { async: true })
  async handle(event: CustomerEvent): Promise<void> {
    if (!event?.store_id || !event.customer_id) return;
    try {
      const linked = await this.links.linkCustomerConversations(
        event.store_id,
        event.customer_id,
      );
      if (linked > 0) {
        this.logger.log(
          `Linked ${linked} conversation(s) of store ${event.store_id} to customer ${event.customer_id}`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Could not link the conversations of customer ${event.customer_id} (store ${event.store_id}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
