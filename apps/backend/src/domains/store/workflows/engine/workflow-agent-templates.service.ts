import { Injectable } from '@nestjs/common';
import { advertisingWaitsUntil } from '../../../../messaging/advertising-window';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { optedOutWhileWaiting } from '../../customers/crm/contact-link/link-conversation';
import {
  InboxTemplateField,
  cleanTemplateValue,
  inboxTemplateBlocker,
  inboxTemplateFields,
} from '../../customers/crm/conversations/crm-inbox-template-fields';
import { WhatsappTemplatesService } from '../../customers/crm/templates/whatsapp-templates.service';
import {
  WaTemplateDesign,
  fromWaTemplateComponents,
  renderWaTemplateText,
} from '../../customers/crm/templates/whatsapp-templates';
import {
  TemplateTokenResolver,
  readTemplateToken,
} from '../../template-flows/template-token-resolver.service';

/** Templates the AI reads in one turn. */
const MAX_TEMPLATES = 15;

/** One variable of a template: `value` is what the store already knows. */
export interface AgentTemplateField extends Pick<InboxTemplateField, 'key' | 'label' | 'example'> {
  value: string;
}

/** An approved template the AI of a chat may answer with. */
export interface AgentTemplate {
  name: string;
  language: string;
  design: WaTemplateDesign;
  fields: AgentTemplateField[];
}

interface ChatContact {
  customer_id: number | null;
  contact_name: string | null;
  contact_address: string | null;
}

/** Values of the header, body and carousel card body variables of one template. */
export interface TemplateTextValues {
  header?: string;
  body?: readonly string[];
  cards?: readonly (readonly string[])[];
}

/**
 * Header, body, carousel cards, footer and button texts, in the order the customer reads them.
 * A variable without a value stays as `{{n}}`.
 */
export function templateText(design: WaTemplateDesign, values: TemplateTextValues = {}): string {
  const header = renderWaTemplateText(design.header?.text ?? '', [values.header ?? '']);
  const body = renderWaTemplateText(design.body?.text ?? '', [...(values.body ?? [])]);
  const cards = (design.carousel?.cards ?? []).map(
    (card, i) => `Tarjeta ${i + 1}: ${renderWaTemplateText(card.body?.text ?? '', [...(values.cards?.[i] ?? [])])}`,
  );
  const buttons = design.buttons.map((button) => `[${(button as { text?: string }).text ?? 'Botón'}]`).join(' ');
  return [header, body, ...cards, design.footer?.text, buttons].filter(Boolean).join('\n');
}

/** Values of the turn: what the AI wrote over what the store knows. */
export function templateParameters(
  template: AgentTemplate,
  written: Readonly<Record<string, unknown>>,
): Array<{ key: string; value: string }> {
  return template.fields
    .map(({ key, value }) => ({ key, value: cleanTemplateValue(written[key] ?? '') || value }))
    .filter(({ value }) => value !== '');
}

/** The text the customer would read with those values. */
export function filledTemplateText(
  template: AgentTemplate,
  parameters: ReadonlyArray<{ key: string; value: string }>,
): string {
  const values = new Map(parameters.map(({ key, value }) => [key, value]));
  const body = template.fields
    .filter(({ key }) => key.startsWith('body.'))
    .map(({ key }) => values.get(key) ?? '');
  const cards = (template.design.carousel?.cards ?? []).map((_card, cardIndex) =>
    template.fields
      .filter(({ key }) => key.startsWith(`card.${cardIndex}.body.`))
      .map(({ key }) => values.get(key) ?? ''),
  );
  return templateText(template.design, { header: values.get('header'), body, ...(cards.length ? { cards } : {}) });
}

/** What was sent in a template already in the chat (`crm_messages.template_variables`). */
export function sentTemplateValues(stored: unknown): TemplateTextValues {
  if (Array.isArray(stored)) return { body: stored.map(String) };
  if (typeof stored !== 'object' || stored === null) return {};
  const value = stored as { variables?: unknown; header_text?: unknown; carousel?: unknown };
  const cards = Array.isArray(value.carousel)
    ? value.carousel.map((card) =>
        card && typeof card === 'object' && Array.isArray((card as { body?: unknown }).body)
          ? (card as { body: unknown[] }).body.map(String)
          : [],
      )
    : undefined;
  return {
    ...(typeof value.header_text === 'string' && { header: value.header_text }),
    ...(Array.isArray(value.variables) && { body: value.variables.map(String) }),
    ...(cards && cards.length > 0 && { cards }),
  };
}

