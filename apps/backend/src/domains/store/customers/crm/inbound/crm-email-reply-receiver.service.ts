import { HttpException, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../../../../../common/redis/redis.module';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { S3Service } from '../../../../../common/services/s3.service';
import { CrmInboxEventsService } from '../../../../../messaging/events/crm-inbox-events.service';
import { DocumentEmailMimeService } from '../../../../received-documents/services/document-email-mime.service';
import { CRM_REPLY_MAILBOX_ADDRESS } from '../../../../../email/outbound-log/crm-reply-mailbox';
import {
  CONTACT_ADDRESS_MAX_LENGTH,
  isValidEmailAddress,
  maskEmail,
} from '../../../../../email/outbound-log/outbound-email-address';
import { findStoreCustomerIdByEmail } from '../../../../../email/outbound-log/outbound-email-conversation';
import { staffRecipientExcluder } from '../../../../../email/outbound-log/outbound-email-staff';
import { safeFilename } from '../../../../../email/outbound-log/outbound-email-recorder.service';
import {
  EMAIL_AUTO_REPLY_ORIGIN_KEY,
  type CrmEmailReplyDelivery,
  type CrmEmailReplyOutcome,
  type CrmEmailReplyReceiver,
} from './crm-email-reply.types';

/** `crm_messages.provider` of a received reply; its id is `<SES message id>:<mailbox id>`. */
export const CRM_EMAIL_INBOUND_PROVIDER = 'ses_email_inbound';
/** Providers of the outbound email rows a reply can point to (`In-Reply-To`). */
const OUTBOUND_EMAIL_PROVIDERS = ['ses_email', 'resend_email', 'sendgrid_email', 'console_email'];
/** Text kept in `crm_messages.body`; the quoted history makes replies long. */
export const REPLY_BODY_MAX_LENGTH = 20_000;
/** Same total as the outbound log: above it only the attachment metadata is kept. */
export const REPLY_ATTACHMENTS_MAX_BYTES = 10 * 1024 * 1024;
/**
 * r7 H9: the mailbox address travels in the Reply-To of every registered
 * email, so anyone who got one can write to it. Per mailbox and UTC day:
 * above {@link REPLY_DAILY_MAX_MESSAGES} replies are rejected, and above
 * {@link REPLY_DAILY_MAX_ATTACHMENT_BYTES} of attachments only their metadata
 * is kept. Real replies of a store stay far below both.
 */
export const REPLY_DAILY_MAX_MESSAGES = 1_000;
export const REPLY_DAILY_MAX_ATTACHMENT_BYTES = 200 * 1024 * 1024;
/** The daily keys outlive their day (UTC) so a late counter never restarts. */
const REPLY_QUOTA_TTL_SECONDS = 48 * 60 * 60;
/** RFC 5322 line limit, the size of `crm_messages.subject` (r5 H19). */
const SUBJECT_MAX_LENGTH = 998;
const FROM_ADDRESS_MAX_LENGTH = 254;

type ConversationRow = {
  id: number;
  customer_id: number | null;
  contact_address: string | null;
  assigned_user_id: number | null;
  last_message_at: Date | null;
  last_inbound_at: Date | null;
};
const CONVERSATION_SELECT = {
  id: true,
  customer_id: true,
  contact_address: true,
  assigned_user_id: true,
  last_message_at: true,
  last_inbound_at: true,
} as const;

/** A malformed mail (MIME rejection) is final; anything else is retried. */
function isTransient(error: unknown): boolean {
  if (error instanceof HttpException) {
    const response = error.getResponse() as { reason_code?: string } | string | null;
    return typeof response === 'object' && response?.reason_code === 'TECHNICAL_PROCESSING_ERROR';
  }
  return true;
}

/**
 * QUI-1198 P6: a customer's reply to `bandeja-<token>@<domain>` becomes an
 * inbound message of the store inbox. The token resolves the store (an
 * unknown token owns no tenant: nothing is recorded); the conversation is the
 * one of the email the customer answered (`In-Reply-To` / `References`,
 * searched only inside that store) or, failing that, the one of the sender's
 * address, created if missing (contacts that are not customers yet, S8).
 * The conversation is reopened and marked unread, like a WhatsApp message.
 *
 * Sender authentication (r2 H1): the `From` header is self-declared, and the
 * reply address is in every store email, so anyone can write to it. A mail
 * whose DMARC failed, or that neither SPF nor DKIM authenticated, is dropped.
 * The rest is kept with `sender_verified`: true only when DMARC and spam
 * passed and the sender is the conversation's own address; otherwise the card
 * reads «Remitente no verificado», so the advisor never takes it at face value.
 *
 * r7 H8: an unverified reply is shown, but it never vouches for a customer:
 * a new conversation is not linked to the customer with that address, and
 * the customer's last contact date does not move.
 *
 * r7 H1: a reply from the store's own team (staff of the organization, its
 * mailbox, a Vendix reception mailbox) is dropped: internal mail never lands
 * in the customer inbox.
 *
 * Dedupes by SES message id. A bad mail is dropped and logged, never thrown;
 * a database failure is thrown so the queue delivers the mail again.
 */
@Injectable()
export class CrmEmailReplyReceiverService implements CrmEmailReplyReceiver {
  private readonly logger = new Logger(CrmEmailReplyReceiverService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly mime: DocumentEmailMimeService,
    private readonly events: CrmInboxEventsService,
    @Optional() private readonly s3?: S3Service,
    @Optional() @Inject(REDIS_CLIENT) private readonly redis?: Redis,
  ) {}

  /**
   * r9 H14 (plan D131): `crm.email_replies_to_inbox` only decides the
   * Reply-To of the emails sent from now on. It is not read here on purpose:
   * a customer answering an email sent while it was on still writes to the
   * store's mailbox, and dropping that reply would lose it (nobody else
   * receives it).
   */
  async receive(delivery: CrmEmailReplyDelivery): Promise<CrmEmailReplyOutcome> {
    const alias = CRM_REPLY_MAILBOX_ADDRESS.exec(delivery.recipient);
    if (!alias) return { status: 'ignored' };
    const box = await this.prisma.crm_email_mailboxes.findFirst({
      where: { local_part: alias[1], domain: alias[2] },
      select: { id: true, store_id: true },
    });
    if (!box) return { status: 'ignored' };
    const storeId = box.store_id;
    // One SES mail can be addressed to the mailboxes of two stores: each one keeps its copy.
    const providerMessageId = `${delivery.ses_message_id}:${box.id}`;

    const facts = delivery.facts;
    if (facts.virus_status !== 'PASS' || facts.spam_status === 'FAIL') {
      this.logger.warn(`Inbox mailbox ${box.id}: reply dropped by the virus or spam verdict.`);
      return { status: 'rejected' };
    }
    if (!isSenderAuthenticated(facts)) {
      this.logger.warn(`Inbox mailbox ${box.id}: reply dropped, its sender is not authenticated (SPF/DKIM/DMARC).`);
      return { status: 'rejected' };
    }
    const seen = await this.prisma.crm_messages.findUnique({
      where: {
        provider_provider_message_id: {
          provider: CRM_EMAIL_INBOUND_PROVIDER,
          provider_message_id: providerMessageId,
        },
      },
      select: { id: true },
    });
    if (seen) return { status: 'duplicate' };

    let mail: Awaited<ReturnType<DocumentEmailMimeService['parse']>>;
    try {
      mail = await this.mime.parse(await delivery.openRaw(), delivery.signal);
    } catch (error) {
      if (isTransient(error)) throw error;
      this.logger.warn(`Inbox mailbox ${box.id}: reply could not be read.`);
      return { status: 'rejected' };
    }
    const sender = mail.sender.replace(/\s+/g, '').toLowerCase();
    if (!isValidEmailAddress(sender) || sender.length > CONTACT_ADDRESS_MAX_LENGTH) {
      this.logger.warn(`Inbox mailbox ${box.id}: reply without a valid sender.`);
      return { status: 'rejected' };
    }
    if (await staffRecipientExcluder(this.prisma, { store_id: storeId })(sender)) {
      this.logger.warn(
        `Inbox mailbox ${box.id}: reply from the store's own team (${maskEmail(sender)}) dropped.`,
      );
      return { status: 'rejected' };
    }
    const quota = await this.consumeDailyQuota(box.id, mail.parts);
    if (!quota.accepted) {
      this.logger.warn(
        `Inbox mailbox ${box.id}: daily limit of ${REPLY_DAILY_MAX_MESSAGES} replies reached; reply from ${maskEmail(sender)} dropped.`,
      );
      return { status: 'rejected' };
    }

    const receivedAt = new Date();
    // DMARC vouches for the From domain; the spam verdict for the content.
    const authenticated = facts.dmarc_status === 'PASS' && facts.spam_status === 'PASS';
    let conversation =
      (await this.answeredConversation(storeId, mail.thread_message_ids)) ??
      (await this.senderConversation(storeId, sender, receivedAt, authenticated));
    const senderVerified =
      authenticated && conversation.contact_address?.toLowerCase() === sender;
    if (!senderVerified) {
      this.logger.warn(
        `Inbox mailbox ${box.id}: reply from ${maskEmail(sender)} kept as an unverified sender.`,
      );
    } else if (!conversation.customer_id) {
      conversation = await this.linkToCustomer(storeId, conversation, sender);
    }

    let messageId: number;
    try {
      const created = await this.prisma.crm_messages.create({
        data: {
          store_id: storeId,
          conversation_id: conversation.id,
          direction: 'inbound',
          channel: 'email',
          status: 'received',
          body: mail.text.slice(0, REPLY_BODY_MAX_LENGTH) || null,
          subject: mail.subject.slice(0, SUBJECT_MAX_LENGTH) || null,
          provider: CRM_EMAIL_INBOUND_PROVIDER,
          provider_message_id: providerMessageId,
          from_address: sender.slice(0, FROM_ADDRESS_MAX_LENGTH),
          sender_verified: senderVerified,
          // QUI-1482: an automatic reply is shown, but nobody answered.
          ...(mail.auto_reply ? { origin_key: EMAIL_AUTO_REPLY_ORIGIN_KEY } : {}),
          sent_at: receivedAt,
          created_at: receivedAt,
        },
        select: { id: true },
      });
      messageId = created.id;
    } catch (error) {
      // A concurrent redelivery of the same mail already stored it.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        return { status: 'duplicate' };
      }
      throw error;
    }

    // The message exists from here on: nothing below can make the queue repeat it.
    try {
      const latest = (current: Date | null) =>
        current && current > receivedAt ? current : receivedAt;
      await this.prisma.crm_conversations.updateMany({
        where: { id: conversation.id, store_id: storeId },
        data: {
          last_message_at: latest(conversation.last_message_at),
          last_inbound_at: latest(conversation.last_inbound_at),
          unread_count: { increment: 1 },
          status: 'open',
          closed_at: null,
        },
      });
      // r7 H8: an unverified sender may not be the customer: no contact recorded.
      if (conversation.customer_id && senderVerified) {
        await this.prisma.store_users.updateMany({
          where: { store_id: storeId, user_id: conversation.customer_id },
          data: { crm_last_contact_at: receivedAt },
        });
      }
    } catch (error) {
      this.logger.error(
        `Inbox reply ${messageId} (store ${storeId}) stored but its conversation was not updated: ${errorMessage(error)}`,
      );
    }
    await this.storeAttachments(
      storeId,
      messageId,
      receivedAt,
      mail.parts,
      sender,
      quota.store_attachments,
    );
    await this.events.publish({
      type: 'crm.message',
      store_id: storeId,
      conversation_id: conversation.id,
      assigned_user_id: conversation.assigned_user_id,
      message_id: messageId,
      status: 'received',
      direction: 'inbound',
    });
    return { status: 'accepted', message_id: messageId, conversation_id: conversation.id };
  }

  /**
   * Conversation of the store email the customer answered. The search never
   * leaves the mailbox's store: an id of another store's email matches nothing.
   */
  private async answeredConversation(
    storeId: number,
    threadIds: string[],
  ): Promise<ConversationRow | null> {
    if (!threadIds.length) return null;
    const ids = threadIds.flatMap(threadIdVariants);
    const answered = await this.prisma.crm_messages.findFirst({
      where: {
        store_id: storeId,
        channel: 'email',
        direction: 'outbound',
        OR: [
          { provider: { in: OUTBOUND_EMAIL_PROVIDERS }, provider_message_id: { in: ids } },
          { provider_message_id_alt: { in: ids } },
        ],
        conversation: { store_id: storeId, channel: 'email' },
      },
      orderBy: { id: 'desc' },
      select: { conversation: { select: CONVERSATION_SELECT } },
    });
    return answered?.conversation ?? null;
  }

  /**
   * Conversation of the sender's address; a new contact gets an open one,
   * linked to the store customer with that address only when the sender is
   * authenticated (r7 H8).
   */
  private async senderConversation(
    storeId: number,
    address: string,
    at: Date,
    linkCustomer: boolean,
  ): Promise<ConversationRow> {
    const where = {
      store_id_channel_contact_address: {
        store_id: storeId,
        channel: 'email' as const,
        contact_address: address,
      },
    };
    const existing = await this.prisma.crm_conversations.findUnique({
      where,
      select: CONVERSATION_SELECT,
    });
    if (existing) return existing;
    const customerId = linkCustomer
      ? await findStoreCustomerIdByEmail(this.prisma, storeId, address)
      : null;
    try {
      return await this.prisma.crm_conversations.create({
        data: {
          store_id: storeId,
          customer_id: customerId,
          channel: 'email',
          contact_address: address,
          status: 'open',
          last_message_at: at,
        },
        select: CONVERSATION_SELECT,
      });
    } catch (error) {
      // Two mails of a new sender at once: the loser reads the winner's row.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const winner = await this.prisma.crm_conversations.findUnique({
          where,
          select: CONVERSATION_SELECT,
        });
        if (winner) return winner;
      }
      throw error;
    }
  }

  /**
   * QUI-1256: an existing conversation whose sender became a customer
   * meanwhile is linked now. Only while it has no customer, so one chosen by
   * a person stays. Best effort: the reply is kept either way.
   */
  private async linkToCustomer(
    storeId: number,
    conversation: ConversationRow,
    address: string,
  ): Promise<ConversationRow> {
    try {
      const customerId = await findStoreCustomerIdByEmail(this.prisma, storeId, address);
      if (!customerId) return conversation;
      const linked = await this.prisma.crm_conversations.updateMany({
        where: { id: conversation.id, store_id: storeId, customer_id: null },
        data: { customer_id: customerId },
      });
      return linked.count ? { ...conversation, customer_id: customerId } : conversation;
    } catch (error) {
      this.logger.warn(
        `Inbox conversation ${conversation.id} (store ${storeId}): customer lookup failed: ${errorMessage(error)}`,
      );
      return conversation;
    }
  }

  /**
   * r7 H9: counts the reply and its attachment bytes for the mailbox's UTC
   * day. Fails open: without Redis (or with Redis down) the reply is kept as
   * before, with the per-reply attachment limit.
   */
  private async consumeDailyQuota(
    mailboxId: number,
    parts: Array<{ bytes: Buffer }>,
  ): Promise<{ accepted: boolean; store_attachments: boolean }> {
    if (!this.redis) return { accepted: true, store_attachments: true };
    const bytes = parts.reduce((sum, part) => sum + part.bytes.length, 0);
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const messagesKey = `crm:inbox-replies:${mailboxId}:messages:${day}`;
    const bytesKey = `crm:inbox-replies:${mailboxId}:bytes:${day}`;
    try {
      const results = await this.redis
        .multi()
        .incr(messagesKey)
        .expire(messagesKey, REPLY_QUOTA_TTL_SECONDS)
        .incrby(bytesKey, bytes)
        .expire(bytesKey, REPLY_QUOTA_TTL_SECONDS)
        .exec();
      const messages = Number(results?.[0]?.[1] ?? 0);
      const totalBytes = Number(results?.[2]?.[1] ?? 0);
      return {
        accepted: messages <= REPLY_DAILY_MAX_MESSAGES,
        store_attachments: totalBytes <= REPLY_DAILY_MAX_ATTACHMENT_BYTES,
      };
    } catch (error) {
      this.logger.warn(
        `Inbox mailbox ${mailboxId}: daily reply counter unavailable, reply kept: ${errorMessage(error)}`,
      );
      return { accepted: true, store_attachments: true };
    }
  }

  /** Best effort: a storage failure keeps the metadata with `s3_key` null. */
  private async storeAttachments(
    storeId: number,
    messageId: number,
    at: Date,
    parts: Array<{ filename: string; content_type: string; bytes: Buffer }>,
    sender: string,
    withinDailyLimit: boolean,
  ): Promise<void> {
    if (!parts.length) return;
    const total = parts.reduce((sum, part) => sum + part.bytes.length, 0);
    const upload = withinDailyLimit && total <= REPLY_ATTACHMENTS_MAX_BYTES;
    if (!withinDailyLimit) {
      this.logger.warn(
        `Inbox reply ${messageId} (store ${storeId}): daily attachment limit reached, only their metadata is kept.`,
      );
    }
    const base = `stores/${storeId}/inbound-email/${at.getUTCFullYear()}/${String(
      at.getUTCMonth() + 1,
    ).padStart(2, '0')}/${messageId}`;
    const rows: Prisma.crm_message_attachmentsCreateManyInput[] = [];
    for (const [index, part] of parts.entries()) {
      let key: string | null = null;
      if (upload) {
        try {
          if (!this.s3) throw new Error('S3 storage not available');
          key = await this.s3.uploadFile(
            part.bytes,
            `${base}/att-${index + 1}-${safeFilename(part.filename)}`,
            part.content_type || 'application/octet-stream',
          );
        } catch (error) {
          this.logger.error(
            `Inbox reply ${messageId} (store ${storeId}, ${maskEmail(sender)}): attachment not stored: ${errorMessage(error)}`,
          );
        }
      }
      rows.push({
        store_id: storeId,
        message_id: messageId,
        filename: part.filename.slice(0, 255) || `adjunto-${index + 1}`,
        content_type: part.content_type.slice(0, 120) || 'application/octet-stream',
        size_bytes: part.bytes.length,
        s3_key: key,
      });
    }
    try {
      await this.prisma.crm_message_attachments.createMany({ data: rows });
    } catch (error) {
      this.logger.error(
        `Inbox reply ${messageId} (store ${storeId}): attachment metadata not stored: ${errorMessage(error)}`,
      );
    }
  }
}

/**
 * Minimum authentication to keep a reply: DMARC did not fail and SPF or DKIM
 * passed. A missing verdict counts as not passed.
 */
function isSenderAuthenticated(facts: CrmEmailReplyDelivery['facts']): boolean {
  if (facts.dmarc_status === 'FAIL') return false;
  return facts.spf_status === 'PASS' || facts.dkim_status === 'PASS';
}

/**
 * `id` and `<id>`, plus the SES message id when SES wrote the Message-ID the
 * customer saw (`<ses-id@email.amazonses.com>`): `provider_message_id` keeps
 * that SES id without the domain.
 */
function threadIdVariants(id: string): string[] {
  const variants = [id, `<${id}>`];
  const ses = /^([^@\s]+)@(?:[a-z0-9-]+\.)*amazonses\.com$/i.exec(id);
  if (ses) variants.push(ses[1]);
  return variants;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
