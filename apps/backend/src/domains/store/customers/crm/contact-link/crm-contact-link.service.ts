import { Injectable, Logger } from '@nestjs/common';
import { user_state_enum } from '@prisma/client';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { normalizeEmail } from '../../../../../common/utils/email.util';
import { CrmInboxEventsService } from '../../../../../messaging/events/crm-inbox-events.service';
import {
  ContactIdentifier,
  MAX_CONTACT_MATCHES,
  PHONE_CONTACT_CHANNELS,
  conversationContacts,
  findOnlyStoreCustomer,
  findStoreCustomersByContact,
  findStoreCustomersByContacts,
  isSamePhone,
  phoneDigits,
} from '../../../../../messaging/contacts/contact-customer-resolver';
import { applyConversationOptOut, linkConversationToCustomer } from './link-conversation';
import { assignCustomerAdOrigin } from '../../../../public/meta-whatsapp/inbound/meta-ad-referral';

/** Digits every way of saving the same number shares (no calling code). */
const PHONE_TAIL_DIGITS = 8;

const LINKABLE_SELECT = {
  id: true,
  store_id: true,
  channel: true,
  contact_address: true,
  contact_username: true,
  assigned_user_id: true,
  status: true,
  ad_id: true,
  ad_referred_at: true,
  created_at: true,
} as const;

interface LinkableConversation {
  id: number;
  store_id: number;
  channel: string;
  contact_address: string;
  contact_username?: string | null;
  assigned_user_id: number | null;
  status: string;
  ad_id: number | null;
  ad_referred_at: Date | null;
  created_at: Date;
}

/** Customer offered to the person who decides which one the contact is. */
export interface ContactMatch {
  id: number;
  first_name: string;
  last_name: string;
  legal_name: string | null;
  email: string | null;
  phone: string | null;
  document_number: string | null;
  whatsapp_username: string | null;
}

/**
 * QUI-1256: links the conversations of the store inbox to the customer who
 * owns their phone, email or WhatsApp user name (QUI-1257).
 *
 * Two rules hold everywhere here:
 *  - The store is always explicit, so a conversation never reaches a customer
 *    of another store.
 *  - Only a conversation without a customer is written (`customer_id: null` in
 *    the WHERE): whatever a person linked by hand is never replaced.
 */
@Injectable()
export class CrmContactLinkService {
  private readonly logger = new Logger(CrmContactLinkService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly events: CrmInboxEventsService,
  ) {}

  /**
   * Links every unlinked conversation of the store whose contact is this
   * customer, with the phone, email and WhatsApp user the customer has NOW. A contact shared
   * with another customer stays unlinked. Returns how many were linked.
   */
  async linkCustomerConversations(storeId: number, customerId: number): Promise<number> {
    const customer = await this.findCustomer(storeId, customerId);
    if (!customer) return 0;
    const tail = phoneDigits(customer.phone).slice(-PHONE_TAIL_DIGITS);
    const email = customer.email ? normalizeEmail(customer.email) : '';
    const username = customer.whatsapp_username ?? null;
    const contacts = [
      ...(tail.length === PHONE_TAIL_DIGITS
        ? [
            {
              channel: { in: [...PHONE_CONTACT_CHANNELS] },
              contact_address: { endsWith: tail },
            },
          ]
        : []),
      ...(email ? [{ channel: 'email' as const, contact_address: email }] : []),
      ...(username
        ? [{ channel: 'whatsapp' as const, contact_username: username }]
        : []),
    ];
    if (!contacts.length) return 0;

    const candidates: LinkableConversation[] =
      await this.prisma.crm_conversations.findMany({
        where: { store_id: storeId, customer_id: null, OR: contacts },
        select: LINKABLE_SELECT,
      });
    let linked = 0;
    for (const conversation of candidates) {
      const identifiers = conversationContacts(conversation);
      // The tail only narrows the search; this is the real comparison.
      const owned = identifiers.some((contact) =>
        contact.kind === 'phone'
          ? isSamePhone(contact.value, customer.phone)
          : contact.kind === 'email' || contact.value === username,
      );
      if (!owned) continue;
      const match = await findOnlyStoreCustomer(this.prisma, storeId, identifiers);
      if (match.customer_id !== customerId) {
        // The number is theirs too, but shared: nobody is linked. A «BAJA» from
        // it still counts for each of them, as when it arrives.
        const samePhone = identifiers.some(
          (contact) => contact.kind === 'phone' && isSamePhone(contact.value, customer.phone),
        );
        if (samePhone) {
          await applyConversationOptOut(this.prisma, {
            store_id: storeId,
            conversation_id: conversation.id,
            customer_id: customerId,
          });
        }
        continue;
      }
      if (await this.write(conversation, customerId)) linked += 1;
    }
    return linked;
  }