/**
 * QUI-1547 · Approved templates «Responder con IA» may answer with: the same
 * ones the inbox offers (approved, active, connected channel, something Vendix
 * can send), each with the variables the store already knows. Advertising ones
 * are left out while the law does not let them out, and for a customer that
 * asked not to receive any: the answer would not arrive.
 */
@Injectable()
export class WorkflowAgentTemplatesService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly templates: WhatsappTemplatesService,
    private readonly tokens: TemplateTokenResolver,
  ) {}

  /** The ones named in the owner's rules go first. Without a chat (a test of the step) no variable is known. */
  async list(storeId: number, conversationId: number | null, rules = ''): Promise<AgentTemplate[]> {
    const { rows } = await this.templates.listSendable();
    const sendable = rows.filter((row) => !inboxTemplateBlocker(row.components, row.header_media));
    if (!sendable.length) return [];
    const chat = conversationId
      ? ((await this.prisma.crm_conversations.findFirst({
          where: { id: conversationId, store_id: storeId },
          select: { customer_id: true, contact_name: true, contact_address: true },
        })) as ChatContact | null)
      : null;
    const advertising =
      !advertisingWaitsUntil() &&
      !(chat && conversationId ? await this.optedOut(storeId, conversationId, chat) : false);
    const allowed = sendable.filter(
      ({ template }) => advertising || String(template.category).toUpperCase() !== 'MARKETING',
    );
    if (!allowed.length) return [];
    const known = await this.knownData(storeId, chat);
    const words = new Set(rules.toLowerCase().match(/[a-z0-9_]+/g));
    const named = (name: string) => (words.has(name.toLowerCase()) ? 0 : 1);
    return [...allowed]
      .sort((a, b) => named(a.template.name) - named(b.template.name))
      .slice(0, MAX_TEMPLATES)
      .map(({ template, components, variable_bindings }) => ({
        name: template.name,
        language: template.language,
        design: fromWaTemplateComponents(
          { name: template.name, language: template.language, category: template.category },
          components,
        ),
        fields: inboxTemplateFields(components, variable_bindings).map((field) => ({
          key: field.key,
          label: field.label,
          example: field.example,
          value: field.fixed ? field.example : cleanTemplateValue(field.token && known(field.token)),
        })),
      }));
  }

  /** Design of the templates already sent in a chat, by `name|language`. */
  async designsOf(names: readonly string[]): Promise<Map<string, WaTemplateDesign>> {
    if (!names.length) return new Map();
    const rows = (await this.prisma.crm_message_templates.findMany({
      where: { name: { in: [...new Set(names)] } },
      select: { name: true, language: true, category: true, components: true },
    })) as Array<{ name: string; language: string; category: string; components: unknown }>;
    return new Map(
      rows.map((row) => [
        `${row.name}|${row.language}`,
        fromWaTemplateComponents(row, row.components),
      ]),
    );
  }

  private async optedOut(storeId: number, conversationId: number, chat: ChatContact): Promise<boolean> {
    if (chat.customer_id) {
      const row = await this.prisma.store_users.findFirst({
        where: { store_id: storeId, user_id: chat.customer_id },
        select: { whatsapp_consent: true },
      });
      if (row?.whatsapp_consent === 'opted_out') return true;
    }
    if (!this.prisma.crm_messages?.findMany) return false;
    return optedOutWhileWaiting(this.prisma as never, {
      store_id: storeId,
      conversation_id: conversationId,
      address: chat.contact_address ?? '',
      customer_ids: [chat.customer_id],
      since: new Date(0),
    });
  }

  /** Data of the customer and the store; the WhatsApp profile when nobody is linked. */
  private async knownData(
    storeId: number,
    chat: ChatContact | null,
  ): Promise<(token: string) => string> {
    const data = await this.tokens.resolve(storeId, { customer_id: chat?.customer_id ?? null });
    const profile = chat?.customer_id ? '' : cleanTemplateValue(chat?.contact_name);
    const contact: Record<string, string> = {
      'customer.first_name': profile.split(' ')[0],
      'customer.full_name': profile,
      'customer.phone': /^\+?\d{8,15}$/.test(chat?.contact_address ?? '') ? chat!.contact_address! : '',
    };
    return (token) => String(readTemplateToken(data, token) || contact[token] || '');
  }
}
