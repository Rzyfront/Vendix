import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import Redis from 'ioredis';
import { Observable, filter } from 'rxjs';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { REDIS_CLIENT } from '../../../../../common/redis/redis.module';
import { S3Service } from '../../../../../common/services/s3.service';
import { AuditService } from '../../../../../common/audit/audit.service';
import { isWhatsappUserId } from '../../../../../common/utils/whatsapp-username.util';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { escapeLikePattern, literalSearchLength } from '../../../../../common/utils/email.util';
import { MessagingService } from '../../../../../messaging/messaging.service';
import { advertisingWaitsUntil, isAdvertisingMessage } from '../../../../../messaging/advertising-window';
import { CrmOutboundQueue } from '../../../../../messaging/queue/crm-outbound.queue';
import { SmsSpendService } from '../../../../../messaging/spend/sms-spend.service';
import {
  CrmInboxEvent,
  CrmInboxEventsService,
} from '../../../../../messaging/events/crm-inbox-events.service';
import {
  CrmConversationsQueryDto,
  CrmMessagesQueryDto,
  SendCrmMessageDto,
  CrmTemplateDto,
} from './dto/crm-conversations.dto';
import { isActiveStoreStaff } from '../shared/crm-access';
import { CRM_CAPTIONLESS_TYPES, CRM_CAPTION_MAX_LENGTH, resolveOutboundMedia } from './crm-message-attachments';
import { resolveInboxTemplate } from './crm-inbox-template-send';
import { attendingPeople, orderMarkExpirations } from './crm-inbox-row-marks';
import { whatsappFailureText } from './whatsapp-failure-text';
import {
  emailStatusWhere,
  resolveCreatedRange,
  emailDateWhere,
  statusReasonText,
} from './crm-email-filters';
import {
  CRM_INBOX_READ_PERMISSION,
  InboxViewer,
  inboxVisibility,
  resolveInboxViewer,
} from './crm-inbox-viewer';
import { campaignSenders, type CampaignSender } from '../campaigns/campaign-senders';
import { optedOutWhileWaiting } from '../contact-link/link-conversation';
import {
  CrmAgentStateService,
  CrmAgentStateView,
} from '../agent/crm-agent-state.service';
import {
  emailAttachmentDescription,
  emailNoticeLabel,
} from '../../../../../email/outbound-log/email-notice-label';

/** QUI-1218 · Business document a message carries (payment link, quotation, order). */
export interface CrmBusinessRef {
  business_ref_type: 'payment_request' | 'quotation' | 'order' | 'booking';
  business_ref_id: number;
}

const WHATSAPP_WINDOW_MS = 24 * 60 * 60 * 1000;
const SEND_IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60;
const PREVIEW_LENGTH = 120;

/** QUI-1215 · `origin_key` of the messages the AI of a flow sends in a chat. */
export const CRM_AI_ORIGIN_KEY = 'wa_agent';

/** QUI-1215 · Who sent an automatic message of a flow (shown in the inbox). */
export interface CrmAutomaticSender {
  /** Flow name shown as the message origin. */
  origin_name: string | null;
  /** `wa_agent` (the AI of the flow) or another stable key. */
  origin_key?: string;
}

/** QUI-1524 · Name of a downloaded file that came without one. */
const MEDIA_LABELS: Record<string, string> = {
  image: 'Foto',
  sticker: 'Sticker',
  video: 'Video',
  audio: 'Audio',
  voice: 'Audio',
};
/** What the signed URLs of the chat last (the default of `S3Service.signUrl`). */
const MEDIA_URL_TTL_SECONDS = 24 * 60 * 60;

/** «pedido.xlsx», or «Foto.jpg» without a name; `bin` is how an unknown type is stored. */
function mediaDownloadName(media: Record<string, unknown>, key: string): string {
  if (typeof media.filename === 'string' && media.filename) return media.filename;
  const label = MEDIA_LABELS[String(media.type)] ?? 'Documento';
  const extension = /\.([a-z0-9]{1,5})$/i.exec(key)?.[1];
  return extension && extension !== 'bin' ? `${label}.${extension}` : label;
}

const PROVIDER_BY_CHANNEL: Record<string, string> = {
  whatsapp: 'meta_cloud',
  sms: 'sns_sms',
  email: 'ses_email',
};

const PERSON_SELECT = { id: true, first_name: true, last_name: true } as const;
/** A company only has `legal_name`: without it the inbox would show its number. */
const CUSTOMER_SELECT = { ...PERSON_SELECT, legal_name: true } as const;

const CONVERSATION_INCLUDE = {
  customer: { select: CUSTOMER_SELECT },
  assigned_user: { select: PERSON_SELECT },
  // QUI-1216: badge «Llegó por el anuncio X».
  ad: { select: { id: true, source_id: true, headline: true, source_url: true } },
} as const;

type ConversationRow = Prisma.crm_conversationsGetPayload<{
  include: typeof CONVERSATION_INCLUDE;
}>;

/**
 * Attachments go out without their S3 key (they are downloaded through signed
 * URLs); the key is read only to say whether the file can be downloaded.
 */
const MESSAGE_INCLUDE = {
  sent_by: { select: PERSON_SELECT },
  campaign: { select: { id: true, name: true, scheduled_at: true, created_by_user_id: true } },
  attachments: {
    select: {
      id: true,
      filename: true,
      content_type: true,
      size_bytes: true,
      content_id: true,
      s3_key: true,
      description: true,
    },
    orderBy: { id: 'asc' },
  },
} satisfies Prisma.crm_messagesInclude;

type MessageRow = Prisma.crm_messagesGetPayload<{
  include: typeof MESSAGE_INCLUDE;
}>;

