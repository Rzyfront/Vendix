import type { AddressPayload } from '../../../../../../shared/components';
import type { CustomerAddressPayload } from '../../services/customers.service';
import type {
  BadgeVariant,
  StickyHeaderTab,
} from '../../../../../../shared/components';
import type {
  FilterConfig,
  FilterValues,
} from '../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import { customerDisplayName } from '../../../../../../shared/utils/customer-display-name.util';
import { whatsappUsernameLabel } from '../../../../../../shared/utils/whatsapp-username.util';
import type { CreateCustomerRequest } from '../../models/customer.model';
import {
  CrmAgentStateView,
  CrmAiFilter,
  CrmChannel,
  CrmConversation,
  CrmConversationsQuery,
  CrmConversationStatus,
  CrmEmailListItem,
  CrmEmailOrigin,
  CrmEmailsQuery,
  CrmEmailStatusFilter,
  CrmMessage,
  CrmMessageStatus,
  CrmPerson,
  DateFilterPreset,
  InboxAdvancedFilters,
  InboxFilter,
  SentEmailsFilters,
} from './crm-inbox.interface';
import { panelHour } from '../../../../../../shared/utils/panel-reading.util';

export const CHANNEL_META: Record<CrmChannel, { label: string; icon: string }> = {
  whatsapp: { label: 'WhatsApp', icon: 'message-circle' },
  sms: { label: 'SMS', icon: 'smartphone' },
  email: { label: 'Correo', icon: 'mail' },
};

/**
 * Epoch ms when the «IA en silencio» of an active chat ends, or null when it
 * is not silenced at `now` (H16, review r1: the chip re-renders at that time).
 */
export function agentSilenceEndsAt(
  state: CrmAgentStateView | null | undefined,
  now: number = Date.now(),
): number | null {
  if (!state || state.status !== 'active' || !state.silenced_until) return null;
  const until = Date.parse(state.silenced_until);
  return !Number.isNaN(until) && until > now ? until : null;
}

/** HH:MM in the browser's local time, 24 h (es-CO), e.g. «14:05». */
export function clockLabel(epochMs: number): string {
  return new Date(epochMs).toLocaleTimeString('es-CO', panelHour({
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }));
}

/** QUI-1215 · Chip of the AI state of a chat; null when no AI attends it. */
export function agentChip(
  state: CrmAgentStateView | null | undefined,
  now: number = Date.now(),
): { label: string; variant: BadgeVariant; icon: string } | null {
  if (!state) return null;
  if (state.status === 'handed_off') {
    return { label: 'Pasó a una persona', variant: 'info', icon: 'user' };
  }
  if (state.status === 'paused') {
    return { label: 'IA en pausa', variant: 'warning', icon: 'pause' };
  }
  const silenceEndsAt = agentSilenceEndsAt(state, now);
  if (silenceEndsAt !== null) {
    return {
      label: `IA en silencio hasta ${clockLabel(silenceEndsAt)}`,
      variant: 'neutral',
      icon: 'bell-off',
    };
  }
  return { label: 'IA activa', variant: 'success', icon: 'bot' };
}

export const CONVERSATION_STATUS_META: Record<
  CrmConversationStatus,
  { label: string; variant: BadgeVariant }
> = {
  open: { label: 'Abierta', variant: 'success' },
  pending: { label: 'Pendiente', variant: 'warning' },
  snoozed: { label: 'Pospuesta', variant: 'info' },
  closed: { label: 'Cerrada', variant: 'neutral' },
};

export const MESSAGE_STATUS_META: Record<
  CrmMessageStatus,
  { label: string; icon: string }
> = {
  queued: { label: 'En cola', icon: 'clock' },
  sending: { label: 'En cola', icon: 'clock' },
  sent: { label: 'Enviado', icon: 'check' },
  delivered: { label: 'Entregado', icon: 'check-check' },
  read: { label: 'Leído', icon: 'check-check' },
  bounced: { label: 'Rebotado', icon: 'alert-triangle' },
  failed: { label: 'No se entregó', icon: 'circle-alert' },
  received: { label: 'Recibido', icon: 'check' },
};

// ─── QUI-1198 · Emails ─────────────────────────────────────────────────────

export const EMAIL_ORIGIN_META: Record<
  CrmEmailOrigin,
  { label: string; icon: string }
