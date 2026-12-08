import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { promisify } from 'util';
import { gunzip } from 'zlib';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { S3Service } from '../../../../../common/services/s3.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { EmailService } from '../../../../../email/email.service';
import type {
  EmailAttachment,
  OutboundEmailBusinessRefType,
  OutboundEmailLogContext,
} from '../../../../../email/interfaces/email.interface';
import {
  isValidEmailAddress,
  maskEmail,
} from '../../../../../email/outbound-log/outbound-email-address';
import {
  DELIVERY_REASON_TEXT,
  DeliveryReasonCode,
} from '../../../../../email/outbound-log/delivery-reason';
import { CrmEmailResendLimiter } from './crm-email-resend-limiter';
import {
  InboxViewer,
  inboxVisibility,
  resolveInboxViewer,
} from './crm-inbox-viewer';

const gunzipAsync = promisify(gunzip);

/** Signed attachment and inline image URLs live this long (plan S12). */
export const SIGNED_URL_TTL_SECONDS = 300;
/** A stored body never decompresses beyond this (zip-bomb guard). */
export const MAX_PREVIEW_HTML_BYTES = 5 * 1024 * 1024;

const PERSON_SELECT = { id: true, first_name: true, last_name: true } as const;

const EMAIL_DETAIL_SELECT = {
  id: true,
  store_id: true,
  conversation_id: true,
  status: true,
  subject: true,
  origin: true,
  origin_key: true,
  origin_name: true,
  template_key: true,
  email_template_id: true,
  is_automatic: true,
  html_s3_key: true,
  storage_status: true,
  content_protected: true,
  status_reason_code: true,
  error_message: true,
  business_ref_type: true,
  business_ref_id: true,
  campaign_id: true,
  resent_from_message_id: true,
  created_at: true,
  sent_at: true,
  delivered_at: true,
  read_at: true,
  failed_at: true,
  bounced_at: true,
  sent_by: { select: PERSON_SELECT },
  campaign: { select: { id: true, name: true } },
  resent_from: { select: { id: true, created_at: true } },
  conversation: {
    select: {
      id: true,
      contact_address: true,
      customer_id: true,
      customer: { select: PERSON_SELECT },
    },
  },
  attachments: {
    select: {
      id: true,
      filename: true,
      content_type: true,
      size_bytes: true,
      content_id: true,
      s3_key: true,
    },
    orderBy: { id: 'asc' },
  },
} satisfies Prisma.crm_messagesSelect;

type EmailRow = Prisma.crm_messagesGetPayload<{
  select: typeof EMAIL_DETAIL_SELECT;
}>;

export type ResendBlockReason =
  | 'protected'
  | 'content_unavailable'
  | 'attachment_unavailable'
  | 'invalid_address';

/**
 * QUI-1198 · Emails sent to store customers, as recorded in the inbox:
 * detail, preview, attachments and resend (plan S7, S10, S12).
 *
 * Every read goes through `StorePrismaService` plus an explicit `store_id`
 * and the inbox visibility rule (without `store:crm_inbox:assign`, only
 * conversations assigned to the user). An email of another store, of a
 * hidden conversation, or a non-email message all answer the same 404.
 * S3 keys never leave the server: content is read here and attachments are
 * served through short-lived signed URLs.
 */
@Injectable()
export class CrmEmailsService {
  private readonly logger = new Logger(CrmEmailsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    private readonly email: EmailService,
    private readonly limiter: CrmEmailResendLimiter,
  ) {}