  /**
   * Links one conversation if exactly one customer of its store owns the
   * contact. Otherwise returns the candidates, so a person can choose.
   */
  async linkByContact(
    storeId: number,
    conversationId: number,
  ): Promise<{ linked: boolean; matches: ContactMatch[] }> {
    const conversation = await this.findUnlinked(storeId, conversationId);
    if (!conversation) return { linked: false, matches: [] };
    const ids = await findStoreCustomersByContacts(
      this.prisma,
      storeId,
      conversationContacts(conversation),
    );
    if (ids.length === 1 && (await this.isTrustedContact(conversation))) {
      return { linked: await this.write(conversation, ids[0]), matches: [] };
    }
    return { linked: false, matches: await this.describe(storeId, ids) };
  }

  /**
   * Links the conversation to the customer a person chose. False when the
   * conversation already had a customer (it is not replaced).
   */
  async linkTo(
    storeId: number,
    conversationId: number,
    customerId: number,
  ): Promise<boolean> {
    const conversation = await this.findUnlinked(storeId, conversationId);
    return conversation ? this.write(conversation, customerId) : false;
  }

  /** Customers of the store who already own any of these contacts. */
  async findMatches(
    storeId: number,
    contacts: ContactIdentifier[],
  ): Promise<ContactMatch[]> {
    const ids = new Set<number>();
    for (const contact of contacts) {
      for (const id of await findStoreCustomersByContact(this.prisma, storeId, contact)) {
        ids.add(id);
      }
    }
    return this.describe(storeId, [...ids].slice(0, MAX_CONTACT_MATCHES));
  }

  /** The customer, only if active in THIS store (role `customer`, not archived). */
  async findCustomer(storeId: number, customerId: number): Promise<ContactMatch | null> {
    return (await this.describe(storeId, [customerId]))[0] ?? null;
  }

  private async describe(storeId: number, ids: number[]): Promise<ContactMatch[]> {
    if (!ids.length) return [];
    const rows = await this.prisma.users.findMany({
      where: {
        id: { in: ids },
        state: { not: user_state_enum.archived },
        store_users: { some: { store_id: storeId } },
        user_roles: { some: { roles: { name: 'customer' } } },
      },
      select: {
        id: true,
        first_name: true,
        last_name: true,
        legal_name: true,
        email: true,
        phone: true,
        document_number: true,
        // Only of THIS store.
        store_users: {
          where: { store_id: storeId },
          select: { whatsapp_username: true },
        },
      },
      orderBy: { id: 'asc' },
    });
    return rows.map(({ store_users, ...customer }) => ({
      ...customer,
      whatsapp_username: store_users?.[0]?.whatsapp_username ?? null,
    }));
  }

  private findUnlinked(
    storeId: number,
    conversationId: number,
  ): Promise<LinkableConversation | null> {
    return this.prisma.crm_conversations.findFirst({
      where: { id: conversationId, store_id: storeId, customer_id: null },
      select: LINKABLE_SELECT,
    });
  }

  /**
   * QUI-1198 (r7 H8): a `From` header is self-declared, so an email
   * conversation opened by an unverified sender never vouches for a customer:
   * a person decides. One the store wrote to, or with a verified reply, does.
   */
  private async isTrustedContact(conversation: LinkableConversation): Promise<boolean> {
    if (conversation.channel !== 'email') return true;
    const proof = await this.prisma.crm_messages.findFirst({
      where: {
        conversation_id: conversation.id,
        channel: 'email',
        OR: [{ direction: 'outbound' }, { sender_verified: true }],
      },
      select: { id: true },
    });
    return !!proof;
  }

  private async write(
    conversation: LinkableConversation,
    customerId: number,
  ): Promise<boolean> {
    const linked = await linkConversationToCustomer(this.prisma, {
      store_id: conversation.store_id,
      conversation_id: conversation.id,
      customer_id: customerId,
    });
    if (!linked) return false;
    // QUI-1216: a chat that came from an ad gives its origin to the customer
    // linked later. The link already happened: a failure here only logs.
    if (conversation.ad_id) {
      await assignCustomerAdOrigin(
        this.prisma,
        conversation.store_id,
        customerId,
        conversation.ad_id,
        conversation.ad_referred_at ?? conversation.created_at,
      ).catch((error: Error) =>
        this.logger.warn(
          `Could not save the ad origin of customer ${customerId} (store ${conversation.store_id}): ${error.message}`,
        ),
      );
    }
    await this.events.publish({
      type: 'crm.conversation',
      store_id: conversation.store_id,
      conversation_id: conversation.id,
      assigned_user_id: conversation.assigned_user_id,
      status: conversation.status,
    });
    return true;
  }
}
