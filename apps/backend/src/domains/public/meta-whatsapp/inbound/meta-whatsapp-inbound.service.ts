import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, type crm_messages } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { MessagingService } from '../../../../messaging/messaging.service';
import { ResolvedChannel } from '../../../../messaging/interfaces/messaging.interface';
import { mapMetaErrorCode } from '../../../../messaging/providers/meta-cloud.provider';
import {
  maskAddress,
  toE164,
} from '../../../../messaging/utils/mask-address.util';
import {
  asEditedOriginal,
  UNREADABLE_EDIT_BODY,
} from './whatsapp-message-edit';
import { isOptOutKeyword } from '../../../../messaging/utils/opt-out-keywords.util';
import {
  isWhatsappUserId,
  isWhatsappUsername,
  normalizeWhatsappUsername,
} from '../../../../common/utils/whatsapp-username.util';
import {
  ContactIdentifier,
  findOnlyStoreCustomer,
} from '../../../../messaging/contacts/contact-customer-resolver';
import { applyNoticeWhatsappStatus } from '../../../store/notifications/external/notice-delivery-status';
import { recordConsentChanges } from '../../../store/customers/consent/customer-consent';
import {
  OptOutOrigin,
  linkConversationToCustomer,
} from '../../../store/customers/crm/contact-link/link-conversation';
import { CrmAgentStateService } from '../../../store/customers/crm/agent/crm-agent-state.service';
import { S3Service } from '../../../../common/services/s3.service';
import { S3PathHelper } from '../../../../common/helpers/s3-path.helper';
import { CrmInboxEventsService } from '../../../../messaging/events/crm-inbox-events.service';
import { recordTriggerEvent } from '../../../store/workflows/engine/workflow-trigger.outbox';
import {
  buildWhatsappDisconnectData,
  resolveWhatsappDisconnectionMessage,
} from '../../../store/integrations/channels/whatsapp-channel-disconnect';
import { normalizeWaTemplateStatus } from '../../../store/customers/crm/templates/whatsapp-templates';
import {
  assignCustomerAdOrigin,
  captureMetaAdReferral,
  parseMetaAdReferral,
} from './meta-ad-referral';
import { THUMBNAIL_MIME, whatsappMediaThumbnail } from './whatsapp-media-thumbnail';
import {
  NOTIFICATION_FLOW_WHATSAPP_DEGRADED,
  NOTIFICATION_FLOW_WHATSAPP_RESTORED,
  type NotificationFlowWhatsappDegradedEvent,
  type NotificationFlowWhatsappRestoredEvent,
} from '../../../store/notifications/flows/notification-flow-attention.events';

const PROVIDER = 'meta_cloud';
/** QUI-1217 (9C): any customer message within 72 h counts as a reply. */
const CAMPAIGN_REPLY_WINDOW_MS = 72 * 60 * 60 * 1000;
const MEDIA_TYPES = ['image', 'video', 'audio', 'document', 'sticker'] as const;
/** QUI-1524: only these get a thumbnail for the chat bubble. */
const THUMBNAIL_TYPES = ['image', 'sticker'];
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const MEDIA_TIMEOUT_MS = 20_000;
/** Size of `crm_conversations.contact_name`. */
const CONTACT_NAME_MAX_LENGTH = 160;

/** Forward-only lifecycle: `queued < sent < delivered < read`; `failed` is terminal. */
const STATUS_PREDECESSORS: Record<string, string[]> = {
  sent: ['queued'],
  delivered: ['queued', 'sent'],
  read: ['queued', 'sent', 'delivered'],
  failed: ['queued', 'sent'],
};
const STATUS_TIMESTAMP: Record<string, string> = {
  sent: 'sent_at',
  delivered: 'delivered_at',
  read: 'read_at',
  failed: 'failed_at',
};

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/3gpp': '3gp',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/amr': 'amr',
  'application/pdf': 'pdf',
};

export interface InboundProcessOptions {
  /** Last BullMQ attempt: keep what can be kept instead of throwing. */
  isLastAttempt: boolean;
  /** Ask for a retry when a status arrives before its outbound row has a wamid. */
  allowStatusRetry: boolean;
}

export interface InboundOutcome {
  status: 'processed' | 'ignored' | 'skipped' | 'retry';
  messages_created: number;
  statuses_applied: number;
  statuses_missing: number;
  /** Messages sent from the WhatsApp Business app, mirrored from echoes. */
  echoes_created: number;
  /** Echoes without any recipient identifier, not stored. */
  echoes_skipped: number;
  /** Channels disconnected by an `account_update` event. */
  channels_disconnected: number;
}

/** Webhook `changes[].field` values this service acts on. */
type WebhookField =
  | 'messages'
  | 'smb_message_echoes'
  | 'account_update'
  | 'message_template_status_update'
  | 'history'
  | 'smb_app_state_sync';
const HANDLED_FIELDS: WebhookField[] = [
  'messages',
  'smb_message_echoes',
  'account_update',
  'message_template_status_update',
  'history',
  'smb_app_state_sync',
];
const DISCONNECT_EVENTS = ['PARTNER_REMOVED', 'ACCOUNT_OFFBOARDED'];

/**
 * Who is on the other side of a message (QUI-1257). Meta may leave the phone
 * out when the person has a user name; `user_id` (BSUID) always comes.
 */
interface WhatsappContact {
  /** Key of the conversation: the phone in E.164, or the user id without it. */
  address: string;
  phone: string | null;
  user_id: string | null;
  /** Normalized user name; null when the person has none. */
  username: string | null;
  /** Profile name; only prefills «Crear cliente». */
  name: string | null;
}

interface StoredMedia {
  type: string;
  media_id: string;
  mime?: string;
  filename?: string;
  s3_key?: string;
  /** Small WebP of a photo or sticker; absent when it could not be made. */
  thumb_key?: string;
  /** Size of the original file. */
  size_bytes?: number;
  error?: string;
}

type WhatsappChannelRow = {
  id: number;
  store_id: number;
  channel_type: string;
  provider: string;
  phone_number_id: string | null;
  waba_id: string | null;
  access_token_encrypted: string | null;
};

/**
 * Processes a stored Meta webhook event (PLAN-CRM §5.1.4-5.1.7).
 *
 * - Each `changes[].value` is attributed to the channel that owns its
 *   `metadata.phone_number_id`, never to the store guessed at ingest time.
 * - Inbound messages are idempotent by `(provider, provider_message_id)`:
 *   a re-delivered `wamid` never creates a second row nor bumps unread.
 * - Statuses only move forward; the update is guarded in SQL so a late
 *   event cannot regress a `read` or revive a `failed` message.
 * - The sender is linked to a store customer only when exactly one
 *   `store_users` customer of that store has the same phone or, without a
 *   match by phone, the same WhatsApp user name (QUI-1257); otherwise the
 *   conversation stays unlinked for a human to resolve.
 * - A person who hides their phone is recognized by their user id (BSUID): the
 *   chat they already had goes on, and it takes the phone if it appears later.
 * - Media is copied to S3 and the message stores the key; consumers sign it
 *   on read (presigned URLs expire, see vendix-s3-storage).
 */
