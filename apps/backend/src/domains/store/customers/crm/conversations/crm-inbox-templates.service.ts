import { Injectable } from '@nestjs/common';
import { resolveCrmViewer } from '../shared/crm-access';
import { ErrorCodes } from '../../../../../common/errors';
import { advertisingWaitsUntil } from '../../../../../messaging/advertising-window';
import {
  TemplateTokenResolver,
  readTemplateToken,
} from '../../../template-flows/template-token-resolver.service';
import { WhatsappTemplatesService } from '../templates/whatsapp-templates.service';
import { CrmConversationsService } from './crm-conversations.service';
import { cleanTemplateValue, inboxTemplateBlocker, inboxTemplateFields } from './crm-inbox-template-fields';

type InboxConversation = Awaited<ReturnType<CrmConversationsService['findOne']>>;

/**
 * QUI-1337 · Templates an agent can send in a conversation: approved and active
 * in the connected channel, each with its variables already filled with what
 * the store knows of that customer. Reading goes through the inbox service, so
 * a seller only gets them for a conversation they can see.
 */
@Injectable()
export class CrmInboxTemplatesService {
  constructor(
    private readonly conversations: CrmConversationsService,
    private readonly templates: WhatsappTemplatesService,
    private readonly tokens: TemplateTokenResolver,
  ) {}

  async list(conversationId: number) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_INBOX_001);
    const conversation = await this.conversations.findOne(conversationId);
    const { connected, rows } = await this.templates.listSendable();
    const sendable = rows.filter((row) => !inboxTemplateBlocker(row.components, row.header_media));
    const known = sendable.length
      ? await this.knownData(viewer.store_id, conversation)
      : () => '';

    return {
      connected,
      /** Approved ones that use something Vendix cannot send. */
      hidden_count: rows.length - sendable.length,
      /** When a MARKETING one sent now goes out, by the legal hours; `null` = at once (QUI-1495). */
      advertising_waits_until: advertisingWaitsUntil(),
      templates: sendable.map(({ template, components, variable_bindings }) => ({
        id: template.id,
        name: template.name,
        language: template.language,
        category: template.category,
        design: template.design,
        fields: inboxTemplateFields(components, variable_bindings).map((field) => ({
          key: field.key,
          label: field.label,
          example: field.example,
          value: field.fixed ? field.example : cleanTemplateValue(field.token && known(field.token)),
        })),
      })),
    };
  }

  /** Data of the customer and the store; the WhatsApp profile when nobody is linked. */
  private async knownData(
    storeId: number,
    conversation: InboxConversation,
  ): Promise<(token: string) => string> {
    const data = await this.tokens.resolve(storeId, {
      customer_id: conversation.customer?.id ?? null,
    });
    const profile = conversation.customer ? '' : profileName(conversation.contact_name);
    const contact: Record<string, string> = {
      'customer.first_name': profile.split(' ')[0],
      'customer.full_name': profile,
      'customer.phone': conversation.contact_hidden_phone ? '' : conversation.contact_address,
    };
    return (token) => String(readTemplateToken(data, token) || contact[token] || '');
  }
}

/** WhatsApp profile name without emojis; `''` when it has no letters. */
function profileName(raw: string | null | undefined): string {
  const name = cleanTemplateValue(String(raw ?? '').replace(/[^\p{L}\p{M}\p{N}\s.'’-]/gu, ' '));
  return /\p{L}/u.test(name) ? name : '';
}
