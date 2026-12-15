import { Inject, Injectable, Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { RequestContextService } from '@common/context/request-context.service';
import { REDIS_CLIENT } from '../../../../../common/redis/redis.module';
import { AuditService } from '../../../../../common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import {
  ContactIdentifier,
  conversationContacts,
  typedPhoneIdentifier,
} from '../../../../../messaging/contacts/contact-customer-resolver';
import { CustomersService } from '../../customers.service';
import { CreateCustomerDto } from '../../dto/create-customer.dto';
import { CrmConversationsService } from '../conversations/crm-conversations.service';
import { InboxViewer, resolveInboxViewer } from '../conversations/crm-inbox-viewer';
import { ContactMatch, CrmContactLinkService } from './crm-contact-link.service';

const INBOX_MANAGE_PERMISSION = 'store:crm_inbox:manage';
/** Longer than a customer takes to be created; released as soon as it ends. */
const CREATE_LOCK_SECONDS = 30;

type ConversationView = Awaited<ReturnType<CrmConversationsService['findOne']>>;

/**
 * QUI-1256: the customer of an inbox conversation — found by its contact,
 * chosen by a person or created from the conversation.
 *
 * Every entry point reads the conversation through
 * `CrmConversationsService.findOne`, which applies the store of the request
 * and the assignment rule (404 otherwise); the store never comes from the body.
 */
@Injectable()
export class CrmConversationCustomerService {
  private readonly logger = new Logger(CrmConversationCustomerService.name);