  async findOne(messageId: number) {
    const row = await this.findVisible(this.viewer(), messageId);
    const events = await this.prisma.crm_message_events.findMany({
      where: { message_id: row.id, store_id: row.store_id },
      select: {
        id: true,
        event_type: true,
        reason_code: true,
        reason_text: true,
        occurred_at: true,
      },
      orderBy: [{ occurred_at: 'asc' }, { id: 'asc' }],
    });
    const blocked = resendBlockReason(row);
    return {
      id: row.id,
      conversation_id: row.conversation_id,
      conversation: {
        id: row.conversation.id,
        contact_address: row.conversation.contact_address,
        customer: row.conversation.customer,
      },
      to_address: row.conversation.contact_address,
      subject: row.subject,
      status: row.status,
      status_reason_code: row.status_reason_code,
      status_reason: statusReasonText(row),
      origin: row.origin,
      origin_key: row.origin_key,
      origin_name: row.origin_name ?? row.campaign?.name ?? null,
      template_key: row.template_key,
      is_automatic: row.is_automatic,
      sent_by: row.sent_by,
      business_ref:
        row.business_ref_type && row.business_ref_id
          ? { type: row.business_ref_type, id: row.business_ref_id }
          : null,
      content_protected: isProtected(row),
      preview_available: !isProtected(row) && hasStoredBody(row),
      created_at: row.created_at,
      sent_at: row.sent_at,
      delivered_at: row.delivered_at,
      read_at: row.read_at,
      failed_at: row.failed_at,
      bounced_at: row.bounced_at,
      attachments: row.attachments.map((attachment) => ({
        id: attachment.id,
        filename: attachment.filename,
        content_type: attachment.content_type,
        size_bytes: attachment.size_bytes,
        inline: !!attachment.content_id,
        available: !isProtected(row) && !!attachment.s3_key,
      })),
      events,
      can_resend: blocked === null,
      resend_blocked_reason: blocked,
      resent_from: row.resent_from,
    };
  }