@Injectable()
export class MetaWhatsappInboundService {
  private readonly logger = new Logger(MetaWhatsappInboundService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly messaging: MessagingService,
    private readonly s3: S3Service,
    private readonly s3Path: S3PathHelper,
    private readonly events: CrmInboxEventsService,
    // QUI-1196: flows whose WhatsApp stops working go to «Requiere atención».
    private readonly eventEmitter: EventEmitter2,
    private readonly agentState: CrmAgentStateService,
  ) {}

  async processEvent(
    eventId: number,
    options: InboundProcessOptions,
  ): Promise<InboundOutcome> {
    const outcome: InboundOutcome = {
      status: 'processed',
      messages_created: 0,
      statuses_applied: 0,
      statuses_missing: 0,
      echoes_created: 0,
      echoes_skipped: 0,
      channels_disconnected: 0,
    };

    const event = await this.prisma.social_webhook_events.findUnique({
      where: { id: eventId },
    });
    if (
      !event ||
      event.provider !== PROVIDER ||
      ['processed', 'ignored'].includes(event.processing_status)
    ) {
      return { ...outcome, status: 'skipped' };
    }

    const changes = this.extractChanges(event.payload);
    let handled = false;
    const ignoredReasons: string[] = [];

    for (const { field, value, waba_id } of changes) {
      if (field === 'message_template_status_update') {
        const result = await this.handleTemplateStatusUpdate(waba_id, value);
        if (result.handled) handled = true;
        else ignoredReasons.push(result.reason);
        continue;
      }
      if (field === 'account_update') {
        const result = await this.handleAccountUpdate(value);
        outcome.channels_disconnected += result.disconnected;
        if (result.handled) handled = true;
        else ignoredReasons.push(result.reason);
        continue;
      }
      if (field === 'smb_app_state_sync') {
        // Contacts are not used yet (D4); the raw payload stays stored.
        handled = true;
        continue;
      }
      if (field === 'history') {
        // History is not processed yet; the raw payload stays stored.
        ignoredReasons.push('history sync is not processed yet');
        continue;
      }

      const phoneNumberId = value?.metadata?.phone_number_id;
      if (!phoneNumberId) continue;
      // `phone_number_id` is not unique and a disconnected row keeps it, so
      // only the store that currently holds the number may receive it. A
      // channel in `error` (token rejected) still owns its number.
      const channel = await this.prisma.social_channels.findFirst({
        where: {
          provider: PROVIDER,
          channel_type: 'whatsapp',
          phone_number_id: String(phoneNumberId),
          status: { in: ['connected', 'error'] },
        },
        orderBy: [
          { connected_at: { sort: 'desc', nulls: 'last' } },
          { id: 'desc' },
        ],
      });
      if (!channel) {
        ignoredReasons.push('No WhatsApp channel for phone_number_id');
        continue;
      }
      handled = true;

      await RequestContextService.runIsolated(
        { store_id: channel.store_id, is_super_admin: false, is_owner: false },
        async () => {
          if (field === 'smb_message_echoes') {
            for (const echo of this.asArray(value.message_echoes)) {
              const result = await this.handleEcho(
                event.id,
                channel,
                echo,
                options,
                this.contactOf(value.contacts, echo?.to, echo?.to_user_id),
              );
              if (result === 'created') outcome.echoes_created++;
              if (result === 'skipped') outcome.echoes_skipped++;
            }
            return;
          }
          for (const message of this.asArray(value.messages)) {
            const created = await this.handleMessage(
              event.id,
              channel,
              message,
              options,
              this.contactOf(
                value.contacts,
                message?.from,
                message?.from_user_id,
              ),
            );
            if (created) outcome.messages_created++;
          }
          for (const status of this.asArray(value.statuses)) {
            const applied = await this.handleStatus(channel.store_id, status);
            if (applied === 'missing') outcome.statuses_missing++;
            if (applied === 'applied') outcome.statuses_applied++;
          }
        },
      );
    }

    if (!handled) {
      await this.settle(
        eventId,
        'ignored',
        ignoredReasons.length
          ? [...new Set(ignoredReasons)].join('; ')
          : 'No WhatsApp channel for phone_number_id',
      );
      return { ...outcome, status: 'ignored' };
    }

    if (outcome.statuses_missing > 0 && options.allowStatusRetry) {
      return { ...outcome, status: 'retry' };
    }

    await this.settle(
      eventId,
      'processed',
      outcome.statuses_missing > 0
        ? `${outcome.statuses_missing} status(es) without a matching message`
        : null,
    );
    return outcome;
  }

  async markFailed(eventId: number, error: string): Promise<void> {
    await this.prisma.social_webhook_events.update({
      where: { id: eventId },
      data: { processing_status: 'failed', error: error.slice(0, 2000) },
    });
  }