  constructor(
    private readonly conversations: CrmConversationsService,
    private readonly links: CrmContactLinkService,
    private readonly customers: CustomersService,
    private readonly audit: AuditService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  /**
   * Opening a conversation without a customer looks for its owner again: it
   * links the only match and returns the candidates when there are several
   * (conversations from before this rule, or a shared phone).
   */
  async detect(
    id: number,
  ): Promise<{ conversation: ConversationView; matches: ContactMatch[] }> {
    const viewer = resolveInboxViewer();
    const conversation = await this.conversations.findOne(id);
    if (conversation.customer) return { conversation, matches: [] };
    const { linked, matches } = await this.links.linkByContact(viewer.store_id, id);
    return {
      conversation: linked ? await this.conversations.findOne(id) : conversation,
      matches,
    };
  }

  /** A person says who the contact is. Never replaces another customer. */
  async link(id: number, customerId: number): Promise<ConversationView> {
    const viewer = resolveInboxViewer();
    const conversation = await this.conversations.findOne(id);
    if (conversation.customer) {
      if (conversation.customer.id === customerId) return conversation;
      throw new VendixHttpException(ErrorCodes.CRM_INBOX_006);
    }
    if (!(await this.links.findCustomer(viewer.store_id, customerId))) {
      throw new VendixHttpException(ErrorCodes.CUST_FIND_001);
    }
    return this.linkAndAudit(viewer, id, customerId, 'crm_inbox_customer_link');
  }

  /**
   * Creates the customer with the contact of the conversation and links them.
   * A customer of the store with the same phone, email or document is never
   * duplicated: 409 with the matches, so the inbox offers to link instead.
   */
  async create(id: number, dto: CreateCustomerDto): Promise<ConversationView> {
    this.assertCanManageInbox();
    const viewer = resolveInboxViewer();
    const conversation = await this.conversations.findOne(id);
    if (conversation.customer) throw new VendixHttpException(ErrorCodes.CRM_INBOX_006);

    const contacts = conversationContacts(conversation);
    const data = this.withContacts(dto, contacts);
    const release = await this.lockCreation(viewer.store_id, id);
    try {
      const matches = await this.links.findMatches(
        viewer.store_id,
        [
          ...contacts,
          typedPhoneIdentifier(data.phone),
          data.email?.trim() ? { kind: 'email' as const, value: data.email } : null,
          data.whatsapp_username
            ? { kind: 'whatsapp_username' as const, value: data.whatsapp_username }
            : null,
        ].filter((item): item is ContactIdentifier => item !== null),
      );
      if (matches.length) {
        throw new VendixHttpException(ErrorCodes.CRM_INBOX_007, undefined, { matches });
      }
      const customerId = await this.createCustomer(viewer.store_id, data);
      return await this.linkAndAudit(viewer, id, customerId, 'crm_inbox_customer_create');
    } finally {
      await release();
    }
  }

  /** The number, email or user the customer writes from is kept even if not typed. */
  private withContacts(
    dto: CreateCustomerDto,
    contacts: ContactIdentifier[],
  ): CreateCustomerDto {
    const data = { ...dto };
    for (const { kind, value } of contacts) {
      if (kind === 'phone' && !data.phone?.trim()) data.phone = value;
      if (kind === 'email' && !data.email?.trim()) data.email = value;
      if (kind === 'whatsapp_username' && !data.whatsapp_username) {
        data.whatsapp_username = value;
      }
    }
    return data;
  }

  /**
   * `CustomersService.create` refuses an email or document already used in the
   * ORGANIZATION. A customer of this store is offered to link; one of another
   * store is only mentioned, without any of their data.
   */
  private async createCustomer(storeId: number, dto: CreateCustomerDto): Promise<number> {
    try {
      return (await this.customers.create(storeId, dto)).id;
    } catch (error) {
      if (
        !(error instanceof VendixHttpException) ||
        error.errorCode !== ErrorCodes.SYS_CONFLICT_001.code
      ) {
        throw error;
      }
      const response = error.getResponse() as {
        details?: { existing_customer_id?: number };
      };
      const existingId = response.details?.existing_customer_id;
      const existing = existingId
        ? await this.links.findCustomer(storeId, existingId)
        : null;
      if (!existing) throw new VendixHttpException(ErrorCodes.CRM_INBOX_008);
      throw new VendixHttpException(ErrorCodes.CRM_INBOX_007, undefined, {
        matches: [existing],
      });
    }
  }

  private async linkAndAudit(
    viewer: InboxViewer,
    id: number,
    customerId: number,
    reason: 'crm_inbox_customer_link' | 'crm_inbox_customer_create',
  ): Promise<ConversationView> {
    await this.links.linkTo(viewer.store_id, id, customerId);
    const conversation = await this.conversations.findOne(id);
    // The listener of `customer.created` may have linked it first: same
    // customer. Anything else means somebody chose another one meanwhile.
    if (conversation.customer?.id !== customerId) {
      throw new VendixHttpException(ErrorCodes.CRM_INBOX_006);
    }
    await this.audit.log({
      userId: viewer.user_id,
      storeId: viewer.store_id,
      action: 'UPDATE',
      resource: 'crm_conversations',
      resourceId: id,
      oldValues: { customer_id: null },
      newValues: { customer_id: customerId },
      metadata: { reason },
    });
    return conversation;
  }

  /**
   * The guard already asks for `store:customers:create`; `@Permissions` with
   * two names means «any of them», so the second one is checked here.
   */
  private assertCanManageInbox(): void {
    const context = RequestContextService.getContext();
    if (
      context?.is_owner ||
      context?.is_super_admin ||
      context?.permissions?.includes(INBOX_MANAGE_PERMISSION)
    ) {
      return;
    }
    throw new VendixHttpException(ErrorCodes.SYS_FORBIDDEN_001);
  }

  /**
   * One creation at a time per conversation, so a double click never leaves
   * two customers. Without Redis it goes on: the duplicate check still runs.
   */
  private async lockCreation(storeId: number, id: number): Promise<() => Promise<void>> {
    const key = `crm:inbox:create-customer:${storeId}:${id}`;
    let claimed: string | null;
    try {
      claimed = await this.redis.set(key, '1', 'EX', CREATE_LOCK_SECONDS, 'NX');
    } catch (error) {
      this.logger.warn(`Creating a customer without its lock ${key}: ${(error as Error)?.message}`);
      return () => Promise.resolve();
    }
    if (!claimed) throw new VendixHttpException(ErrorCodes.CRM_INBOX_009);
    return async () => {
      await this.redis.del(key).catch(() => undefined);
    };
  }
}