  /**
   * The HTML exactly as it was sent, with inline images (`cid:`) pointing to
   * signed URLs. The campaign open pixel is removed (viewing it from the
   * inbox is not the customer opening it) and scripts and meta refreshes are
   * dropped as defence in depth; the client still renders it inside a
   * sandboxed iframe.
   */
  async preview(messageId: number): Promise<{ html: string }> {
    const row = await this.findVisible(this.viewer(), messageId);
    if (isProtected(row)) {
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_CONTENT_PROTECTED);
    }
    if (!hasStoredBody(row)) {
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_CONTENT_UNAVAILABLE);
    }
    const html = await this.readHtml(row);
    const inline = new Map<string, string>();
    await Promise.all(
      row.attachments
        .filter((attachment) => attachment.content_id && attachment.s3_key)
        .map(async (attachment) => {
          try {
            inline.set(
              normalizeCid(attachment.content_id as string),
              await this.s3.getPresignedUrl(
                attachment.s3_key as string,
                SIGNED_URL_TTL_SECONDS,
              ),
            );
          } catch (error) {
            this.logger.warn(
              `Inline image ${attachment.id} of email ${row.id} not signed: ${errorMessage(error)}`,
            );
          }
        }),
    );
    return {
      html: rewriteInlineImages(
        stripActiveContent(removeOpenTrackingPixel(html)),
        inline,
      ),
    };
  }

  /**
   * Signed download URL of one attachment of a visible email of the store,
   * sent or received (a customer's reply to the inbox mailbox, QUI-1198 P6).
   */
  async attachmentUrl(messageId: number, attachmentId: number) {
    const row = await this.findVisible(this.viewer(), messageId, ['outbound', 'inbound']);
    const attachment = row.attachments.find((item) => item.id === attachmentId);
    if (!attachment) {
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_NOT_FOUND);
    }
    if (isProtected(row)) {
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_CONTENT_PROTECTED);
    }
    if (!attachment.s3_key) {
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_ATTACHMENT_UNAVAILABLE);
    }
    try {
      const url = await this.s3.getPresignedUrl(
        attachment.s3_key,
        SIGNED_URL_TTL_SECONDS,
        { downloadName: attachment.filename },
      );
      return {
        url,
        filename: attachment.filename,
        content_type: attachment.content_type,
        expires_in: SIGNED_URL_TTL_SECONDS,
      };
    } catch (error) {
      this.logger.error(
        `Attachment ${attachment.id} of email ${row.id} not signed: ${errorMessage(error)}`,
      );
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_ATTACHMENT_UNAVAILABLE);
    }
  }

  /**
   * Sends the same email (subject, HTML and attachments from S3) again to the
   * same recipient. The new send is recorded by the capture of
   * `EmailService` as a `resend` message linked to the original one.
   */
  async resend(messageId: number) {
    const viewer = this.viewer();
    const row = await this.findVisible(viewer, messageId);
    const blocked = resendBlockReason(row);
    if (blocked === 'protected') {
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_CONTENT_PROTECTED);
    }
    if (blocked) {
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_RESEND_UNAVAILABLE);
    }
    if (isMarketing(row) && (await this.optedOut(row))) {
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_RESEND_OPTED_OUT);
    }

    // Resends of a resend hang from the first email: one flat chain.
    const originalId = row.resent_from_message_id ?? row.id;
    const slot = await this.limiter.acquire(
      viewer.store_id,
      viewer.user_id,
      originalId,
    );
    if (slot !== 'ok') {
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_RESEND_RATE_LIMITED);
    }

    const [storedHtml, attachments, from] = await Promise.all([
      this.readHtml(row),
      this.readAttachments(row),
      this.sender(viewer.store_id),
    ]);
    // The campaign pixel carries the token of the original message: a resend
    // opened by the customer must not mark the original as opened.
    const html = removeOpenTrackingPixel(storedHtml);
    const to = row.conversation.contact_address;
    const subject = row.subject ?? '';
    const outbound_log_options = {
      outbound_log: resendLog(row, viewer, originalId),
    };
    const result = attachments.length
      ? await this.email.sendEmailWithAttachments(
          to,
          subject,
          html,
          attachments,
          undefined,
          from,
          outbound_log_options,
        )
      : await this.email.sendEmail(
          to,
          subject,
          html,
          undefined,
          from,
          outbound_log_options,
        );

    if (!result.success) {
      this.logger.error(
        `Resend of email ${row.id} (store ${viewer.store_id}, ${maskEmail(to)}) failed: ${result.error}`,
      );
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_RESEND_FAILED);
    }
    return {
      resent: true,
      to_address: to,
      resent_from_message_id: originalId,
      conversation_id: row.conversation_id,
    };
  }

  private viewer(): InboxViewer {
    return resolveInboxViewer(ErrorCodes.CRM_EMAIL_NOT_FOUND);
  }

  /** Email of the viewer's store in a conversation they can see; otherwise 404. */
  private async findVisible(
    viewer: InboxViewer,
    messageId: number,
    directions: Array<'outbound' | 'inbound'> = ['outbound'],
  ): Promise<EmailRow> {
    const row = await this.prisma.crm_messages.findFirst({
      where: {
        id: messageId,
        store_id: viewer.store_id,
        channel: 'email',
        direction: { in: directions },
        conversation: { store_id: viewer.store_id, ...inboxVisibility(viewer) },
      },
      select: EMAIL_DETAIL_SELECT,
    });
    if (!row) throw new VendixHttpException(ErrorCodes.CRM_EMAIL_NOT_FOUND);
    return row;
  }

  private async readHtml(row: EmailRow): Promise<string> {
    try {
      const compressed = await this.s3.downloadFile(row.html_s3_key as string);
      const html = await gunzipAsync(compressed, {
        maxOutputLength: MAX_PREVIEW_HTML_BYTES,
      });
      return html.toString('utf8');
    } catch (error) {
      this.logger.error(
        `Stored body of email ${row.id} (store ${row.store_id}) not readable: ${errorMessage(error)}`,
      );
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_CONTENT_UNAVAILABLE);
    }
  }

  private async readAttachments(row: EmailRow): Promise<EmailAttachment[]> {
    try {
      return await Promise.all(
        row.attachments.map(async (attachment) => ({
          filename: attachment.filename,
          contentType: attachment.content_type,
          content: await this.s3.downloadFile(attachment.s3_key as string),
          ...(attachment.content_id ? { cid: attachment.content_id } : {}),
        })),
      );
    } catch (error) {
      this.logger.error(
        `Attachments of email ${row.id} (store ${row.store_id}) not readable: ${errorMessage(error)}`,
      );
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_RESEND_UNAVAILABLE);
    }
  }

  /** Store name as sender and the organization email as `Reply-To`. */
  private async sender(
    storeId: number,
  ): Promise<{ name: string; email: string } | undefined> {
    const store = await this.prisma.stores.findFirst({
      where: { id: storeId },
      select: { name: true, organizations: { select: { email: true } } },
    });
    if (!store?.name) return undefined;
    return { name: store.name, email: store.organizations?.email ?? '' };
  }

  /** Marketing consent of THIS store for the customer of the conversation. */
  private async optedOut(row: EmailRow): Promise<boolean> {
    const customerId = row.conversation.customer_id;
    if (!customerId) return false;
    const link = await this.prisma.store_users.findFirst({
      where: { store_id: row.store_id, user_id: customerId },
      select: { email_consent: true },
    });
    return link?.email_consent === 'opted_out';
  }
}