  private async handleMessage(
    eventId: number,
    channel: WhatsappChannelRow,
    message: any,
    options: InboundProcessOptions,
    contact: WhatsappContact | null,
  ): Promise<boolean> {
    if (message?.type === 'system') {
      await this.applyUserIdChange(channel.store_id, message.system);
      // Without a phone it only tells the new id: there is nothing to show.
      if (!contact?.phone) return false;
      // Its `from_user_id` may still be the old one.
      contact = { ...contact, user_id: null, username: null };
    }
    // QUI-1517: an edit is handled as its original message with the new text.
    const editedAt = message?.type === 'edit' ? this.toDate(message.timestamp) : null;
    if (editedAt) message = asEditedOriginal(message);
    const wamid = typeof message?.id === 'string' ? message.id : null;
    if (!wamid || !contact || message.type === 'reaction') return false;

    const existing = await this.prisma.crm_messages.findUnique({
      where: {
        provider_provider_message_id: {
          provider: PROVIDER,
          provider_message_id: wamid,
        },
      },
    });
    if (existing) {
      if (editedAt) {
        await this.applyEdit(channel.store_id, existing, message, editedAt, contact);
      } else {
        await this.completeEditedFirst(channel, existing, message, options);
      }
      return false;
    }

    const sentAt = this.toDate(message.timestamp);
    const media = await this.collectMedia(channel, message, options);
    const opened = { created: false };
    const conversation = await this.findOrCreateConversation(
      channel,
      contact,
      opened,
    );

    // QUI-1216: the ad that opened the chat is saved before the message, so a
    // failed capture retries the whole event (the message row is what marks
    // the wamid as processed). The capture itself is idempotent.
    const referral = parseMetaAdReferral(message);
    if (referral) {
      await captureMetaAdReferral(this.prisma, {
        store_id: channel.store_id,
        conversation_id: conversation.id,
        customer_id: conversation.customer_id ?? null,
        provider_message_id: wamid,
        new_contact: opened.created && !conversation.customer_id,
        at: sentAt,
        referral,
      });
    }

    // QUI-1225: whether the customer writes for the first time in this chat.
    const isFirstMessage = !conversation.last_inbound_at;
    const body = this.extractBody(message);
    const optOut = this.optOutSource(message);
    let createdId: number;
    try {
      createdId = await this.prisma.$transaction(
        async (tx: Prisma.TransactionClient) => {
          const created = await tx.crm_messages.create({
            data: {
              store_id: channel.store_id,
              conversation_id: conversation.id,
              direction: 'inbound',
              channel: 'whatsapp',
              status: 'received',
              body,
              media: media
                ? (media as unknown as Prisma.InputJsonValue)
                : undefined,
              provider: PROVIDER,
              provider_message_id: wamid,
              webhook_event_id: eventId,
              sent_at: sentAt,
              created_at: sentAt,
              // Kept for the customer this chat is linked to later.
              ...(optOut ? { origin_key: optOut } : {}),
              ...(editedAt ? { edited_at: editedAt } : {}),
            },
          });
          // QUI-1225: the flows trigger commits with the message (a re-delivery
          // never creates the message again, so a flow starts once per message).
          await recordTriggerEvent(tx as never, 'whatsapp.message_received', {
            store_id: channel.store_id,
            message_id: created.id,
            conversation_id: conversation.id,
            customer_id: conversation.customer_id ?? null,
            text: body,
            contact_phone: contact.phone,
            is_first_message: isFirstMessage,
            // A flow can skip a customer who just asked to stop (review r1, H7).
            is_opt_out: isOptOutKeyword(body),
            received_at: sentAt,
          });
          return created.id;
        },
      );
    } catch (error) {
      // The original of an edit was stored meanwhile: the retry updates it.
      if ((error as { code?: string })?.code === 'P2002' && !editedAt) return false;
      throw error;
    }

    const latest = (current: Date | null | undefined) =>
      current && current > sentAt ? current : sentAt;
    const answered = await this.answeredFromPhone(conversation.id, sentAt);
    const saved = await this.prisma.crm_conversations.update({
      where: { id: conversation.id },
      data: {
        last_message_at: latest(conversation.last_message_at),
        last_inbound_at: latest(conversation.last_inbound_at),
        ...(answered ? {} : { unread_count: { increment: 1 } }),
        status: 'open',
        closed_at: null,
        social_channel_id: channel.id,
        // QUI-1256: the customer may rename their WhatsApp profile.
        ...(contact.name && contact.name !== conversation.contact_name
          ? { contact_name: contact.name }
          : {}),
        ...(await this.identityChanges(channel.store_id, conversation, contact)),
      },
    });

    if (conversation.customer_id) {
      await this.prisma.store_users.updateMany({
        where: {
          store_id: channel.store_id,
          user_id: conversation.customer_id,
        },
        data: { crm_last_contact_at: sentAt },
      });
    }

    // Asking to stop is only an opt-out, never an answer (QUI-1482).
    if (!optOut) await this.markCampaignReply(conversation.id, message, sentAt);

    if (optOut) {
      await this.optOutOfWhatsappMarketing(
        channel.store_id,
        contact.phone,
        // Read again: somebody may have linked the chat while this arrived.
        saved.customer_id ?? conversation.customer_id ?? null,
        sentAt,
        optOut,
      );
    }

    await this.events.publish({
      type: 'crm.message',
      store_id: channel.store_id,
      conversation_id: conversation.id,
      assigned_user_id: conversation.assigned_user_id ?? null,
      message_id: createdId,
      status: 'received',
      direction: 'inbound',
    });
    return true;
  }

  /**
   * A message the business sent from the WhatsApp Business app. The
   * customer is `to`. It is stored as a sent outbound message but never
   * bumps `last_inbound_at`: only a customer message opens the 24h window
   * (Meta). Who answers has read the chat, so what came before the echo stops
   * counting as unread (QUI-1537).
   * Without a phone, the customer is known by their user id (QUI-1257).
   * A person of the store wrote it, so the AI keeps quiet as after an answer
   * from the inbox.
   */
  private async handleEcho(
    eventId: number,
    channel: WhatsappChannelRow,
    echo: any,
    options: InboundProcessOptions,
    contact: WhatsappContact | null,
  ): Promise<'created' | 'duplicate' | 'skipped' | 'ignored'> {
    const editedAt = echo?.type === 'edit' ? this.toDate(echo.timestamp) : null;
    if (editedAt) echo = asEditedOriginal(echo);
    const wamid = typeof echo?.id === 'string' ? echo.id : null;
    if (!wamid) return 'ignored';
    if (!contact) return 'skipped';
    if (echo.type === 'reaction') return 'ignored';

    const existing = await this.prisma.crm_messages.findUnique({
      where: {
        provider_provider_message_id: {
          provider: PROVIDER,
          provider_message_id: wamid,
        },
      },
    });
    if (existing) {
      if (editedAt) {
        await this.applyEdit(channel.store_id, existing, echo, editedAt, contact);
      } else {
        await this.completeEditedFirst(channel, existing, echo, options);
      }
      return 'duplicate';
    }

    const sentAt = this.toDate(echo.timestamp);
    const media = await this.collectMedia(channel, echo, options);
    const conversation = await this.findOrCreateConversation(channel, contact);

    // Before the message: its row marks the echo as processed, so a failure
    // here retries the event instead of losing the silence. Idempotent.
    await this.agentState.humanReplied(
      channel.store_id,
      conversation.id,
      sentAt,
    );

    const lastMessageAt = conversation.last_message_at;
    const identity = await this.identityChanges(channel.store_id, conversation, contact);
    let createdId: number;
    try {
      // Together: once the message exists, a retry of the event skips it and
      // the badge would stay.
      createdId = await this.prisma.$transaction(
        async (tx: Prisma.TransactionClient) => {
          const created = await tx.crm_messages.create({
            data: {
              store_id: channel.store_id,
              conversation_id: conversation.id,
              direction: 'outbound',
              channel: 'whatsapp',
              status: 'sent',
              body: this.extractBody(echo),
              media: media
                ? (media as unknown as Prisma.InputJsonValue)
                : undefined,
              provider: PROVIDER,
              provider_message_id: wamid,
              webhook_event_id: eventId,
              sent_at: sentAt,
              created_at: sentAt,
              sent_by_user_id: null,
              ...(editedAt ? { edited_at: editedAt } : {}),
            },
          });
          await tx.crm_conversations.update({
            where: { id: conversation.id },
            data: {
              last_message_at:
                lastMessageAt && lastMessageAt > sentAt ? lastMessageAt : sentAt,
              ...identity,
            },
          });
          // An edit is not an answer; its original clears the badge on arrival.
          if (!editedAt) await this.markReadUntil(tx, conversation.id, sentAt);
          return created.id;
        },
      );
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2002' && !editedAt) return 'duplicate';
      throw error;
    }

    await this.events.publish({
      type: 'crm.message',
      store_id: channel.store_id,
      conversation_id: conversation.id,
      assigned_user_id: conversation.assigned_user_id ?? null,
      message_id: createdId,
      status: 'sent',
      direction: 'outbound',
    });
    return 'created';
  }