/**
 * Store inbox (PLAN-CRM §4.3).
 *
 * Every query goes through `StorePrismaService`, which adds the store of the
 * request to the `where`, so a conversation of another store is simply not
 * found. On top of that, a user without `store:crm_inbox:assign` (seller,
 * cashier) only sees the conversations assigned to them (DECISIONES §6).
 * Both cases answer the same 404: the API never reveals that a hidden
 * conversation exists.
 *
 * Sending never talks to a provider: it stores the row as `queued` and hands
 * its id to the `crm-outbound` queue of the messaging layer.
 */
/** Shorter texts only search names and addresses, not inside the emails. */
const EMAIL_SEARCH_MIN_LENGTH = 3;

@Injectable()
export class CrmConversationsService {
  private readonly logger = new Logger(CrmConversationsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly messaging: MessagingService,
    private readonly outbound: CrmOutboundQueue,
    private readonly events: CrmInboxEventsService,
    private readonly s3: S3Service,
    private readonly audit: AuditService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly smsSpend: SmsSpendService,
    // QUI-1215: optional so the inbox specs that wire the service by hand keep working.
    @Optional() private readonly agentState?: CrmAgentStateService,
  ) {}

  async list(query: CrmConversationsQueryDto) {
    const viewer = this.viewer();
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where = await this.listWhere(viewer, query);

    const [total, rows] = await Promise.all([
      this.prisma.crm_conversations.count({ where }),
      this.prisma.crm_conversations.findMany({
        where,
        include: CONVERSATION_INCLUDE,
        orderBy: [
          { last_message_at: { sort: 'desc', nulls: 'last' } },
          { id: 'desc' },
        ],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const previews = await Promise.all(
      rows.map((row) => this.lastMessage(row.id)),
    );
    const ids = rows.map((row) => row.id);
    const openWindows = rows.flatMap(({ id, channel, last_inbound_at }) =>
      channel === 'whatsapp' && last_inbound_at && this.messaging.isWindowOpen(last_inbound_at)
        ? [{ id, last_inbound_at }]
        : [],
    );
    const [agents, pending, attending, ordered] = await Promise.all([
      this.agentStates(viewer.store_id, rows),
      this.pendingActions(viewer.store_id, ids),
      attendingPeople(this.prisma, ids),
      orderMarkExpirations(this.prisma, openWindows),
    ]);
    const data = rows.map((row, index) => ({
      ...this.toConversation(row),
      agent_state: agents.get(row.id) ?? null,
      pending_actions: pending.get(row.id) ?? 0,
      last_message_preview: previews[index],
      attending_user: attending.get(row.id) ?? null,
      order_mark_expires_at: ordered.get(row.id) ?? null,
    }));
    return { data, total, page, limit };
  }

  async stats() {
    const viewer = this.viewer();
    const visible = this.visibility(viewer);
    const active = { ...visible, status: { not: 'closed' as const } };
    const [open, unassigned, mine, unread] = await Promise.all([
      this.prisma.crm_conversations.count({
        where: { ...visible, status: 'open' },
      }),
      viewer.can_see_all
        ? this.prisma.crm_conversations.count({
            where: { ...active, assigned_user_id: null },
          })
        : Promise.resolve(0),
      this.prisma.crm_conversations.count({
        where: { ...active, assigned_user_id: viewer.user_id },
      }),
      this.prisma.crm_conversations.count({
        where: { ...active, unread_count: { gt: 0 } },
      }),
    ]);
    return { open, unassigned, mine, unread };
  }

  async findOne(id: number) {
    const viewer = this.viewer();
    const row = await this.findVisible(viewer, id);
    const [agents, pending] = await Promise.all([
      this.agentStates(viewer.store_id, [row]),
      this.pendingActions(viewer.store_id, [row.id]),
    ]);
    return {
      ...this.toConversation(row),
      agent_state: agents.get(row.id) ?? null,
      pending_actions: pending.get(row.id) ?? 0,
    };
  }

  /**
   * QUI-1215 · A person stops the AI of the flows in this chat (R10): it does
   * not answer until someone resumes it.
   */
  async pauseAgent(id: number): Promise<CrmAgentStateView> {
    const viewer = this.viewer();
    this.assertWhatsapp(await this.findVisible(viewer, id));
    return this.requireAgent().pause(viewer.store_id, id, {
      reason: 'manual',
      userId: viewer.user_id,
    });
  }

  /**
   * QUI-1215 · A person gives the chat back to the AI: active again, without
   * silence, and the reply counter starts over (P3 A).
   */
  async resumeAgent(id: number): Promise<CrmAgentStateView> {
    const viewer = this.viewer();
    this.assertWhatsapp(await this.findVisible(viewer, id));
    return this.requireAgent().resume(viewer.store_id, id, viewer.user_id);
  }

  /** QUI-1215 · State of the AI in the chat (default active, never touched). */
  async agentStateOf(id: number): Promise<CrmAgentStateView> {
    const viewer = this.viewer();
    await this.findVisible(viewer, id);
    return this.requireAgent().get(viewer.store_id, id);
  }

  async messages(id: number, query: CrmMessagesQueryDto) {
    await this.findVisible(this.viewer(), id);
    const limit = query.limit ?? 30;
    const rows = await this.prisma.crm_messages.findMany({
      where: {
        conversation_id: id,
        ...(query.before_id ? { id: { lt: query.before_id } } : {}),
      },
      include: MESSAGE_INCLUDE,
      orderBy: { id: 'desc' },
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const senders = await this.sendersOf(page);
    const data = await Promise.all(page.map((row) => this.toMessage(row, senders)));
    return {
      data,
      meta: {
        has_more: rows.length > limit,
        next_before_id: rows.length > limit ? page[page.length - 1].id : null,
      },
    };
  }

  async send(id: number, dto: SendCrmMessageDto, ref?: CrmBusinessRef) {
    const viewer = this.viewer();
    const conversation = await this.findVisible(viewer, id);
    const body = dto.body?.trim() || null;
    const provider = PROVIDER_BY_CHANNEL[conversation.channel];
    const attachment = dto.attachments?.[0];
    if ((!body && !dto.template && !attachment) || !provider) {
      throw new VendixHttpException(ErrorCodes.CRM_INBOX_005);
    }
    if (attachment && (dto.template || conversation.channel !== 'whatsapp')) {
      throw new VendixHttpException(
        ErrorCodes.CRM_INBOX_012,
        dto.template
          ? 'Una plantilla no lleva archivos adjuntos. Envíalos en otro mensaje.'
          : 'Los archivos solo se envían por WhatsApp.',
      );
    }
    // WhatsApp drops the text of these files: better to say it than to lose it.
    if (attachment && CRM_CAPTIONLESS_TYPES.includes(attachment.type) && body) {
      throw new VendixHttpException(
        ErrorCodes.CRM_INBOX_012,
        attachment.type === 'sticker'
          ? 'Un sticker no lleva texto. Envíalo en otro mensaje.'
          : 'Un audio no lleva texto. Envíalo en otro mensaje.',
      );
    }
    if (attachment && body && body.length > CRM_CAPTION_MAX_LENGTH) {
      throw new VendixHttpException(ErrorCodes.CRM_INBOX_015);
    }
    if (dto.template && conversation.channel !== 'whatsapp') {
      throw new VendixHttpException(
        ErrorCodes.CRM_INBOX_010,
        'Las plantillas solo se envían por WhatsApp.',
      );
    }
    if (
      conversation.channel === 'whatsapp' &&
      !dto.template &&
      !this.messaging.isWindowOpen(conversation.last_inbound_at)
    ) {
      throw new VendixHttpException(ErrorCodes.CRM_WINDOW_CLOSED);
    }
    // Explicit error up front; the worker still reserves the spend atomically.
    if (conversation.channel === 'sms') {
      await this.smsSpend.assertAvailable(viewer.store_id);
    }
    // QUI-1337: a template Meta would reject never reaches the queue.
    const templateVariables = dto.template
      ? await resolveInboxTemplate(this.prisma, this.s3, dto.template)
      : undefined;
    // QUI-1524: only a file uploaded for this conversation, already stored.
    const media = attachment
      ? await resolveOutboundMedia(this.s3, viewer.store_id, id, attachment)
      : null;

    const key = `crm:inbox:send:${viewer.store_id}:${id}:${dto.client_request_id}`;
    const duplicate = await this.claimSend(key);
    if (duplicate) return { ...duplicate, duplicate: true };

    let message: MessageRow | null = null;
    try {
      const now = new Date();
      const created = await this.prisma.crm_messages.create({
        data: {
          store_id: viewer.store_id,
          conversation_id: id,
          direction: 'outbound',
          channel: conversation.channel,
          status: 'queued',
          body,
          template_name: dto.template?.name ?? null,
          template_language: dto.template?.language ?? null,
          template_variables: templateVariables,
          // The queue signs the link right before sending; only the key is stored.
          ...(media ? { media: [media] } : {}),
          provider,
          sent_by_user_id: viewer.user_id,
          created_at: now,
          // QUI-1218: payment link or quotation sent from the chat.
          ...(ref
            ? {
                business_ref_type: ref.business_ref_type,
                business_ref_id: ref.business_ref_id,
              }
            : {}),
        },
        include: MESSAGE_INCLUDE,
      });
      message = created;
      // Answering a closed conversation reopens it.
      await this.prisma.crm_conversations.updateMany({
        where: { id },
        data: {
          last_message_at: now,
          ...(conversation.status === 'closed'
            ? { status: 'open', closed_at: null }
            : {}),
        },
      });
      await this.redis.set(
        key,
        String(created.id),
        'EX',
        SEND_IDEMPOTENCY_TTL_SECONDS,
      );
      await this.outbound.enqueue(created.id, {
        source: 'http:crm/enviar-mensaje',
      });
    } catch (error) {
      this.logger.error(
        `Could not queue crm message ${message?.id ?? '(not created)'} of conversation ${id}: ${(error as Error)?.message}`,
      );
      // A row that never reached the queue must not sit as `queued` forever.
      if (message) await this.markNotQueued(message.id);
      await this.releaseSend(key);
      if (error instanceof VendixHttpException) throw error;
      throw new VendixHttpException(ErrorCodes.CRM_INBOX_004);
    }

    const queued = message as MessageRow;
    await this.publishMessage(conversation, queued.id, 'queued');
    // QUI-1215: a person wrote in the chat, so the AI keeps quiet as the flow
    // says (best effort: the message is already queued).
    if (conversation.channel === 'whatsapp') {
      await this.agentState
        ?.humanReplied(viewer.store_id, id)
        .catch((error: Error) =>
          this.logger.warn(`Could not record the person's reply in ${id}: ${error.message}`),
        );
    }
    return this.toMessage(queued);
  }

  /**
   * QUI-1215 · Free text of a flow in a WhatsApp chat (the AI's answer or the
   * hand-off notice). Runs inside the store context without a user. Never
   * sends free text outside the 24-hour window (Meta's rule, R11): returns
   * null and stores nothing. The message is marked automatic and, for the
   * AI, with `origin_key` `wa_agent` (the inbox badge «IA»).
   */
  async sendAutomatic(
    conversationId: number,
    body: string,
    sender: CrmAutomaticSender,
  ): Promise<number | null> {
    return this.queueAutomatic(conversationId, { body }, sender);
  }

  /**
   * QUI-1547 · An approved template as the answer of the AI of a flow. Checked
   * like the ones a person sends from the inbox (approved, active, connected
   * channel, every variable filled), so it throws the same readable errors. A
   * template also goes out with the 24-hour window closed.
   */
  async sendAutomaticTemplate(
    conversationId: number,
    template: CrmTemplateDto,
    sender: CrmAutomaticSender,
  ): Promise<number | null> {
    const variables = await resolveInboxTemplate(this.prisma, this.s3, template);
    const conversation = await this.prisma.crm_conversations.findFirst({
      where: { id: conversationId },
      select: { id: true, store_id: true, channel: true, customer_id: true, contact_address: true },
    });
    if (!conversation || conversation.channel !== 'whatsapp') return null;
    const isMarketing = await isAdvertisingMessage(this.prisma, {
      store_id: conversation.store_id,
      channel: 'whatsapp',
      campaign_id: null,
      template_name: template.name,
      template_language: template.language,
    });
    if (isMarketing) {
      const optedOut = await optedOutWhileWaiting(this.prisma as never, {
        store_id: conversation.store_id,
        conversation_id: conversation.id,
        address: conversation.contact_address,
        customer_ids: [conversation.customer_id],
        since: new Date(0),
      });
      if (optedOut) {
        throw new VendixHttpException(
          ErrorCodes.CRM_INBOX_010,
          'Este contacto pidió no recibir mensajes de publicidad por WhatsApp.',
        );
      }
    }
    return this.queueAutomatic(
      conversationId,
      { template: { name: template.name, language: template.language, variables } },
      sender,
    );
  }

  private async queueAutomatic(
    conversationId: number,
    content: {
      body?: string;
      template?: { name: string; language: string; variables: Prisma.InputJsonValue };
    },
    sender: CrmAutomaticSender,
  ): Promise<number | null> {
    const text = content.body?.trim() ?? '';
    const { template } = content;
    const conversation = await this.prisma.crm_conversations.findFirst({
      where: { id: conversationId },
      include: CONVERSATION_INCLUDE,
    });
    if (!conversation || conversation.channel !== 'whatsapp' || (!text && !template)) return null;
    if (!template && !this.messaging.isWindowOpen(conversation.last_inbound_at)) return null;
    const now = new Date();
    const created = await this.prisma.crm_messages.create({
      data: {
        store_id: conversation.store_id,
        conversation_id: conversation.id,
        direction: 'outbound',
        channel: 'whatsapp',
        status: 'queued',
        ...(template
          ? {
              template_name: template.name,
              template_language: template.language,
              template_variables: template.variables,
            }
          : { body: text.slice(0, 4096) }),
        provider: PROVIDER_BY_CHANNEL.whatsapp,
        origin: 'flow',
        origin_key: (sender.origin_key ?? CRM_AI_ORIGIN_KEY).slice(0, 80),
        origin_name: sender.origin_name ? sender.origin_name.slice(0, 160) : null,
        is_automatic: true,
        created_at: now,
      },
      select: { id: true },
    });
    await this.prisma.crm_conversations.updateMany({
      where: { id: conversation.id },
      data: { last_message_at: now },
    });
    try {
      await this.outbound.enqueue(created.id, { source: 'system:flow-whatsapp-agent' });
    } catch (error) {
      this.logger.error(
        `Could not queue automatic message ${created.id} of conversation ${conversation.id}: ${(error as Error)?.message}`,
      );
      await this.markNotQueued(created.id);
      throw error;
    }
    await this.publishMessage(conversation, created.id, 'queued');
    return created.id;
  }

  /**
   * QUI-1215 · The flow hands the chat to a person (or leaves it unassigned
   * for the team). Runs inside the store context without a user; the
   * assignee must be active staff who can open the inbox. Audited as the
   * flow's publisher when known.
   */
  async assignAsSystem(
    conversationId: number,
    assignedUserId: number | null,
    actingUserId: number | null,
  ): Promise<boolean> {
    const conversation = await this.prisma.crm_conversations.findFirst({
      where: { id: conversationId },
      include: CONVERSATION_INCLUDE,
    });
    if (!conversation) return false;
    await this.applyAssignment(conversation, assignedUserId, actingUserId, 'workflow_whatsapp_handoff');
    return true;
  }

  private async markNotQueued(messageId: number): Promise<void> {
    await this.prisma.crm_messages
      .updateMany({
        where: { id: messageId, status: 'queued' },
        data: {
          status: 'failed',
          error_code: 'ENQUEUE_FAILED',
          error_message: 'The outbound queue did not accept the message',
          failed_at: new Date(),
        },
      })
      .catch((error: Error) =>
        this.logger.error(
          `Could not mark crm message ${messageId} as failed: ${error.message}`,
        ),
      );
  }

  /**
   * Internal note: stored in the thread, never sent to the customer.
   *
   * QUI-1254: when the conversation has a customer, the same transaction also
   * writes the note to the customer's profile (`crm_notes`), linked to this
   * conversation and message. `source_message_id` is unique, so one chat note
   * is one profile note. Without a customer nothing goes to a profile. A
   * note of only spaces is rejected, so neither side stores an empty note.
   * With a `client_request_id`, a retry of the same note (network error after
   * the commit) returns the first one instead of saving it twice. If Redis is
   * down the note is still saved, only without that guard.
   */
  async addNote(id: number, body: string, clientRequestId?: string) {
    const viewer = this.viewer();
    const conversation = await this.findVisible(viewer, id);
    const text = body.trim();
    if (!text) throw new VendixHttpException(ErrorCodes.CRM_INBOX_005);

    let key = clientRequestId
      ? `crm:inbox:note:${viewer.store_id}:${id}:${clientRequestId}`
      : null;
    if (key) {
      const claim = await this.claimNote(key);
      if (claim.duplicate) return { ...claim.duplicate, duplicate: true };
      if (!claim.reserved) key = null;
    }

    const note: MessageRow = await this.writeNote(viewer, conversation, text).catch(
      async (error: unknown) => {
        // Nothing was saved: the same request may try again.
        if (key) await this.releaseSend(key);
        throw error;
      },
    );
    if (key) {
      // Saved: a retry must find it. If Redis fails here the key stays
      // «pending» until it expires, so a retry gets CRM_INBOX_003, never a
      // second note.
      await this.redis
        .set(key, String(note.id), 'EX', SEND_IDEMPOTENCY_TTL_SECONDS)
        .catch((error: Error) =>
          this.logger.warn(`Could not record the note ${note.id} under ${key}: ${error.message}`),
        );
    }
    await this.publishMessage(conversation, note.id, 'sent');
    return this.toMessage(note);
  }

  /**
   * The chat note and, when the conversation has a customer, its profile
   * note, in one transaction: if either write fails, neither stays.
   */
  private writeNote(
    viewer: InboxViewer,
    conversation: ConversationRow,
    text: string,
  ): Promise<MessageRow> {
    const now = new Date();
    return this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        const message = await tx.crm_messages.create({
          data: {
            store_id: viewer.store_id,
            conversation_id: conversation.id,
            direction: 'outbound',
            channel: 'internal_note',
            status: 'sent',
            body: text,
            provider: 'internal',
            sent_by_user_id: viewer.user_id,
            sent_at: now,
            created_at: now,
          },
          include: MESSAGE_INCLUDE,
        });
        if (conversation.customer_id) {
          await tx.crm_notes.create({
            data: {
              store_id: viewer.store_id,
              customer_id: conversation.customer_id,
              body: text,
              kind: 'note',
              created_by_user_id: viewer.user_id,
              source_conversation_id: conversation.id,
              source_message_id: message.id,
              created_at: now,
              updated_at: now,
            },
            select: { id: true },
          });
        }
        return message;
      },
    );
  }

  /**
   * QUI-1218 · System line of the thread (e.g. «Pago recibido»). Runs from
   * event listeners inside the store context, without a user: it never goes
   * to the customer and is not bound to the viewer's assignment rule.
   */
  async addSystemNote(
    conversationId: number,
    body: string,
    ref?: CrmBusinessRef,
  ): Promise<number | null> {
    const conversation = await this.prisma.crm_conversations.findFirst({
      where: { id: conversationId },
      include: CONVERSATION_INCLUDE,
    });
    if (!conversation) return null;
    const now = new Date();
    const note = await this.prisma.crm_messages.create({
      data: {
        store_id: conversation.store_id,
        conversation_id: conversation.id,
        direction: 'outbound',
        channel: 'internal_note',
        status: 'sent',
        body,
        provider: 'internal',
        is_automatic: true,
        sent_at: now,
        created_at: now,
        ...(ref
          ? {
              business_ref_type: ref.business_ref_type,
              business_ref_id: ref.business_ref_id,
            }
          : {}),
      },
      select: { id: true },
    });
    await this.publishMessage(conversation, note.id, 'sent');
    return note.id;
  }

  async markRead(id: number) {
    const conversation = await this.findVisible(this.viewer(), id);
    if (conversation.unread_count > 0) {
      await this.prisma.crm_conversations.updateMany({
        where: { id },
        data: { unread_count: 0 },
      });
      await this.publishConversation(conversation, conversation.status);
    }
    return { id, unread_count: 0 };
  }

  /**
   * QUI-1537 · «Marcar todo como leído»: every unread WhatsApp chat the list
   * shows with these filters, also the pages not loaded yet. Email and SMS
   * chats stay as they are. Only the count of Vendix changes: the customer
   * gets no read receipt.
   */
  async markAllRead(query: CrmConversationsQueryDto): Promise<{ updated: number }> {
    const viewer = this.viewer();
    const where: Prisma.crm_conversationsWhereInput = {
      AND: [
        await this.listWhere(viewer, query),
        { channel: 'whatsapp', unread_count: { gt: 0 } },
      ],
    };
    // The live event makes each inbox re-read its list, and who receives it
    // depends on the assignee: one per assignee is enough.
    const toNotify = await this.prisma.crm_conversations.findMany({
      where,
      select: { id: true, store_id: true, assigned_user_id: true, status: true },
      distinct: ['assigned_user_id'],
    });
    if (toNotify.length === 0) return { updated: 0 };
    const { count } = await this.prisma.crm_conversations.updateMany({
      where,
      data: { unread_count: 0 },
    });
    await Promise.all(
      toNotify.map((row) => this.publishConversation(row, row.status)),
    );
    return { updated: count };
  }

  async close(id: number) {
    const conversation = await this.findVisible(this.viewer(), id);
    if (conversation.status === 'closed') return this.toConversation(conversation);
    const closed = await this.updateConversation(conversation, {
      status: 'closed',
      closed_at: new Date(),
      snoozed_until: null,
    });
    // QUI-1215 (P3 A): closing restarts the AI reply counter of the chat.
    await this.agentState
      ?.resetOnClose(conversation.store_id, conversation.id)
      .catch((error: Error) =>
        this.logger.warn(`Could not reset the AI state of ${conversation.id}: ${error.message}`),
      );
    return closed;
  }

  async reopen(id: number) {
    const conversation = await this.findVisible(this.viewer(), id);
    if (conversation.status === 'open') return this.toConversation(conversation);
    return this.updateConversation(conversation, {
      status: 'open',
      closed_at: null,
      snoozed_until: null,
    });
  }

  async assign(id: number, assignedUserId: number | null) {
    const viewer = this.viewer();
    const conversation = await this.findVisible(viewer, id);
    const changed = await this.applyAssignment(
      conversation,
      assignedUserId,
      viewer.user_id,
      'crm_inbox_assign',
    );
    if (!changed) return this.toConversation(conversation);
    return this.toConversation(await this.findVisible(viewer, id));
  }

  /**
   * Live events of the caller's store, narrowed to what they may see. Must be
   * called inside the request context; the filter is fixed at subscribe time.
   */
  stream(): Observable<CrmInboxEvent> {
    const viewer = this.viewer();
    return this.events
      .stream(viewer.store_id)
      .pipe(filter((event) => this.canSeeEvent(viewer, event)));
  }

  canSeeEvent(viewer: InboxViewer, event: CrmInboxEvent): boolean {
    if (event.store_id !== viewer.store_id) return false;
    return (
      viewer.can_see_all ||
      event.assigned_user_id === viewer.user_id ||
      event.previous_assigned_user_id === viewer.user_id
    );
  }

  private viewer(): InboxViewer {
    return resolveInboxViewer();
  }

  private requireAgent(): CrmAgentStateService {
    if (!this.agentState) throw new VendixHttpException(ErrorCodes.CRM_AGENT_UNAVAILABLE);
    return this.agentState;
  }

  /** The AI of the flows only answers WhatsApp chats. */
  private assertWhatsapp(conversation: { channel: string }): void {
    if (conversation.channel !== 'whatsapp') {
      throw new VendixHttpException(ErrorCodes.CRM_AGENT_WHATSAPP_ONLY);
    }
  }

  /**
   * Shared by the inbox and the flows: validates the assignee (active staff
   * who can open the inbox), writes it, audits it and tells the inbox.
   * Returns false when the chat already had that assignee.
   */
  private async applyAssignment(
    conversation: { id: number; store_id: number; assigned_user_id: number | null; status: string },
    assignedUserId: number | null,
    actingUserId: number | null,
    reason: 'crm_inbox_assign' | 'workflow_whatsapp_handoff',
  ): Promise<boolean> {
    if (assignedUserId !== null && !(await this.isActiveStaff(assignedUserId))) {
      throw new VendixHttpException(ErrorCodes.CRM_INBOX_002);
    }
    const previous = conversation.assigned_user_id;
    if (previous === assignedUserId) return false;
    await this.prisma.crm_conversations.updateMany({
      where: { id: conversation.id },
      data: { assigned_user_id: assignedUserId },
    });
    await this.audit.log({
      ...(actingUserId ? { userId: actingUserId } : {}),
      storeId: conversation.store_id,
      action: 'UPDATE',
      resource: 'crm_conversations',
      resourceId: conversation.id,
      oldValues: { assigned_user_id: previous },
      newValues: { assigned_user_id: assignedUserId },
      metadata: { reason },
    });
    await this.events.publish({
      type: 'crm.conversation',
      store_id: conversation.store_id,
      conversation_id: conversation.id,
      assigned_user_id: assignedUserId,
      previous_assigned_user_id: previous,
      status: conversation.status,
    });
    return true;
  }

  /**
   * QUI-1215 · AI state of each listed WhatsApp chat (empty when not wired).
   * Email and SMS chats are absent (`agent_state: null`): the flows' AI never
   * acts there (review r2 H2). A WhatsApp chat no flow attended is absent too
   * (`CrmAgentStateService.getMany`, review r2 H1).
   */
  private async agentStates(
    storeId: number,
    rows: Array<{ id: number; channel: string }>,
  ): Promise<Map<number, CrmAgentStateView>> {
    const ids = rows.filter((row) => row.channel === 'whatsapp').map((row) => row.id);
    if (!this.agentState || ids.length === 0) return new Map();
    return this.agentState.getMany(storeId, ids);
  }

  /**
   * QUI-1215 (P1 A) · Tool calls of the flows' AI waiting for approval per
   * chat, so the inbox marks those chats without asking chat by chat. Only
   * WhatsApp chats can have them; empty when not wired.
   */
  private async pendingActions(storeId: number, ids: number[]): Promise<Map<number, number>> {
    if (!this.agentState || ids.length === 0) return new Map();
    return this.agentState.pendingActionsCount(storeId, ids);
  }

  /** A loyalty card is not a chat: nobody answers it (QUI-1492). */
  private visibility(
    viewer: InboxViewer,
  ): Prisma.crm_conversationsWhereInput {
    return { ...inboxVisibility(viewer), channel: { not: 'loyalty_card' } };
  }

  private async listWhere(
    viewer: InboxViewer,
    query: CrmConversationsQueryDto,
  ): Promise<Prisma.crm_conversationsWhereInput> {
    const and: Prisma.crm_conversationsWhereInput[] = [this.visibility(viewer)];
    if (query.status) and.push({ status: query.status });
    // QUI-1537 · «No leídas» lists exactly what its counter in `stats()` counts.
    if (query.unread) {
      and.push({ unread_count: { gt: 0 } });
      if (!query.status) and.push({ status: { not: 'closed' } });
    }
    // QUI-1215 · «Atendidos por IA»: chats a flow attended, or in one AI state.
    if (query.ai === 'attended') {
      and.push({ agent_state: { is: { definition_id: { not: null } } } });
    } else if (query.ai) {
      and.push({ agent_state: { is: { status: query.ai } } });
    }
    if (query.channel) and.push({ channel: query.channel });
    if (query.assigned === 'me') {
      and.push({ assigned_user_id: viewer.user_id });
    } else if (query.assigned === 'unassigned') {
      // r10 H1: the triage tab lists what still waits for someone, exactly
      // what its counter in `stats()` counts: closed conversations (campaign
      // and automatic email threads) only show with an explicit status.
      and.push(
        query.status
          ? { assigned_user_id: null }
          : { assigned_user_id: null, status: { not: 'closed' } },
      );
    } else if (query.assigned) {
      and.push({ assigned_user_id: Number(query.assigned) });
    }
    const text = query.q?.trim();
    if (text) {
      // r9 H7: `%`, `_` and `\` match literally, and only real characters
      // count toward the minimum, so `___` never scans every message.
      const q = escapeLikePattern(text);
      // Searching inside the emails scans the store's messages: only when the
      // list can hold email conversations and the text is long enough.
      const searchEmails =
        (!query.channel || query.channel === 'email') &&
        literalSearchLength(text) >= EMAIL_SEARCH_MIN_LENGTH;
      const anyOf: Prisma.crm_conversationsWhereInput[] = [
        { contact_address: { contains: q, mode: 'insensitive' } },
        { contact_username: { contains: q.replace(/^@/, ''), mode: 'insensitive' } },
        { customer: { first_name: { contains: q, mode: 'insensitive' } } },
        { customer: { last_name: { contains: q, mode: 'insensitive' } } },
      ];
      if (searchEmails) {
        anyOf.push({
          messages: {
            some: {
              store_id: viewer.store_id,
              channel: 'email',
              OR: [
                { subject: { contains: q, mode: 'insensitive' } },
                { to_address: { contains: q, mode: 'insensitive' } },
              ],
            },
          },
        });
      }
      and.push({ OR: anyOf });
    }
    const email = await this.emailFilter(viewer, query);
    if (email) and.push({ messages: { some: email } });
    return { AND: and };
  }

  /**
   * QUI-1198 · Origin, delivery state and dates of the emails (plan S1.6),
   * applied together to the same outbound email. Null when none is set.
   */
  private async emailFilter(
    viewer: InboxViewer,
    query: CrmConversationsQueryDto,
  ): Promise<Prisma.crm_messagesWhereInput | null> {
    const created = await resolveCreatedRange(
      this.prisma,
      viewer.store_id,
      query,
    );
    if (!query.origin && !query.message_status && !created) return null;
    return {
      store_id: viewer.store_id,
      channel: 'email',
      direction: 'outbound',
      ...(query.origin ? { origin: query.origin } : {}),
      ...(query.message_status
        ? { status: emailStatusWhere(query.message_status) }
        : {}),
      ...(created ? emailDateWhere(created) : {}),
    };
  }

  private async findVisible(
    viewer: InboxViewer,
    id: number,
  ): Promise<ConversationRow> {
    const row = await this.prisma.crm_conversations.findFirst({
      where: { id, store_id: viewer.store_id, ...this.visibility(viewer) },
      include: CONVERSATION_INCLUDE,
    });
    if (!row) throw new VendixHttpException(ErrorCodes.CRM_INBOX_001);
    return row;
  }

  private async updateConversation(
    conversation: ConversationRow,
    data: Prisma.crm_conversationsUpdateManyMutationInput,
  ) {
    await this.prisma.crm_conversations.updateMany({
      where: { id: conversation.id },
      data,
    });
    const updated = await this.findVisible(this.viewer(), conversation.id);
    await this.publishConversation(updated, updated.status);
    return this.toConversation(updated);
  }

  /**
   * Active member of this store whose role can open the inbox, so an assigned
   * conversation is never invisible to its assignee (and never a customer).
   */
  private isActiveStaff(userId: number): Promise<boolean> {
    return isActiveStoreStaff(this.prisma, userId, CRM_INBOX_READ_PERMISSION);
  }

  /**
   * Reserves the `client_request_id`. Returns the message of an earlier
   * identical send, or null when this request owns the send.
   */
  private async claimSend(key: string) {
    let claimed: string | null;
    try {
      claimed = await this.redis.set(
        key,
        'pending',
        'EX',
        SEND_IDEMPOTENCY_TTL_SECONDS,
        'NX',
      );
    } catch (error) {
      this.logger.error(`Could not reserve ${key}: ${(error as Error)?.message}`);
      throw new VendixHttpException(ErrorCodes.CRM_INBOX_004);
    }
    if (claimed) return null;

    const existingId = Number(await this.redis.get(key));
    if (!Number.isInteger(existingId) || existingId <= 0) {
      throw new VendixHttpException(ErrorCodes.CRM_INBOX_003);
    }
    const existing = await this.prisma.crm_messages.findFirst({
      where: { id: existingId },
      include: MESSAGE_INCLUDE,
    });
    if (!existing) throw new VendixHttpException(ErrorCodes.CRM_INBOX_003);
    return this.toMessage(existing);
  }

  /**
   * `claimSend` for an internal note. A note needs no queue, so Redis down
   * never blocks it: the note is saved without the retry guard
   * (`reserved: false`) instead of failing with CRM_INBOX_004.
   */
  private async claimNote(key: string) {
    try {
      return { duplicate: await this.claimSend(key), reserved: true };
    } catch (error) {
      if (
        error instanceof VendixHttpException &&
        error.errorCode === ErrorCodes.CRM_INBOX_004.code
      ) {
        this.logger.warn(`Saving the note without its retry guard: could not reserve ${key}`);
        return { duplicate: null, reserved: false };
      }
      throw error;
    }
  }

  private async releaseSend(key: string): Promise<void> {
    await this.redis.del(key).catch(() => undefined);
  }

  private async lastMessage(conversationId: number) {
    const row = await this.prisma.crm_messages.findFirst({
      where: {
        conversation_id: conversationId,
        channel: { not: 'internal_note' },
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      select: {
        body: true,
        template_name: true,
        media: true,
        direction: true,
        status: true,
        created_at: true,
      },
    });
    if (!row) return null;
    return {
      text: this.previewText(row),
      direction: row.direction,
      status: row.status,
      created_at: row.created_at,
    };
  }

  private previewText(row: {
    body: string | null;
    template_name: string | null;
    media: unknown;
  }): string {
    if (row.body) return row.body.slice(0, PREVIEW_LENGTH);
    if (row.template_name) return `[plantilla] ${row.template_name}`;
    const media = Array.isArray(row.media) ? row.media[0] : null;
    const type =
      media && typeof media === 'object' && 'type' in media
        ? String((media as { type: unknown }).type)
        : null;
    return type ? `[${type}]` : '';
  }

  private toConversation(row: ConversationRow) {
    const windowExpiresAt =
      row.channel === 'whatsapp' && row.last_inbound_at
        ? new Date(new Date(row.last_inbound_at).getTime() + WHATSAPP_WINDOW_MS)
        : null;
    return {
      id: row.id,
      channel: row.channel,
      contact_address: row.contact_address,
      // QUI-1256: WhatsApp profile name, only to prefill «Crear cliente».
      contact_name: row.contact_name ?? null,
      // QUI-1257: WhatsApp user name. `contact_hidden_phone`: Meta did not give
      // the number, so `contact_address` is an internal id nobody should read.
      contact_username: row.contact_username ?? null,
      contact_hidden_phone: isWhatsappUserId(row.contact_address),
      status: row.status,
      customer: row.customer,
      assigned_user: row.assigned_user,
      social_channel_id: row.social_channel_id,
      unread_count: row.unread_count,
      last_message_at: row.last_message_at,
      last_inbound_at: row.last_inbound_at,
      snoozed_until: row.snoozed_until,
      closed_at: row.closed_at,
      created_at: row.created_at,
      window_open:
        row.channel === 'whatsapp' &&
        this.messaging.isWindowOpen(row.last_inbound_at),
      window_expires_at: windowExpiresAt,
      ad: row.ad ?? null,
      ad_referred_at: row.ad_referred_at ?? null,
    };
  }

  /** Who ran each campaign of these messages (QUI-1482). */
  private sendersOf(rows: MessageRow[]): Promise<Map<number, CampaignSender>> {
    const campaigns = new Map(
      rows.flatMap(({ campaign }) => (campaign ? [[campaign.id, campaign] as const] : [])),
    );
    return campaignSenders(this.prisma, this.viewer().store_id, [...campaigns.values()]);
  }

  /** Media keeps the S3 key; the URL is signed on every read. */
  private async toMessage(row: MessageRow, senders: Map<number, CampaignSender> = new Map()) {
    const media = Array.isArray(row.media) ? row.media : [];
    const signed = await Promise.all(
      media.map(async (item) => {
        const value = (item ?? {}) as Record<string, unknown>;
        const key = typeof value.s3_key === 'string' ? value.s3_key : null;
        const thumbKey = typeof value.thumb_key === 'string' ? value.thumb_key : null;
        return {
          type: value.type ?? null,
          mime: value.mime ?? null,
          filename: value.filename ?? null,
          url: key ? ((await this.s3.signUrl(key)) ?? null) : null,
          // QUI-1524: the storage has no CORS for reading, so the browser can only
          // save the file (and keep its name) if the URL itself says «attachment».
          download_url: key
            ? await this.s3.getPresignedUrl(key, MEDIA_URL_TTL_SECONDS, {
                downloadName: mediaDownloadName(value, key),
              })
            : null,
          // QUI-1524: null in older messages and in files without a thumbnail.
          thumb_url: thumbKey ? ((await this.s3.signUrl(thumbKey)) ?? null) : null,
          size_bytes: typeof value.size_bytes === 'number' ? value.size_bytes : null,
          error: value.error ?? null,
        };
      }),
    );
    const waitsUntil = row.status === 'queued' ? advertisingWaitsUntil() : null;
    return {
      id: row.id,
      // QUI-1495: advertising still in the queue waits for the legal hours.
      waits_until:
        waitsUntil && (await isAdvertisingMessage(this.prisma, row)) ? waitsUntil : null,
      conversation_id: row.conversation_id,
      direction: row.direction,
      channel: row.channel,
      status: row.status,
      body: row.body,
      // QUI-1517: edited in WhatsApp; `body` is the last text.
      edited_at: row.edited_at ?? null,
      body_before_edit: row.body_before_edit ?? null,
      template_name: row.template_name,
      template_language: row.template_language,
      media: signed,
      sent_by: row.sent_by,
      // QUI-1198 · Email data of the message card (plan S10); null for other channels.
      subject: row.subject,
      from_address: row.from_address,
      // r2 H1: false = SES could not vouch for the reply's sender (null outside replies).
      sender_verified: row.sender_verified,
      origin: row.origin,
      origin_name: row.origin_name ?? row.campaign?.name ?? null,
      // QUI-1482: who ran the campaign. Only here: the customer never gets it.
      campaign: row.campaign
        ? {
            id: row.campaign.id,
            name: row.campaign.name,
            scheduled: !!row.campaign.scheduled_at,
            sent_by: senders.get(row.campaign.id) ?? null,
          }
        : null,
      template_key: row.template_key,
      notice_label: emailNoticeLabel(row.origin_key),
      is_automatic: row.is_automatic,
      // QUI-1215 · Sent by the AI of a flow (badge «IA»).
      is_ai: row.origin === 'flow' && row.origin_key === CRM_AI_ORIGIN_KEY,
      content_protected: row.content_protected,
      // QUI-1337: Meta's English error, in Spanish and with what to do.
      status_reason:
        row.channel === 'whatsapp' ? whatsappFailureText(row) : statusReasonText(row),
      has_attachments: row.attachments.length > 0,
      attachments: row.attachments.map((attachment) => ({
        id: attachment.id,
        filename: attachment.filename,
        content_type: attachment.content_type,
        size_bytes: attachment.size_bytes,
        inline: !!attachment.content_id,
        description: emailAttachmentDescription(
          row.origin_key,
          attachment.filename,
          attachment.content_type,
          attachment.description,
        ),
        // r7 H15: same rule as the email detail (protected content or no stored file).
        available:
          !row.content_protected && row.storage_status !== 'protected' && !!attachment.s3_key,
      })),
      resent_from_message_id: row.resent_from_message_id,
      error_code: row.error_code,
      error_message: row.error_message,
      created_at: row.created_at,
      sent_at: row.sent_at,
      delivered_at: row.delivered_at,
      read_at: row.read_at,
      failed_at: row.failed_at,
      bounced_at: row.bounced_at,
      // QUI-1312: the note of an order created from the chat links to it.
      order_id: row.business_ref_type === 'order' ? row.business_ref_id : null,
    };
  }

  private publishMessage(
    conversation: ConversationRow,
    messageId: number,
    status: string,
  ): Promise<void> {
    return this.events.publish({
      type: 'crm.message',
      store_id: conversation.store_id,
      conversation_id: conversation.id,
      assigned_user_id: conversation.assigned_user_id,
      message_id: messageId,
      status,
      direction: 'outbound',
    });
  }

  private publishConversation(
    conversation: Pick<ConversationRow, 'id' | 'store_id' | 'assigned_user_id'>,
    status: string,
  ): Promise<void> {
    return this.events.publish({
      type: 'crm.conversation',
      store_id: conversation.store_id,
      conversation_id: conversation.id,
      assigned_user_id: conversation.assigned_user_id,
      status,
    });
  }
}
