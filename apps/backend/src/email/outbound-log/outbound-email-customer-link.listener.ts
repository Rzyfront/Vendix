import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { isValidEmailAddress, maskEmail } from './outbound-email-address';

/** Payload of `customer.created` (customers.service and auth registration). */
export interface CustomerCreatedPayload {
  store_id: number;
  customer_id: number;
  email: string | null;
}

/**
 * QUI-1198 (S8): emails sent to an address that was not a customer yet are
 * grouped by address in the store inbox. When that person becomes a customer
 * of the same store, their email conversations get linked to them. Only
 * unlinked conversations of THAT store change; a linked one is never
 * reassigned. Never throws back into the emitter.
 */
@Injectable()
export class OutboundEmailCustomerLinkListener {
  private readonly logger = new Logger(OutboundEmailCustomerLinkListener.name);

  constructor(private readonly prisma: GlobalPrismaService) {}

  @OnEvent('customer.created', { async: true })
  async handleCustomerCreated(payload: CustomerCreatedPayload): Promise<void> {
    const address = (payload?.email ?? '').trim().toLowerCase();
    if (!payload?.store_id || !payload.customer_id || !isValidEmailAddress(address)) return;
    try {
      const linked = await this.prisma.crm_conversations.updateMany({
        where: {
          store_id: payload.store_id,
          channel: 'email',
          contact_address: address,
          customer_id: null,
        },
        data: { customer_id: payload.customer_id },
      });
      if (linked.count > 0) {
        this.logger.log(
          `Linked ${linked.count} email conversation(s) of store ${payload.store_id} to customer ${payload.customer_id}`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Could not link email conversations of store ${payload.store_id} (${maskEmail(address)}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