  /**
   * QUI-1537: the store answered from the phone at `answeredAt`, so only what
   * the customer wrote since then stays unread. Never raises the count: those
   * messages may have been read in Vendix already. Local only: Meta gets no
   * read receipt.
   */
  private async markReadUntil(
    tx: Prisma.TransactionClient,
    conversationId: number,
    answeredAt: Date,
  ): Promise<void> {
    // `gte`: Meta dates in whole seconds; in a tie the message stays unread.
    const pending = await tx.crm_messages.count({
      where: {
        conversation_id: conversationId,
        direction: 'inbound',
        created_at: { gte: answeredAt },
      },
    });
    await tx.crm_conversations.updateMany({
      where: { id: conversationId, unread_count: { gt: pending } },
      data: { unread_count: pending },
    });
  }

  /**
   * QUI-1537: a customer message can arrive after the echo that answered it
   * (Meta does not keep the order, and a failed event is retried later). Only
   * messages of the webhook carry `webhook_event_id`, so outbound ones are echoes.
   */
  private async answeredFromPhone(
    conversationId: number,
    sentAt: Date,
  ): Promise<boolean> {
    const echo = await this.prisma.crm_messages.findFirst({
      where: {
        conversation_id: conversationId,
        direction: 'outbound',
        webhook_event_id: { not: null },
        created_at: { gt: sentAt },
      },
      select: { id: true },
    });
    return !!echo;
  }

  /**
   * QUI-1517: the stored message takes the text its author left last and keeps
   * the one it had. Same row and date, so it stays in its place of the chat; an
   * edit is not a new message: no unread, no 24h window, no flow.
   */
  private async applyEdit(
    storeId: number,
    stored: crm_messages,
    message: any,
    editedAt: Date,
    contact: WhatsappContact,
  ): Promise<void> {
    const direction = stored.direction;
    if (stored.store_id !== storeId) {
      this.logger.warn(
        `Edit of message ${stored.id} arrived through a channel of another store (${storeId}); ignored`,
      );
      return;
    }
    const body = this.extractBody(message);
    // Meta may deliver again an edit, or an older one after the last.
    if (
      stored.edited_at &&
      (stored.edited_at > editedAt ||
        (stored.edited_at.getTime() === editedAt.getTime() && stored.body === body))
    ) {
      return;
    }

    const conversation = await this.prisma.crm_conversations.findUnique({
      where: { id: stored.conversation_id },
      select: { assigned_user_id: true, customer_id: true },
    });
    // Before the message: once it is saved, a retry finds nothing to apply.
    const optOut = direction === 'inbound' ? this.optOutSource(message) : null;
    if (optOut) {
      await this.optOutOfWhatsappMarketing(
        storeId,
        contact.phone,
        conversation?.customer_id ?? null,
        editedAt,
        optOut,
      );
    }

    const result = await this.prisma.crm_messages.updateMany({
      where: {
        id: stored.id,
        OR: [{ edited_at: null }, { edited_at: { lte: editedAt } }],
      },
      data: {
        body,
        edited_at: editedAt,
        // The notice of an unreadable edit is not something they wrote.
        ...(stored.body !== body && stored.body !== UNREADABLE_EDIT_BODY
          ? { body_before_edit: stored.body }
          : {}),
        ...(optOut ? { origin_key: optOut } : {}),
      },
    });
    if (result.count === 0) return;

    await this.events.publish({
      type: 'crm.message',
      store_id: storeId,
      conversation_id: stored.conversation_id,
      assigned_user_id: conversation?.assigned_user_id ?? null,
      message_id: stored.id,
      status: stored.status,
      direction,
    });
  }

  /**
   * QUI-1517: the original arrived after its edit, which already created the
   * row with the date of the edit. Adds what only the original brings: what it
   * said, its file, its real date and the ad that opened the chat. Also runs
   * on every re-delivery of a stored message; there the dates match and it
   * does nothing. The row goes last: until then, a retry starts over.
   */
  private async completeEditedFirst(
    channel: WhatsappChannelRow,
    stored: crm_messages,
    message: any,
    options: InboundProcessOptions,
  ): Promise<void> {
    const sentAt = this.toDate(message.timestamp);
    if (
      stored.store_id !== channel.store_id ||
      !stored.edited_at ||
      stored.created_at <= sentAt
    ) {
      return;
    }
    const inbound = stored.direction === 'inbound';
    const conversation = await this.prisma.crm_conversations.findUnique({
      where: { id: stored.conversation_id },
      select: { assigned_user_id: true, customer_id: true },
    });
    const media = stored.media
      ? null
      : await this.collectMedia(channel, message, options);

    const referral = inbound ? parseMetaAdReferral(message) : null;
    if (referral) {
      const earlier = await this.prisma.crm_messages.findFirst({
        where: {
          conversation_id: stored.conversation_id,
          id: { lt: stored.id },
        },
        select: { id: true },
      });
      await captureMetaAdReferral(this.prisma, {
        store_id: stored.store_id,
        conversation_id: stored.conversation_id,
        customer_id: conversation?.customer_id ?? null,
        provider_message_id: message.id,
        new_contact: !earlier && !conversation?.customer_id,
        at: sentAt,
        referral,
      });
    }

    if (inbound) {
      // The edit left its own date as the last message of the customer, and
      // the 24h window counts from there.
      const other = await this.prisma.crm_messages.findFirst({
        where: {
          conversation_id: stored.conversation_id,
          direction: 'inbound',
          id: { not: stored.id },
        },
        orderBy: { created_at: 'desc' },
        select: { created_at: true },
      });
      await this.prisma.crm_conversations.updateMany({
        where: {
          id: stored.conversation_id,
          last_inbound_at: stored.created_at,
        },
        data: {
          last_inbound_at:
            other && other.created_at > sentAt ? other.created_at : sentAt,
        },
      });
    }

    // Before the message, like the rest: a retry starts over.
    if (!inbound) {
      await this.prisma.$transaction((tx: Prisma.TransactionClient) =>
        this.markReadUntil(tx, stored.conversation_id, sentAt),
      );
    }

    const original = this.extractBody(message);
    await this.prisma.crm_messages.updateMany({
      where: { id: stored.id },
      data: {
        sent_at: sentAt,
        created_at: sentAt,
        ...(!stored.body_before_edit && original && original !== stored.body
          ? { body_before_edit: original }
          : {}),
        ...(media ? { media: media as unknown as Prisma.InputJsonValue } : {}),
      },
    });

    await this.events.publish({
      type: 'crm.message',
      store_id: stored.store_id,
      conversation_id: stored.conversation_id,
      assigned_user_id: conversation?.assigned_user_id ?? null,
      message_id: stored.id,
      status: stored.status,
      direction: stored.direction,
    });
  }