> = {
  notification: { label: 'Notificación', icon: 'bell' },
  direct: { label: 'Mensaje directo', icon: 'user' },
  campaign: { label: 'Campaña', icon: 'megaphone' },
  flow: { label: 'Flujo', icon: 'zap' },
  resend: { label: 'Reenvío', icon: 'repeat' },
};

export type EmailStatusTone = 'neutral' | 'info' | 'success' | 'error';

/** Delivery state of an email: «Leído» reads «Abierto» for emails. */
export const EMAIL_STATUS_META: Record<
  CrmMessageStatus,
  { label: string; icon: string; tone: EmailStatusTone }
> = {
  queued: { label: 'En cola', icon: 'clock', tone: 'neutral' },
  sending: { label: 'En cola', icon: 'clock', tone: 'neutral' },
  sent: { label: 'Enviado', icon: 'check', tone: 'info' },
  delivered: { label: 'Entregado', icon: 'check-check', tone: 'success' },
  read: { label: 'Abierto', icon: 'eye', tone: 'success' },
  bounced: { label: 'Rebotado', icon: 'alert-triangle', tone: 'error' },
  failed: { label: 'Fallido', icon: 'alert-triangle', tone: 'error' },
  received: { label: 'Recibido', icon: 'mail', tone: 'neutral' },
};

/** Classes of the status chip by tone (theme tokens only). */
export const EMAIL_STATUS_TONE_CLASS: Record<EmailStatusTone, string> = {
  neutral: 'border-border text-text-secondary',
  info: 'border-primary/25 text-primary',
  success: 'border-success/25 text-success',
  error: 'border-error/25 text-error',
};

export function emailStatusMeta(status: CrmMessageStatus): {
  label: string;
  icon: string;
  tone: EmailStatusTone;
} {
  return EMAIL_STATUS_META[status] ?? { label: status, icon: 'clock', tone: 'neutral' };
}

/** «Campaña · Black Friday», «Notificación»; empty when the origin is unknown. */
export function emailOriginLabel(
  origin: CrmEmailOrigin | null | undefined,
  name?: string | null,
): string {
  if (!origin) return '';
  const label = EMAIL_ORIGIN_META[origin]?.label ?? origin;
  const detail = name?.trim();
  return detail ? `${label} · ${detail}` : label;
}

/**
 * «Plantilla: factura» when the store template is known; otherwise the fixed
 * notice it was (QUI-1198 r1 H4), «Aviso: Factura electrónica». Empty when
 * there is neither (direct messages and campaigns say it in their origin).
 */
export function emailTemplateLabel(
  templateKey: string | null | undefined,
  noticeLabel: string | null | undefined,
): string {
  const template = templateKey?.trim();
  const notice = noticeLabel?.trim();
  // A technical key (`order_confirmation`, the event of a template without a
  // name) never reaches the advisor when the fixed notice has a name (r4 H5).
  if (template && !(notice && TECHNICAL_KEY.test(template))) {
    return `Plantilla: ${template}`;
  }
  if (notice) return `Aviso: ${notice}`;
  return template ? `Plantilla: ${template}` : '';
}

/** `snake_case` identifiers, as stored for templates without a visible name. */
const TECHNICAL_KEY = /^[a-z0-9]+(?:_[a-z0-9]+)+$/;

export function isFailedEmail(status: CrmMessageStatus): boolean {
  return status === 'failed' || status === 'bounced';
}

/** Events of the email history (`crm_message_events.event_type`). */
const EMAIL_EVENT_LABELS: Record<string, string> = {
  queued: 'En cola',
  sent: 'Enviado',
  delivered: 'Entregado',
  bounced: 'Rebotado',
  failed: 'Falló el envío',
  complained: 'Marcado como correo no deseado',
  opened: 'Abierto',
  resent: 'Reenviado',
};

export function emailEventLabel(type: string): string {
  return EMAIL_EVENT_LABELS[type] ?? type;
}