export function resendBlockReason(row: {
  content_protected: boolean;
  storage_status: string | null;
  html_s3_key: string | null;
  attachments: Array<{ s3_key: string | null }>;
  conversation: { contact_address: string };
}): ResendBlockReason | null {
  if (isProtected(row)) return 'protected';
  if (!hasStoredBody(row)) return 'content_unavailable';
  if (row.attachments.some((attachment) => !attachment.s3_key)) {
    return 'attachment_unavailable';
  }
  if (!isValidEmailAddress(row.conversation.contact_address)) {
    return 'invalid_address';
  }
  return null;
}

function isProtected(row: {
  content_protected: boolean;
  storage_status: string | null;
}): boolean {
  return row.content_protected || row.storage_status === 'protected';
}

function hasStoredBody(row: {
  storage_status: string | null;
  html_s3_key: string | null;
}): boolean {
  return row.storage_status === 'stored' && !!row.html_s3_key;
}

/** Campaigns are marketing; a resend of a campaign keeps its origin key. */
function isMarketing(row: EmailRow): boolean {
  return (
    row.origin === 'campaign' ||
    row.campaign_id !== null ||
    row.origin_key === 'crm_campaign'
  );
}

function statusReasonText(row: EmailRow): string | null {
  const code = row.status_reason_code;
  if (code && code in DELIVERY_REASON_TEXT) {
    return DELIVERY_REASON_TEXT[code as DeliveryReasonCode];
  }
  return row.status === 'failed' || row.status === 'bounced'
    ? row.error_message
    : null;
}

function resendLog(
  row: EmailRow,
  viewer: InboxViewer,
  originalId: number,
): OutboundEmailLogContext {
  return {
    store_id: viewer.store_id,
    origin: 'resend',
    origin_key: row.origin_key ?? 'crm_resend',
    ...(row.origin_name ? { origin_name: row.origin_name } : {}),
    ...(row.template_key ? { template_key: row.template_key } : {}),
    ...(row.email_template_id ? { email_template_id: row.email_template_id } : {}),
    ...(row.conversation.customer_id
      ? { customer_id: row.conversation.customer_id }
      : {}),
    ...(row.business_ref_type && row.business_ref_id
      ? {
          business_ref: {
            type: row.business_ref_type as OutboundEmailBusinessRefType,
            id: row.business_ref_id,
          },
        }
      : {}),
    sent_by_user_id: viewer.user_id,
    resent_from_message_id: originalId,
  };
}

function normalizeCid(cid: string): string {
  return cid.trim().replace(/^<|>$/g, '').toLowerCase();
}

/** `src="cid:logo"` → signed URL; unknown ids are left untouched. */
export function rewriteInlineImages(
  html: string,
  urls: Map<string, string>,
): string {
  if (!urls.size) return html;
  return html.replace(
    /(["'(])cid:([^"')\s]+)/gi,
    (match, quote: string, cid: string) => {
      const url = urls.get(normalizeCid(decodeCid(cid)));
      if (!url) return match;
      // Inside an attribute the URL is HTML-escaped; inside CSS `url(` it is not.
      return `${quote}${quote === '(' ? url : escapeAttribute(url)}`;
    },
  );
}

/**
 * Removes the campaign open-tracking pixel (`/public/crm/open?t=...`, see
 * `CrmUnsubscribeService.openUrl`): loading it marks the message as opened.
 */
export function removeOpenTrackingPixel(html: string): string {
  return html.replace(
    /<img\b[^>]*\bsrc\s*=\s*["']?[^"'\s>]*\/public\/crm\/open\?[^>]*>/gi,
    '',
  );
}

/** Removes scripts, frames and meta refreshes; markup and styles stay. */
export function stripActiveContent(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script\b[^>]*\/?>/gi, '')
    .replace(/<(iframe|frame|object|embed)\b[\s\S]*?(<\/\1\s*>|\/>)/gi, '')
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh[^>]*>/gi, '');
}

function decodeCid(cid: string): string {
  try {
    return decodeURIComponent(cid);
  } catch {
    return cid;
  }
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