  /**
   * `message_template_status_update`: Meta approved, rejected, paused or
   * disabled a template. `entry.id` is the WABA; the template is matched by
   * its Meta id (fallback name + language) inside the channels of that WABA.
   * An unknown template is ignored: Meta also reports templates created
   * outside Vendix, which a later sync brings in.
   */
  private async handleTemplateStatusUpdate(
    wabaId: string | null,
    value: any,
  ): Promise<{ handled: true } | { handled: false; reason: string }> {
    if (!wabaId) {
      return {
        handled: false,
        reason: 'message_template_status_update without waba id',
      };
    }
    const channels = await this.prisma.social_channels.findMany({
      where: { provider: PROVIDER, channel_type: 'whatsapp', waba_id: wabaId },
      select: { id: true, store_id: true },
    });
    if (!channels.length) {
      return {
        handled: false,
        reason: 'No WhatsApp channel for template WABA',
      };
    }

    const event = typeof value?.event === 'string' ? value.event : null;
    if (!event) {
      return {
        handled: false,
        reason: 'message_template_status_update without event',
      };
    }
    const status = normalizeWaTemplateStatus(event);
    const reason =
      typeof value.reason === 'string' && value.reason !== 'NONE'
        ? value.reason
        : null;
    const data = {
      status,
      rejection_reason: status === 'REJECTED' ? reason : null,
      synced_at: new Date(),
    };
    const metaId =
      value.message_template_id !== undefined &&
      value.message_template_id !== null
        ? String(value.message_template_id)
        : null;
    const name = value.message_template_name;
    const language = value.message_template_language;

    let matched = 0;
    for (const channel of channels) {
      const scope = {
        store_id: channel.store_id,
        social_channel_id: channel.id,
      };
      // QUI-1196 (D70): the status each template had BEFORE this update tells
      // a template that stops being approved (degrades its flows) from one
      // still in review (skipped silently, as before) and from one approved
      // again (its flows come back on their own).
      let previous: { id: number; status: string }[] = [];
      let count = 0;
      if (metaId) {
        ({ previous, count } = await this.updateTemplates({ ...scope, meta_template_id: metaId }, data));
      }
      if (count === 0 && typeof name === 'string' && typeof language === 'string') {
        // A local draft never sent to Meta only shares the name: keep it.
        // (`submit` stamps `submitted_at` before calling Meta, so a submit
        // still waiting for Meta's answer does match.)
        const where: Prisma.crm_message_templatesWhereInput = {
          ...scope,
          name,
          language,
          NOT: { status: 'DRAFT', submitted_at: null },
        };
        ({ previous, count } = await this.updateTemplates(where, {
          ...data,
          ...(metaId && { meta_template_id: metaId }),
        }));
      }
      matched += count;
      if (count > 0) this.announceTemplateStatus(channel.store_id, status, previous);
    }
    if (!matched) {
      this.logger.debug(
        `Template status update for unknown template ${metaId ?? name} (WABA ${wabaId})`,
      );
    }
    return { handled: true };
  }