/** Why «Reenviar» is unavailable, in plain language. */
export const RESEND_BLOCK_TEXT: Record<string, string> = {
  protected:
    'Este correo tiene información privada (códigos o enlaces de acceso): no se guarda su contenido ni se puede reenviar.',
  content_unavailable:
    'El contenido de este correo no quedó guardado, así que no se puede reenviar.',
  attachment_unavailable:
    'Uno de los adjuntos no quedó guardado, así que no se puede reenviar.',
  invalid_address: 'La dirección de este correo no es válida para reenviarlo.',
  bounced_permanent:
    'Esta dirección no existe o rechaza los correos. Pide al cliente otra dirección antes de volver a escribirle.',
  complained:
    'El cliente marcó un correo de la tienda como no deseado, así que no se le reenvía.',
  in_progress: 'Este correo todavía se está enviando. Podrás reenviarlo cuando termine.',
};

export const EMAIL_ORIGIN_OPTIONS: { label: string; value: CrmEmailOrigin }[] = (
  Object.keys(EMAIL_ORIGIN_META) as CrmEmailOrigin[]
).map((origin) => ({ label: EMAIL_ORIGIN_META[origin].label, value: origin }));

export const EMAIL_STATUS_FILTER_OPTIONS: {
  label: string;
  value: CrmEmailStatusFilter;
}[] = [
  { label: 'Fallidos o rebotados', value: 'failed_or_bounced' },
  { label: 'En cola', value: 'queued' },
  { label: 'Enviados', value: 'sent' },
  { label: 'Entregados', value: 'delivered' },
  // «Abierto» only exists for campaigns (their pixel): SES open tracking would
  // rewrite the HTML the customer receives (plan S6.5, D7).
  { label: 'Abiertos (campañas)', value: 'read' },
  { label: 'Rebotados', value: 'bounced' },
  { label: 'Fallidos', value: 'failed' },
];

/** 1.2 MB, 340 KB, 12 B; empty when unknown. */
export function formatBytes(size: number | null | undefined): string {
  if (size === null || size === undefined || !Number.isFinite(size) || size < 0) {
    return '';
  }
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1).replace('.0', '')} MB`;
}

/**
 * Follows a signed download URL. The server signs it with
 * `Content-Disposition: attachment`, so the browser downloads the file and
 * stays on the page.
 */
export function followDownloadUrl(url: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.rel = 'noopener';
  link.click();
}

export function personName(person: CrmPerson | null | undefined): string {
  if (!person) return '';
  return [person.first_name, person.last_name].filter(Boolean).join(' ').trim();
}

/** Customer name, or the contact address when the sender is not linked yet. */
export function conversationTitle(conversation: CrmConversation): string {
  return customerDisplayName(conversation.customer, '') || contactLabel(conversation);
}

/** Number, email or, when WhatsApp hides the number, «@usuario» (QUI-1257). */
export function contactLabel(conversation: CrmConversation): string {
  if (!conversation.contact_hidden_phone) return conversation.contact_address;
  return (
    whatsappUsernameLabel(conversation.contact_username) ||
    conversation.contact_name?.trim() ||
    'Contacto de WhatsApp'
  );
}

export type ContactNoun = 'número' | 'correo' | 'usuario de WhatsApp';

/** How the contact of a conversation is called in the copy. */
export function contactNoun(
  conversation: Pick<CrmConversation, 'channel' | 'contact_hidden_phone'>,
): ContactNoun {
  if (conversation.channel === 'email') return 'correo';
  return conversation.contact_hidden_phone ? 'usuario de WhatsApp' : 'número';
}

/** Emojis and their joiners, which WhatsApp profile names often carry. */
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{1F1E6}-\u{1F1FF}\u{200D}\u{20E3}\u{FE0F}]/gu;

/**
 * Name of the WhatsApp profile → first and last name. One word is only the
 * first name; with four or more, two are names («Ana María Ruiz Díaz»).
 */
export function splitProfileName(
  profile: string | null | undefined,
): { first_name?: string; last_name?: string } {
  const words = (profile ?? '').replace(EMOJI, ' ').trim().split(/\s+/).filter(Boolean);
  if (!words.some((word) => /\p{L}/u.test(word))) return {};
  const names = words.length > 3 ? 2 : 1;
  const last = words.slice(names).join(' ');
  return {
    first_name: words.slice(0, names).join(' '),
    ...(last ? { last_name: last } : {}),
  };
}

/** QUI-1256 · What «Crear cliente» already knows about who is writing. */
export function contactPrefill(
  conversation: CrmConversation,
): Partial<CreateCustomerRequest> {
  const username = conversation.contact_username;
  return {
    ...(conversation.channel === 'email'
      ? { email: conversation.contact_address }
      : conversation.contact_hidden_phone
        ? {}
        : { phone: conversation.contact_address }),
    ...(username ? { whatsapp_username: username } : {}),
    ...splitProfileName(conversation.contact_name),
  };
}

/** Address typed next to a new customer, as the address book saves it. */
export function newCustomerAddress(
  customerId: number,
  address: AddressPayload,
): CustomerAddressPayload {
  return {
    address_line_1: address.address_line1 ?? '',
    address_line_2: address.address_line2 ?? undefined,
    city: address.city ?? '',
    state: address.state_province ?? '',
    country: address.country_code ?? '',
    postal_code: address.postal_code ?? undefined,
    type: 'shipping',
    is_primary: true,
    customer_id: customerId,
    latitude: address.latitude != null ? String(address.latitude) : undefined,
    longitude: address.longitude != null ? String(address.longitude) : undefined,
    municipality_code: address.municipality_code || undefined,
  };
}

export function initials(text: string): string {
  const parts = text.replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/);
  const value = (parts[0]?.[0] ?? '') + (parts[1]?.[0] ?? '');
  return value.toUpperCase() || '#';
}

function dayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/** Day separator label in the browser's local time: Hoy, Ayer or the date. */
export function dayLabel(iso: string, now = new Date()): string {
  const date = new Date(iso);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (dayKey(date) === dayKey(now)) return 'Hoy';
  if (dayKey(date) === dayKey(yesterday)) return 'Ayer';
  return date.toLocaleDateString('es-CO', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
  });
}

export function timeLabel(iso: string | null): string {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString('es-CO', panelHour({
    hour: 'numeric',
    minute: '2-digit',
  }));
}

/** List timestamp: time today, short date otherwise. */
export function listTimeLabel(iso: string | null, now = new Date()): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (dayKey(date) === dayKey(now)) return timeLabel(iso);
  return date.toLocaleDateString('es-CO', { day: 'numeric', month: 'short' });
}

export interface MessageDayGroup {
  key: string;
  label: string;
  messages: CrmMessage[];
}

/** Messages in chronological order, grouped by local day. */
export function groupByDay(
  messages: CrmMessage[],
  now = new Date(),
): MessageDayGroup[] {
  const groups: MessageDayGroup[] = [];
  for (const message of messages) {
    const key = dayKey(new Date(message.created_at));
    const last = groups[groups.length - 1];
    if (last?.key === key) {
      last.messages.push(message);
    } else {
      groups.push({ key, label: dayLabel(message.created_at, now), messages: [message] });
    }
  }
  return groups;
}

/** Merge by id and keep ascending order (oldest first). */
export function mergeMessages(
  current: CrmMessage[],
  incoming: CrmMessage[],
): CrmMessage[] {
  const byId = new Map<number, CrmMessage>();
  for (const message of current) byId.set(message.id, message);
  for (const message of incoming) byId.set(message.id, message);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

/** Id for `client_request_id`: 8-64 letters, digits, `-` or `_`. */
export function newClientRequestId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * List query for a tab, the search box and the advanced filters; a blank
 * search sends no `q` and unset filters send nothing. Email filters (origin,
 * delivery, dates) only exist for emails: without a channel they pin it to
 * email, and with another channel they are left out.
 */
export function inboxQuery(
  filter: InboxFilter,
  search: string,
  advanced: InboxAdvancedFilters = {},
): CrmConversationsQuery {
  const q = searchTerm(search, INBOX_SEARCH_MAX_LENGTH);
  const query: CrmConversationsQuery = { ...tabQuery(filter), q };
  // Same rule as `toAdvancedFilters` (r8 H7): another channel wins.
  if (advanced.channel && advanced.channel !== 'email') {
    if (advanced.ai) query.ai = advanced.ai;
    query.channel = advanced.channel;
    return query;
  }
  const email = !!advanced.channel || hasEmailFilters(advanced);
  // r4 H11: the AI of the flows never attends emails, so its filter goes with them.
  if (advanced.ai && !email) query.ai = advanced.ai;
  if (email) query.channel = 'email';
  if (advanced.origin) query.origin = advanced.origin;
  if (advanced.message_status) query.message_status = advanced.message_status;
  if (advanced.date_from) query.date_from = advanced.date_from;
  if (advanced.date_to) query.date_to = advanced.date_to;
  return query;
}

function tabQuery(filter: InboxFilter): CrmConversationsQuery {
  switch (filter) {
    case 'unread':
      return { unread: true };
    case 'unassigned':
      return { assigned: 'unassigned' };
    case 'mine':
      return { assigned: 'me' };
    case 'open':
      return { status: 'open' };
    case 'closed':
      return { status: 'closed' };
    default:
      return {};
  }
}

/**
 * r8 H5: longest `q` each list accepts (`@MaxLength` of the conversations and
 * the sent-emails DTOs). A longer search, such as a pasted subject, is cut
 * instead of failing the whole list with a 400.
 */
export const INBOX_SEARCH_MAX_LENGTH = 100;
export const SENT_EMAILS_SEARCH_MAX_LENGTH = 120;

/** Trimmed search cut to `max` characters; undefined when blank. */
function searchTerm(search: string, max: number): string | undefined {
  return search.trim().slice(0, max).trim() || undefined;
}

export function hasEmailFilters(advanced: InboxAdvancedFilters): boolean {
  return Boolean(
    advanced.origin ||
      advanced.message_status ||
      advanced.date_from ||
      advanced.date_to,
  );
}

export function countAdvancedFilters(advanced: InboxAdvancedFilters): number {
  return [
    advanced.channel,
    advanced.origin,
    advanced.message_status,
    advanced.date_from || advanced.date_to,
    advanced.ai,
  ].filter(Boolean).length;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function text(value: string | string[] | null | undefined): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function day(value: string | string[] | null | undefined): string | undefined {
  const raw = text(value);
  return raw && DAY.test(raw) ? raw : undefined;
}

/** QUI-1215 · «IA» filter of the list. */
export const AI_FILTER_OPTIONS: { label: string; value: CrmAiFilter }[] = [
  { label: 'Atendidos por IA', value: 'attended' },
  { label: 'IA activa', value: 'active' },
  { label: 'IA en pausa', value: 'paused' },
  { label: 'Pasó a una persona', value: 'handed_off' },
];

/** Filter dropdown values → typed filters; unknown values are dropped. */
export function toAdvancedFilters(values: FilterValues): InboxAdvancedFilters {
  const channel = text(values['channel']);
  const origin = text(values['origin']);
  const status = text(values['message_status']);
  const filters: InboxAdvancedFilters = {};
  const ai = text(values['ai']);
  if (ai && AI_FILTER_OPTIONS.some((o) => o.value === ai)) {
    filters.ai = ai as CrmAiFilter;
  }
  if (channel && Object.prototype.hasOwnProperty.call(CHANNEL_META, channel)) {
    filters.channel = channel as CrmChannel;
  }
  if (origin && EMAIL_ORIGIN_OPTIONS.some((o) => o.value === origin)) {
    filters.origin = origin as CrmEmailOrigin;
  }
  if (status && EMAIL_STATUS_FILTER_OPTIONS.some((o) => o.value === status)) {
    filters.message_status = status as CrmEmailStatusFilter;
  }
  // A reversed range is read as the same days in order (the API rejects it).
  const [from, to] = orderDays(day(values['date_from']), day(values['date_to']));
  if (from) filters.date_from = from;
  if (to) filters.date_to = to;
  const preset = datePreset(values['date_preset']);
  if (preset && (from || to)) filters.date_preset = preset;
  // r8 H7: another channel wins over the email filters (they are disabled
  // in the dropdown then) instead of being switched to email behind the
  // user's back. Without a channel, an email filter pins it to email and the
  // dropdown shows it.
  if (filters.channel && filters.channel !== 'email') {
    delete filters.origin;
    delete filters.message_status;
    delete filters.date_from;
    delete filters.date_to;
    delete filters.date_preset;
  } else if (hasEmailFilters(filters)) {
    filters.channel = 'email';
  }
  // r4 H11: the AI of the flows never attends emails (the dropdown disables it).
  if (filters.channel === 'email') delete filters.ai;
  return filters;
}

const DATE_PRESETS: readonly DateFilterPreset[] = [
  'today',
  'yesterday',
  'day',
  'thisWeek',
  'lastWeek',
  'thisMonth',
  'lastMonth',
  'thisYear',
  'lastYear',
  'custom',
];

/** Preset of the date filter (r9 H10); unknown values are dropped. */
function datePreset(value: string | string[] | null | undefined): DateFilterPreset | undefined {
  const raw = text(value);
  return raw && (DATE_PRESETS as readonly string[]).includes(raw)
    ? (raw as DateFilterPreset)
    : undefined;
}

/** Values the dropdown shows again, preset included (r9 H10). */
export function dateFilterValues(filters: {
  date_from?: string;
  date_to?: string;
  date_preset?: DateFilterPreset;
}): { date_from: string | null; date_to: string | null; date_preset: string | null } {
  return {
    date_from: filters.date_from ?? null,
    date_to: filters.date_to ?? null,
    date_preset: filters.date_from || filters.date_to ? filters.date_preset ?? 'custom' : null,
  };
}

/**
 * Date filter of the Bandeja (r9 H10, H11): days of the store, and an empty
 * selector (not «Este Mes») while no date filter is applied.
 */
export function withStoreDateFilter(
  configs: FilterConfig[],
  timezone: string | null,
): FilterConfig[] {
  return configs.map((config) =>
    config.type === 'date-range'
      ? { ...config, presetKey: 'date_preset', timezone, emptyWhenUnset: true }
      : config,
  );
}

function orderDays(
  from: string | undefined,
  to: string | undefined,
): [string | undefined, string | undefined] {
  return from && to && from > to ? [to, from] : [from, to];
}

// ─── QUI-1198 · Sent emails view ───────────────────────────────────────────

/** The inbox and its flat list of sent emails are two tabs of one module. */
export const INBOX_ROUTE = '/admin/customers/inbox';
export const SENT_EMAILS_ROUTE = '/admin/customers/inbox/emails';

export type InboxTab = 'conversations' | 'emails';

export const INBOX_TABS: StickyHeaderTab[] = [
  { id: 'conversations', label: 'Conversaciones', icon: 'message-circle' },
  { id: 'emails', label: 'Correos enviados', shortLabel: 'Correos', icon: 'mail' },
];

/** «1 abierta», «12 abiertas»: the word that follows a figure of the header. */
export function figureLabel(value: number | string, one: string, many: string): string {
  return value === 1 ? one : many;
}

/** Badge colors of the delivery state (failures in red), as theme tokens. */
export const EMAIL_STATUS_BADGE_COLOR: Record<CrmMessageStatus, string> = {
  queued: 'var(--color-text-secondary)',
  sending: 'var(--color-text-secondary)',
  sent: 'var(--color-info)',
  delivered: 'var(--color-success)',
  read: 'var(--color-success)',
  bounced: 'var(--color-error)',
  failed: 'var(--color-error)',
  received: 'var(--color-text-secondary)',
};

/** «Ana Pérez · ana@correo.com», or the address alone without a customer. */
export function emailRecipientLabel(
  item: Pick<CrmEmailListItem, 'to_address' | 'customer'>,
): string {
  const name = personName(item.customer);
  return name ? `${name} · ${item.to_address}` : item.to_address;
}

/** Filter dropdown values → typed filters of the sent-emails view. */
export function toSentEmailFilters(values: FilterValues): SentEmailsFilters {
  const origin = text(values['origin']);
  const status = text(values['status']);
  const filters: SentEmailsFilters = {};
  if (origin && EMAIL_ORIGIN_OPTIONS.some((o) => o.value === origin)) {
    filters.origin = origin as CrmEmailOrigin;
  }
  if (status && EMAIL_STATUS_FILTER_OPTIONS.some((o) => o.value === status)) {
    filters.status = status as CrmEmailStatusFilter;
  }
  const [from, to] = orderDays(day(values['date_from']), day(values['date_to']));
  if (from) filters.date_from = from;
  if (to) filters.date_to = to;
  const preset = datePreset(values['date_preset']);
  if (preset && (from || to)) filters.date_preset = preset;
  return filters;
}

export function countSentEmailFilters(filters: SentEmailsFilters): number {
  return [
    filters.origin,
    filters.status,
    filters.date_from || filters.date_to,
  ].filter(Boolean).length;
}

/** Query of the list, counters and Excel: unset values send nothing. */
export function sentEmailsQuery(
  filters: SentEmailsFilters,
  search: string,
  customerId: number | null = null,
): CrmEmailsQuery {
  // `date_preset` is screen state (r9 H10): the API never receives it.
  const { date_preset: _preset, ...apiFilters } = filters;
  const query: CrmEmailsQuery = { ...apiFilters };
  const q = searchTerm(search, SENT_EMAILS_SEARCH_MAX_LENGTH);
  if (q) query.q = q;
  if (customerId) query.customer_id = customerId;
  return query;
}

/** Subject of a sent email, or «Sin asunto» when it was sent without one. */
export function emailSubjectLabel(subject: string | null | undefined): string {
  return subject?.trim() || 'Sin asunto';
}

/** «Ver todos» of the customer profile: the sent-emails view filtered by customer. */
export function customerSentEmailsLink(customerId: number): {
  path: string;
  queryParams: { customer: number };
} {
  return { path: SENT_EMAILS_ROUTE, queryParams: { customer: customerId } };
}

/** `customer` query param of the view (link from the customer profile). */
export function parseCustomerParam(value: string | null): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** File name of a `Content-Disposition` header; null when absent. */
export function filenameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (encoded) {
    try {
      return decodeURIComponent(encoded[1].trim()) || null;
    } catch {
      // Malformed encoding: fall back to the plain parameter.
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain ? plain[1].trim() || null : null;
}

/**
 * `https://host[:port]` or, like a CSP source with a path, an exact
 * `https://host/path` (r6 H2: Vendix's public email images); nothing that
 * could close the policy (`;`, spaces, quotes).
 */
const SAFE_ORIGIN = /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?(?:\/[a-z0-9._~/-]*)?$/i;

/**
 * r2 H11: the email HTML with a Content-Security-Policy that blocks every
 * remote resource (images, CSS, fonts) except its own inline images, so
 * opening the preview never tells an outside sender nor leaks the advisor's
 * IP. The policy goes first in `<head>` (a CSP meta only covers what follows
 * it) and never before the doctype (that would switch to quirks mode).
 */
export function withBlockedRemoteImages(html: string, inlineOrigins: string[]): string {
  const origins = inlineOrigins.filter((origin) => SAFE_ORIGIN.test(origin));
  const policy = [
    "default-src 'none'",
    ['img-src', 'data:', ...origins].join(' '),
    "style-src 'unsafe-inline'",
    'font-src data:',
  ].join('; ');
  const meta = `<meta http-equiv="Content-Security-Policy" content="${policy}">`;
  // Always at the very start (after a leading doctype, so the email keeps its
  // standards mode): searching for the email's own <head> can be fooled by a
  // `<!-- <head> -->` comment that would swallow the policy (r4 H6). The HTML
  // parser moves this leading <meta> into the implicit <head> anyway.
  return insertAfterDoctype(html, meta);
}

/**
 * r6 H7: every link of the preview opens in a new tab (`<base target>`;
 * browsers imply `noopener` for `_blank`) and without a referrer, instead of
 * loading the outside site inside the iframe, where the image policy does
 * not apply and there is no way back. Placed like the policy above.
 */
export function withLinksInNewTab(html: string): string {
  const head = '<base target="_blank"><meta name="referrer" content="no-referrer">';
  return insertAfterDoctype(html, head);
}

/**
 * r9 N7: what goes first in the email lands after its doctype, also when
 * comments or a BOM precede it. Anything before the doctype would switch the
 * preview to quirks mode and change how the email looks.
 */
const LEADING_DOCTYPE = /^(?:\s|<!--[\s\S]*?-->)*<!doctype[^>]*>/i;

export function insertAfterDoctype(html: string, value: string): string {
  const doctype = LEADING_DOCTYPE.exec(html);
  return doctype ? insertAt(html, doctype[0].length, value) : value + html;
}

function insertAt(text: string, index: number, value: string): string {
  return text.slice(0, index) + value + text.slice(index);
}

/** «La IA pasó el chat al equipo. Resumen:\n…», as the backend writes it on a handoff. */
const HANDOFF_SUMMARY = /^(La IA pasó el chat [^\n]+?)\. Resumen:\s*(\S[\s\S]*)$/;

/** QUI-1558: the handoff summary goes under its own title; any other notice is only text. */
export function systemNotice(body: string | null): { title: string | null; text: string } {
  const handoff = HANDOFF_SUMMARY.exec(body ?? '');
  return handoff ? { title: handoff[1], text: handoff[2] } : { title: null, text: body ?? '' };
}