  /**
   * Updates the templates and returns the status each had just before, read
   * under a row lock in the same transaction (QUI-1196): two webhooks
   * of the same template out of order never both read the old status, so a
   * flow is not degraded or restored twice. If that fails the status update
   * still stands, without announcing anything.
   */
  private async updateTemplates(
    where: Prisma.crm_message_templatesWhereInput,
    data: Prisma.crm_message_templatesUpdateManyMutationInput,
  ): Promise<{ previous: { id: number; status: string }[]; count: number }> {
    try {
      return await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        const ids = (await tx.crm_message_templates.findMany({ where, select: { id: true } })).map(
          (row) => row.id,
        );
        const previous = ids.length
          ? await tx.$queryRaw<{ id: number; status: string }[]>`
              SELECT id, status FROM crm_message_templates WHERE id IN (${Prisma.join(ids)}) FOR UPDATE`
          : [];
        const { count } = await tx.crm_message_templates.updateMany({ where, data });
        return { previous, count };
      });
    } catch (error) {
      this.logger.warn(`Template statuses not read: ${(error as Error)?.message}`);
      const { count } = await this.prisma.crm_message_templates.updateMany({ where, data });
      return { previous: [], count };
    }
  }

  /**
   * QUI-1196 (S1.9, D70): a template that WAS approved and stops being
   * approved sends its customer flows to «Requiere atención»; one approved
   * again clears that attention. A template that was never approved changes
   * nothing: sending skips it silently, as before. Best effort: the status
   * update itself stands.
   */
  private announceTemplateStatus(
    store_id: number,
    status: string,
    previous: { id: number; status: string }[],
  ): void {
    if (status === 'APPROVED') {
      const template_ids = previous.filter((row) => row.status !== 'APPROVED').map((row) => row.id);
      if (!template_ids.length) return;
      this.eventEmitter.emit(NOTIFICATION_FLOW_WHATSAPP_RESTORED, {
        store_id,
        reason: 'template_not_approved',
        template_ids,
      } satisfies NotificationFlowWhatsappRestoredEvent);
      return;
    }
    const template_ids = previous.filter((row) => row.status === 'APPROVED').map((row) => row.id);
    if (!template_ids.length) return;
    this.eventEmitter.emit(NOTIFICATION_FLOW_WHATSAPP_DEGRADED, {
      store_id,
      reason: 'template_not_approved',
      template_ids,
      was_approved: true,
    } satisfies NotificationFlowWhatsappDegradedEvent);
  }

  /**
   * `account_update`: the merchant (or Meta) disconnected the number. Matches
   * by `waba_info.waba_id` only: `entry.id` is the partner business id here,
   * not the WABA. The worker has no tenant context, so the lookup is
   * unscoped, like the phone lookup of the other fields.
   */
  private async handleAccountUpdate(
    value: any,
  ): Promise<
    | { handled: true; disconnected: number }
    | { handled: false; disconnected: 0; reason: string }
  > {
    const event = typeof value?.event === 'string' ? value.event : null;
    const wabaId = value?.waba_info?.waba_id;
    if (!wabaId) {
      return {
        handled: false,
        disconnected: 0,
        reason: 'account_update without waba_info.waba_id',
      };
    }
    if (event === 'ACCOUNT_RECONNECTED') {
      // Restoring the token needs a new onboarding from Vendix.
      this.logger.log(`WhatsApp account ${event} for WABA ${wabaId}`);
      return { handled: true, disconnected: 0 };
    }
    if (!event || !DISCONNECT_EVENTS.includes(event)) {
      return {
        handled: false,
        disconnected: 0,
        reason: `account_update event ${event ?? 'unknown'} is not handled`,
      };
    }

    const info = {
      event,
      reason: value.disconnection_info?.reason ?? null,
      initiated_by: value.disconnection_info?.initiated_by ?? null,
    };
    const channels = await this.prisma.social_channels.findMany({
      where: {
        provider: PROVIDER,
        channel_type: 'whatsapp',
        waba_id: String(wabaId),
        status: { not: 'disconnected' },
      },
      select: { id: true, store_id: true, metadata: true },
    });

    let disconnected = 0;
    for (const channel of channels) {
      const result = await this.prisma.social_channels.updateMany({
        where: {
          id: channel.id,
          provider: PROVIDER,
          channel_type: 'whatsapp',
          status: { not: 'disconnected' },
        },
        data: buildWhatsappDisconnectData(
          channel.metadata as Record<string, unknown> | null,
          {
            last_error: resolveWhatsappDisconnectionMessage(info),
            disconnection: { ...info, at: new Date().toISOString() },
          },
        ),
      });
      if (result.count > 0) {
        disconnected++;
        this.logger.log(
          `WhatsApp channel ${channel.id} (store ${channel.store_id}) disconnected by ${event}`,
        );
        // QUI-1196 (S1.9): customer flows with WhatsApp go to «Requiere atención».
        this.eventEmitter.emit(NOTIFICATION_FLOW_WHATSAPP_DEGRADED, {
          store_id: channel.store_id,
          reason: 'whatsapp_disconnected',
        } satisfies NotificationFlowWhatsappDegradedEvent);
      }
    }
    if (disconnected === 0) {
      return {
        handled: false,
        disconnected: 0,
        reason: 'No connected WhatsApp channel for waba_id',
      };
    }
    return { handled: true, disconnected };
  }

  private async findOrCreateConversation(
    channel: WhatsappChannelRow,
    contact: WhatsappContact,
    opened?: { created: boolean },
  ) {
    const where = this.conversationKey(channel.store_id, contact.address);
    const existing = await this.findConversation(channel.store_id, contact);
    if (existing) {
      if (existing.customer_id) return existing;
      const customerId = await this.findCustomer(channel.store_id, contact);
      if (!customerId) return existing;
      // QUI-1256: only an unlinked conversation is linked, so a customer a
      // person chose meanwhile is never replaced.
      const linked = await linkConversationToCustomer(this.prisma, {
        store_id: channel.store_id,
        conversation_id: existing.id,
        customer_id: customerId,
      });
      if (!linked) {
        return (
          (await this.prisma.crm_conversations.findUnique({
            where: { id: existing.id },
          })) ?? existing
        );
      }
      // QUI-1216: a chat that came from an ad gives its origin to the
      // customer linked later (only when the customer had none).
      if (existing.ad_id) {
        await assignCustomerAdOrigin(
          this.prisma,
          channel.store_id,
          customerId,
          existing.ad_id,
          existing.ad_referred_at ?? existing.created_at,
        );
      }
      return { ...existing, customer_id: customerId };
    }

    const customerId = await this.findCustomer(channel.store_id, contact);
    try {
      const created = await this.prisma.crm_conversations.create({
        data: {
          store_id: channel.store_id,
          social_channel_id: channel.id,
          channel: 'whatsapp',
          contact_address: contact.address,
          contact_name: contact.name,
          wa_user_id: contact.user_id,
          contact_username: contact.username,
          customer_id: customerId,
          status: 'open',
        },
      });
      if (opened) opened.created = true;
      return created;
    } catch (error) {
      if ((error as { code?: string })?.code !== 'P2002') throw error;
      const raced = await this.prisma.crm_conversations.findUnique({ where });
      if (!raced) throw error;
      return raced;
    }
  }

  private conversationKey(storeId: number, address: string) {
    return {
      store_id_channel_contact_address: {
        store_id: storeId,
        channel: 'whatsapp' as const,
        contact_address: address,
      },
    };
  }

  /**
   * QUI-1257: the chat of this person. The phone decides. Without a chat by
   * phone, the one they opened hiding it (same user id) takes the number, so it
   * goes on in one chat. Without a phone, any chat with that user id: the one
   * they had when the number was visible keeps being answered by number.
   */
  private async findConversation(storeId: number, contact: WhatsappContact) {
    if (contact.phone) {
      const byPhone = await this.prisma.crm_conversations.findUnique({
        where: this.conversationKey(storeId, contact.phone),
      });
      if (byPhone || !contact.user_id) return byPhone;
      const hidden = await this.prisma.crm_conversations.findUnique({
        where: this.conversationKey(storeId, contact.user_id),
      });
      if (!hidden) return null;
      try {
        return await this.prisma.crm_conversations.update({
          where: { id: hidden.id },
          data: { contact_address: contact.phone },
        });
      } catch (error) {
        // A chat with that phone appeared meanwhile: that one is used.
        if ((error as { code?: string })?.code !== 'P2002') throw error;
        return this.prisma.crm_conversations.findUnique({
          where: this.conversationKey(storeId, contact.phone),
        });
      }
    }
    return this.prisma.crm_conversations.findFirst({
      where: {
        store_id: storeId,
        channel: 'whatsapp',
        wa_user_id: contact.user_id,
      },
      orderBy: [
        { last_message_at: { sort: 'desc', nulls: 'last' } },
        { id: 'desc' },
      ],
    });
  }

  /**
   * User id and user name the person writes with now. A user name that moved to
   * somebody else leaves the chat that had it: it would point to two people.
   */
  private async identityChanges(
    storeId: number,
    conversation: {
      id: number;
      wa_user_id?: string | null;
      contact_username?: string | null;
    },
    contact: WhatsappContact,
  ): Promise<{ wa_user_id?: string; contact_username?: string | null }> {
    if (!contact.user_id) return {};
    const changed = contact.username !== (conversation.contact_username ?? null);
    if (changed && contact.username) {
      await this.prisma.crm_conversations.updateMany({
        where: {
          store_id: storeId,
          contact_username: contact.username,
          id: { not: conversation.id },
          NOT: { wa_user_id: contact.user_id },
        },
        data: { contact_username: null },
      });
    }
    return {
      ...(contact.user_id !== conversation.wa_user_id
        ? { wa_user_id: contact.user_id }
        : {}),
      ...(changed ? { contact_username: contact.username } : {}),
    };
  }

  /** Meta gives a new user id to who changes their number: same person, same chat. */
  private async applyUserIdChange(storeId: number, system: any): Promise<void> {
    const previous = system?.previous_user_id;
    const current = system?.user_id;
    if (!isWhatsappUserId(previous) || !isWhatsappUserId(current)) return;
    await this.prisma.crm_conversations.updateMany({
      where: { store_id: storeId, channel: 'whatsapp', wa_user_id: previous },
      data: { wa_user_id: current },
    });
    try {
      await this.prisma.crm_conversations.updateMany({
        where: { store_id: storeId, channel: 'whatsapp', contact_address: previous },
        data: { contact_address: current },
      });
    } catch (error) {
      // They already wrote with the new id: both chats stay.
      if ((error as { code?: string })?.code !== 'P2002') throw error;
    }
  }

  /**
   * "BAJA"/"STOP" stops WhatsApp marketing from this store (PLAN-CRM §6). An
   * unlinked conversation opts out every customer of the store with that
   * phone: opting out too many is safe, messaging the wrong one is not. Who is
   * not a customer yet is opted out when linked (`linkConversationToCustomer`).
   * Conversational replies from the inbox are not affected.
   */
  private async optOutOfWhatsappMarketing(
    storeId: number,
    phone: string | null,
    customerId: number | null,
    at: Date,
    source: OptOutOrigin,
  ): Promise<void> {
    const ids = customerId
      ? [customerId]
      : phone
        ? await this.customersByPhone(storeId, phone, 20)
        : [];
    if (!ids.length) return;
    // QUI-1217 (8B): each opt-out is written to the consent history.
    let count = 0;
    for (const id of ids) {
      const changed = await recordConsentChanges(this.prisma, {
        store_id: storeId,
        customer_id: id,
        changes: { whatsapp: 'opted_out' },
        source,
        actor_user_id: null,
        at,
      });
      if (changed.length) count += 1;
    }
    if (count > 0) {
      this.logger.log(
        `WhatsApp marketing opt-out (${source}) from ${maskAddress(phone)} in store ${storeId} (${count} customer(s))`,
      );
    }
  }

  /**
   * QUI-1217: the message unsubscribes from marketing when its whole text is
   * an opt-out keyword («BAJA», «STOP», «No más»…) or it is the template's
   * opt-out button (its text or payload).
   */
  private optOutSource(message: any): OptOutOrigin | null {
    const isButton =
      message?.type === 'button' ||
      (message?.type === 'interactive' && !!message.interactive?.button_reply);
    const payload: unknown =
      message?.button?.payload ?? message?.interactive?.button_reply?.id ?? null;
    const body = this.extractBody(message);
    if (isButton) {
      return isOptOutKeyword(body) ||
        (typeof payload === 'string' && isOptOutKeyword(payload))
        ? 'whatsapp_button'
        : null;
    }
    return isOptOutKeyword(body) ? 'whatsapp_keyword' : null;
  }

  /**
   * QUI-1217 (decision 9C): a customer «responded» to a campaign message when
   * any message of theirs but an opt-out arrives within 72 h of it, or they
   * tap a button of that template (the reply quotes it in `context.id`, at any
   * time). Only the first reply is kept.
   */
  private async markCampaignReply(
    conversationId: number,
    message: any,
    at: Date,
  ): Promise<void> {
    const quoted =
      typeof message?.context?.id === 'string' ? message.context.id : null;
    const since = new Date(at.getTime() - CAMPAIGN_REPLY_WINDOW_MS);
    await this.prisma.crm_messages.updateMany({
      where: {
        conversation_id: conversationId,
        direction: 'outbound',
        campaign_id: { not: null },
        replied_at: null,
        OR: [
          { sent_at: { gte: since, lte: at } },
          ...(quoted
            ? [{ provider: PROVIDER, provider_message_id: quoted }]
            : []),
        ],
      },
      data: { replied_at: at },
    });
  }

  /**
   * Who the message is from (or, in an echo, to): phone, user id, user name and
   * profile name, the last two from the `contacts` of the payload. Control
   * characters of the name are dropped. Null without phone nor user id.
   */
  private contactOf(
    contacts: unknown,
    rawPhone: unknown,
    rawUserId: unknown,
  ): WhatsappContact | null {
    const phone = typeof rawPhone === 'string' ? toE164(rawPhone) : null;
    const userId = isWhatsappUserId(rawUserId) ? rawUserId : null;
    const address = phone ?? userId;
    if (!address) return null;
    const entry = this.asArray(contacts).find(
      (item) =>
        (phone && toE164(item?.wa_id) === phone) ||
        (userId && item?.user_id === userId),
    );
    const name: unknown = entry?.profile?.name;
    const clean =
      typeof name === 'string'
        ? name
            .replace(/\p{Cc}/gu, ' ')
            .replace(/\s+/g, ' ')
            .trim()
        : '';
    const username = normalizeWhatsappUsername(
      typeof entry?.profile?.username === 'string'
        ? entry.profile.username
        : null,
    );
    return {
      address,
      phone,
      user_id: userId,
      username: isWhatsappUsername(username) ? username : null,
      name:
        [...clean].slice(0, CONTACT_NAME_MAX_LENGTH).join('').trim() || null,
    };
  }

  /**
   * The only customer of the store with that phone or, when nobody has it, with
   * that WhatsApp user name.
   */
  private async findCustomer(
    storeId: number,
    contact: WhatsappContact,
  ): Promise<number | null> {
    const identifiers: ContactIdentifier[] = [
      ...(contact.phone ? [{ kind: 'phone' as const, value: contact.phone }] : []),
      ...(contact.username
        ? [{ kind: 'whatsapp_username' as const, value: contact.username }]
        : []),
    ];
    const match = await findOnlyStoreCustomer(this.prisma, storeId, identifiers);
    if (match.ambiguous) {
      this.logger.warn(
        `Several customers of store ${storeId} share ${maskAddress(contact.address)}; conversation left unlinked`,
      );
    }
    return match.customer_id;
  }

  /**
   * Up to `limit` people of the store whose phone matches the sender. Wider
   * than the customer link on purpose: it only serves the marketing opt-out,
   * where including somebody else is safe and missing the sender is not.
   */
  private async customersByPhone(
    storeId: number,
    contact: string,
    limit: number,
  ): Promise<number[]> {
    const digits = contact.replace(/\D/g, '');
    const rows = await this.prisma.$queryRaw<Array<{ user_id: number }>>(
      Prisma.sql`
        SELECT DISTINCT su.user_id
        FROM store_users su
        JOIN users u ON u.id = su.user_id
        CROSS JOIN LATERAL (
          SELECT regexp_replace(u.phone, '\\D', '', 'g') AS phone_digits
        ) p
        WHERE su.store_id = ${storeId}::int
          AND u.phone IS NOT NULL
          AND (
            p.phone_digits = ${digits}::text
            OR (
              length(p.phone_digits) >= 8
              AND length(${digits}::text) - length(p.phone_digits) BETWEEN 1 AND 3
              AND right(${digits}::text, length(p.phone_digits)) = p.phone_digits
            )
          )
        LIMIT ${limit}
      `,
    );
    return rows.map((row) => Number(row.user_id));
  }

  private async handleStatus(
    storeId: number,
    status: any,
  ): Promise<'applied' | 'unchanged' | 'missing' | 'ignored'> {
    const target = status?.status;
    const wamid = status?.id;
    if (!STATUS_PREDECESSORS[target] || typeof wamid !== 'string') {
      return 'ignored';
    }

    const message = await this.prisma.crm_messages.findUnique({
      where: {
        provider_provider_message_id: {
          provider: PROVIDER,
          provider_message_id: wamid,
        },
      },
    });
    if (!message) {
      // QUI-1379: los avisos a destinatarios externos no van a la bandeja.
      const notice = await applyNoticeWhatsappStatus(
        this.prisma,
        storeId,
        wamid,
        target,
        this.toDate(status.timestamp),
        mapMetaErrorCode(status.errors?.[0]?.code).retryable,
      );
      return notice ? 'applied' : 'missing';
    }
    if (message.store_id !== storeId) {
      this.logger.warn(
        `Status for message ${message.id} arrived through a channel of another store (${storeId}); ignored`,
      );
      return 'ignored';
    }

    const predecessors = STATUS_PREDECESSORS[target];
    if (!predecessors.includes(message.status)) return 'unchanged';

    const data: Record<string, unknown> = {
      status: target,
      [STATUS_TIMESTAMP[target]]: this.toDate(status.timestamp),
    };
    if (target === 'failed') {
      const error = status.errors?.[0];
      const metaCode = typeof error?.code === 'number' ? error.code : undefined;
      data.error_code = mapMetaErrorCode(metaCode).code;
      const detail =
        error?.error_data?.details ||
        error?.message ||
        error?.title ||
        'Delivery failed';
      data.error_message =
        metaCode !== undefined ? `[${metaCode}] ${detail}` : detail;
    }

    const result = await this.prisma.crm_messages.updateMany({
      where: { id: message.id, status: { in: predecessors as never } },
      data,
    });
    if (result.count === 0) return 'unchanged';

    await this.publishStatus(message, target);
    return 'applied';
  }

  /** Best effort: a lookup failure never fails the status update. */
  private async publishStatus(
    message: { id: number; store_id: number; conversation_id: number },
    status: string,
  ): Promise<void> {
    try {
      const conversation = await this.prisma.crm_conversations.findUnique({
        where: { id: message.conversation_id },
        select: { assigned_user_id: true },
      });
      await this.events.publish({
        type: 'crm.message',
        store_id: message.store_id,
        conversation_id: message.conversation_id,
        assigned_user_id: conversation?.assigned_user_id ?? null,
        message_id: message.id,
        status,
        direction: 'outbound',
      });
    } catch (error) {
      this.logger.warn(
        `Could not publish status ${status} of message ${message.id}: ${(error as Error)?.message}`,
      );
    }
  }

  private async collectMedia(
    channel: WhatsappChannelRow,
    message: any,
    options: InboundProcessOptions,
  ): Promise<StoredMedia[] | null> {
    const type = MEDIA_TYPES.find((candidate) => candidate === message?.type);
    const payload = type ? message[type] : null;
    if (!type || !payload?.id) return null;

    const media: StoredMedia = {
      type,
      media_id: String(payload.id),
      ...(payload.mime_type ? { mime: payload.mime_type } : {}),
      ...(payload.filename ? { filename: payload.filename } : {}),
    };

    try {
      const resolved = await this.messaging.toResolvedChannel(channel);
      await this.copyMediaToS3(channel.store_id, resolved, media);
    } catch (error) {
      const reason = (error as Error)?.message ?? 'unknown';
      if (!options.isLastAttempt) {
        throw new Error(`Could not store media ${media.media_id}: ${reason}`);
      }
      this.logger.warn(
        `Keeping message without media ${media.media_id} (store ${channel.store_id}): ${reason}`,
      );
      media.error = 'download_failed';
    }
    return [media];
  }

  /** Stores the file and writes its key, size and thumbnail on `media`. */
  private async copyMediaToS3(
    storeId: number,
    channel: ResolvedChannel,
    media: StoredMedia,
  ): Promise<void> {
    if (!channel.access_token) throw new Error('channel has no access token');
    const headers = { Authorization: `Bearer ${channel.access_token}` };

    const infoResponse = await this.fetchWithTimeout(
      `https://graph.facebook.com/${channel.graph_version}/${media.media_id}`,
      { headers },
    );
    if (!infoResponse.ok) {
      throw new Error(`media lookup answered HTTP ${infoResponse.status}`);
    }
    const info = (await infoResponse.json()) as {
      url?: string;
      mime_type?: string;
      file_size?: number;
    };
    if (!info.url) throw new Error('media lookup returned no url');
    if ((info.file_size ?? 0) > MAX_MEDIA_BYTES) {
      throw new Error(`media is larger than ${MAX_MEDIA_BYTES} bytes`);
    }

    const fileResponse = await this.fetchWithTimeout(info.url, { headers });
    if (!fileResponse.ok) {
      throw new Error(`media download answered HTTP ${fileResponse.status}`);
    }
    const buffer = Buffer.from(await fileResponse.arrayBuffer());
    if (buffer.length > MAX_MEDIA_BYTES) {
      throw new Error(`media is larger than ${MAX_MEDIA_BYTES} bytes`);
    }

    const mime = info.mime_type || media.mime || 'application/octet-stream';
    media.mime = mime;
    const extension = EXTENSIONS[mime.split(';')[0].trim()] ?? 'bin';
    const folder = `${await this.storeBasePath(storeId)}/crm/whatsapp-media`;
    media.s3_key = await this.s3.uploadFile(
      buffer,
      `${folder}/${media.media_id}.${extension}`,
      mime,
    );
    media.size_bytes = buffer.length;

    if (THUMBNAIL_TYPES.includes(media.type) && mime.startsWith('image/')) {
      const thumbKey = await this.storeThumbnail(
        buffer,
        `${folder}/thumb_${media.media_id}.webp`,
      );
      if (thumbKey) media.thumb_key = thumbKey;
    }
  }

  /** Best effort: without a thumbnail the inbox shows the original. */
  private async storeThumbnail(
    file: Buffer,
    key: string,
  ): Promise<string | null> {
    try {
      const thumbnail = await whatsappMediaThumbnail(file);
      return await this.s3.uploadFile(thumbnail, key, THUMBNAIL_MIME);
    } catch (error) {
      this.logger.warn(
        `No thumbnail ${key}: ${(error as Error)?.message ?? 'unknown'}`,
      );
      return null;
    }
  }

  private async storeBasePath(storeId: number): Promise<string> {
    const store = await this.prisma.stores.findUnique({
      where: { id: storeId },
      select: {
        id: true,
        slug: true,
        organizations: { select: { id: true, slug: true } },
      },
    });
    if (!store?.organizations) throw new Error(`store ${storeId} not found`);
    return this.s3Path.buildStorePath(store.organizations, {
      id: store.id,
      slug: store.slug,
    });
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MEDIA_TIMEOUT_MS);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private extractBody(message: any): string | null {
    switch (message?.type) {
      case 'text':
        return message.text?.body ?? null;
      case 'edit':
        return UNREADABLE_EDIT_BODY;
      case 'button':
        return message.button?.text ?? null;
      case 'interactive':
        return (
          message.interactive?.button_reply?.title ??
          message.interactive?.list_reply?.title ??
          null
        );
      case 'location': {
        const { latitude, longitude, name } = message.location ?? {};
        return `[location] ${latitude},${longitude}${name ? ` ${name}` : ''}`;
      }
      default: {
        const type = MEDIA_TYPES.find(
          (candidate) => candidate === message?.type,
        );
        if (type) return message[type]?.caption ?? null;
        return `[${message?.type ?? 'unknown'}]`;
      }
    }
  }

  private extractChanges(
    payload: unknown,
  ): Array<{ field: WebhookField; value: any; waba_id: string | null }> {
    const entries = this.asArray((payload as { entry?: unknown })?.entry);
    return entries.flatMap((entry: any) =>
      this.asArray(entry?.changes)
        .filter(
          (change: any) =>
            HANDLED_FIELDS.includes(change?.field) && change.value,
        )
        .map((change: any) => ({
          field: change.field as WebhookField,
          value: change.value,
          waba_id: entry?.id ? String(entry.id) : null,
        })),
    );
  }

  private async settle(
    eventId: number,
    status: 'processed' | 'ignored',
    error: string | null,
  ) {
    await this.prisma.social_webhook_events.update({
      where: { id: eventId },
      data: { processing_status: status, processed_at: new Date(), error },
    });
  }

  private toDate(timestamp: unknown): Date {
    const seconds = Number(timestamp);
    return Number.isFinite(seconds) && seconds > 0
      ? new Date(seconds * 1000)
      : new Date();
  }

  private asArray(value: unknown): any[] {
    return Array.isArray(value) ? value : [];
  }
}
