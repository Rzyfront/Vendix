import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { promisify } from 'util';
import { gunzip } from 'zlib';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { S3Service } from '../../../../../common/services/s3.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { escapeLikePattern, literalSearchLength } from '../../../../../common/utils/email.util';
import { EmailService } from '../../../../../email/email.service';
import { AuditAction, AuditService } from '../../../../../common/audit/audit.service';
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
  emailAttachmentDescription,
  emailNoticeLabel,
} from '../../../../../email/outbound-log/email-notice-label';
import { PERMANENT_BOUNCE_REASON_CODES } from '../../../../../email/outbound-log/delivery-reason';
import { rewriteHtmlTags } from '../../../../../email/outbound-log/html-tag-scan';
import { CrmEmailResendLimiter } from './crm-email-resend-limiter';
import {
  EMAIL_ASSETS_PATH,
  publicApiBaseUrl,
} from '../../../template-flows/email-asset-url.service';
import { buildReportBuffer } from '../../../../../common/reports/report-builder';
import { buildReportFilename } from '../../../../../common/reports/report-response.util';
import type { ReportColumn } from '../../../../../common/reports/report-column.types';
import { resolveStoreTimezone } from '../../../../../common/utils/store-timezone.util';
import {
  CrmEmailOrigin,
  emailDateWhere,
  emailStatusWhere,
  resolveCreatedRange,
  statusReasonText,
} from './crm-email-filters';
import { CrmEmailsFilterDto, CrmEmailsQueryDto } from './dto/crm-emails.dto';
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
/** Rows of one Excel export (plan S10); above it the store narrows the filters. */
export const MAX_EXPORT_ROWS = 10_000;
const DEFAULT_PAGE_SIZE = 25;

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
      description: true,
    },
    orderBy: { id: 'asc' },
  },
} satisfies Prisma.crm_messagesSelect;

type EmailRow = Prisma.crm_messagesGetPayload<{
  select: typeof EMAIL_DETAIL_SELECT;
}>;

/** One row of the flat list and of the export: no body, HTML or S3 key. */
const EMAIL_LIST_SELECT = {
  id: true,
  conversation_id: true,
  status: true,
  subject: true,
  origin: true,
  origin_key: true,
  origin_name: true,
  template_key: true,
  is_automatic: true,
  status_reason_code: true,
  error_message: true,
  resent_from_message_id: true,
  created_at: true,
  sent_at: true,
  delivered_at: true,
  read_at: true,
  failed_at: true,
  bounced_at: true,
  sent_by: { select: PERSON_SELECT },
  campaign: { select: { name: true } },
  conversation: {
    select: {
      id: true,
      contact_address: true,
      customer: { select: PERSON_SELECT },
    },
  },
  _count: { select: { attachments: true } },
} satisfies Prisma.crm_messagesSelect;

type EmailListRow = Prisma.crm_messagesGetPayload<{
  select: typeof EMAIL_LIST_SELECT;
}>;

/** Spanish labels of the export (the screen translates on the client). */
const ORIGIN_LABEL: Record<CrmEmailOrigin, string> = {
  notification: 'Notificación',
  direct: 'Mensaje directo',
  campaign: 'Campaña',
  flow: 'Flujo',
  resend: 'Reenvío',
};

const STATUS_LABEL: Record<string, string> = {
  queued: 'En cola',
  sending: 'En cola',
  sent: 'Enviado',
  delivered: 'Entregado',
  read: 'Abierto',
  bounced: 'Rebotado',
  failed: 'Fallido',
};

/** Same minimum as the inbox search (`crm-conversations.service.ts`). */
const EMAIL_SEARCH_MIN_LENGTH = 3;

const EXPORT_COLUMNS: ReportColumn[] = [
  { key: 'created_at', header: 'Fecha', type: 'datetime', width: 18 },
  { key: 'to_address', header: 'Destinatario', type: 'text', width: 32 },
  { key: 'customer', header: 'Cliente', type: 'text', width: 26 },
  { key: 'subject', header: 'Asunto', type: 'text', width: 44 },
  { key: 'origin', header: 'Origen', type: 'text', width: 16 },
  { key: 'origin_name', header: 'Nombre del origen', type: 'text', width: 26 },
  { key: 'template_key', header: 'Plantilla', type: 'text', width: 22 },
  { key: 'automatic', header: 'Automático', type: 'text', width: 12 },
  { key: 'status', header: 'Estado', type: 'text', width: 14 },
  { key: 'status_reason', header: 'Motivo', type: 'text', width: 44 },
  { key: 'attachments', header: 'Adjuntos', type: 'number', width: 10 },
  { key: 'sent_by', header: 'Enviado por', type: 'text', width: 24 },
];

export type ResendBlockReason =
  | 'protected'
  | 'in_progress'
  | 'content_unavailable'
  | 'attachment_unavailable'
  | 'invalid_address'
  | DeliveryBlockReason;

/**
 * The address of the conversation must not get this email again: it bounced
 * permanently or the customer marked an email as spam (r4 H1).
 */
export type DeliveryBlockReason = 'bounced_permanent' | 'complained';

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
    private readonly audit: AuditService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /**
   * Flat list of the emails sent by the store (plan S1.7, S10), newest first:
   * one `findMany` with a narrow `select` plus one `count`, no per-row reads.
   */
  async list(query: CrmEmailsQueryDto) {
    const viewer = this.viewer();
    const page = query.page ?? 1;
    const limit = query.limit ?? DEFAULT_PAGE_SIZE;
    const where = await this.listWhere(viewer, query);
    const [total, rows] = await Promise.all([
      this.prisma.crm_messages.count({ where }),
      this.prisma.crm_messages.findMany({
        where,
        select: EMAIL_LIST_SELECT,
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);
    return { data: rows.map(toListItem), total, page, limit };
  }

  /** Emails received by one customer of the store (customer profile, S1.8). */
  async listForCustomer(
    customerId: number,
    query: Pick<CrmEmailsQueryDto, 'page' | 'limit'>,
  ) {
    const viewer = this.viewer();
    const member = await this.prisma.store_users.findFirst({
      where: { store_id: viewer.store_id, user_id: customerId },
      select: { id: true },
    });
    if (!member) throw new VendixHttpException(ErrorCodes.CRM_CUSTOMER_001);
    return this.list({ ...query, customer_id: customerId });
  }

  /**
   * Counters of the stats cards with the same filters as the list (except
   * the status, which is what they break down): one `groupBy` by status.
   * `sent` counts every email the provider accepted (also delivered and
   * opened ones); `delivered` includes the opened ones.
   */
  async stats(query: CrmEmailsFilterDto) {
    const viewer = this.viewer();
    const where = await this.listWhere(viewer, { ...query, status: undefined });
    const grouped = await this.prisma.crm_messages.groupBy({
      by: ['status'],
      where,
      _count: { _all: true },
    });
    const count = (statuses: string[]) =>
      grouped
        .filter((row) => statuses.includes(row.status))
        .reduce((sum, row) => sum + row._count._all, 0);
    return {
      total: count(['queued', 'sending', 'sent', 'delivered', 'read', 'bounced', 'failed']),
      queued: count(['queued', 'sending']),
      sent: count(['sent', 'delivered', 'read']),
      delivered: count(['delivered', 'read']),
      opened: count(['read']),
      failed_or_bounced: count(['failed', 'bounced']),
    };
  }

  /**
   * Excel of the filtered list (metadata only: no body, HTML or attachments,
   * plan S12). Dates in the store's timezone. Above {@link MAX_EXPORT_ROWS}
   * it refuses instead of handing a silently truncated file.
   */
  async exportReport(
    query: CrmEmailsFilterDto,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const viewer = this.viewer();
    const where = await this.listWhere(viewer, query);
    const total = await this.prisma.crm_messages.count({ where });
    if (total > MAX_EXPORT_ROWS) {
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_EXPORT_TOO_LARGE);
    }
    const [rows, tz] = await Promise.all([
      this.prisma.crm_messages.findMany({
        where,
        select: EMAIL_LIST_SELECT,
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        take: MAX_EXPORT_ROWS,
      }),
      resolveStoreTimezone(this.prisma, viewer.store_id),
    ]);
    // r7 H18: the file shows and sorts by the moment the date filter and the
    // screen use (`sent_at`, or `created_at` while it has not left).
    rows.sort(
      (a, b) =>
        emailShownAt(b).getTime() - emailShownAt(a).getTime() || b.id - a.id,
    );
    // r7 H10: a file with up to 10 000 customer addresses leaves the system.
    // The search text is not stored (it may hold an address); `log` never throws.
    const { q, ...filters } = query;
    await this.audit.log({
      userId: viewer.user_id,
      storeId: viewer.store_id,
      action: AuditAction.VIEW,
      resource: 'crm_messages',
      metadata: {
        reason: 'crm_email.export',
        filters: { ...filters, has_search: !!q?.trim() },
        rows: rows.length,
      },
    });
    const buffer = await buildReportBuffer({
      sheets: [
        {
          name: 'Correos enviados',
          tz,
          columns: EXPORT_COLUMNS,
          rows: rows.map(toExportRow),
        },
      ],
    });
    return {
      buffer,
      filename: buildReportFilename('correos-enviados', { tz }),
    };
  }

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
    const blocked =
      resendBlockReason(row) ?? (await this.deliveryBlockReason(row));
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
      notice_label: emailNoticeLabel(row.origin_key),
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
        description: emailAttachmentDescription(
          row.origin_key,
          attachment.filename,
          attachment.content_type,
          attachment.description,
        ),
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
   *
   * r2 H11: `inline_image_origins` are the origins of those signed URLs and
   * `remote_images` says whether the email loads images from anywhere else;
   * the client blocks the latter until the advisor asks to show them, so
   * opening the email never tells an outside sender nor leaks the IP.
   *
   * r6 H2: the public image route of Vendix (`/api/public/email-assets`, the
   * store logo and template images) is allowed as an exact path, not its
   * whole origin: it is ours, so a template email shows its design as sent.
   */
  async preview(
    messageId: number,
  ): Promise<{ html: string; inline_image_origins: string[]; remote_images: boolean }> {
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
                storeKey(row.store_id, attachment.s3_key as string),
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
    const rendered = rewriteInlineImages(
      stripActiveContent(removeOpenTrackingPixel(html)),
      inline,
    );
    const assets = emailAssetsSource(this.config);
    const origins = [...urlOrigins([...inline.values()]), ...(assets ? [assets] : [])];
    return {
      html: rendered,
      inline_image_origins: origins,
      remote_images: hasRemoteImages(rendered, origins),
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
        storeKey(row.store_id, attachment.s3_key),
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
    if (blocked === 'in_progress') {
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_RESEND_IN_PROGRESS);
    }
    if (blocked) {
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_RESEND_UNAVAILABLE);
    }
    if (isMarketing(row) && (await this.optedOut(row))) {
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_RESEND_OPTED_OUT);
    }
    const undeliverable = await this.deliveryBlockReason(row);
    if (undeliverable === 'complained') {
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_RESEND_COMPLAINED);
    }
    if (undeliverable === 'bounced_permanent') {
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_RESEND_BOUNCED);
    }

    // Resends of a resend hang from the first email: one flat chain.
    const originalId = row.resent_from_message_id ?? row.id;
    // The slot is taken before reading S3 (r5 H8): a double click or an
    // abusive client cannot download the stored body and attachments over
    // and over. Missing content gives the slot back.
    const slot = await this.limiter.acquire(
      viewer.store_id,
      viewer.user_id,
      originalId,
    );
    if (slot !== 'ok') {
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_RESEND_RATE_LIMITED);
    }
    let storedHtml: string;
    let attachments: EmailAttachment[];
    let from: { name: string; email: string } | undefined;
    try {
      [storedHtml, attachments, from] = await Promise.all([
        this.readHtml(row),
        this.readAttachments(row),
        this.sender(viewer.store_id),
      ]);
    } catch (error) {
      await this.limiter.release(viewer.store_id, viewer.user_id, originalId);
      throw error;
    }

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
      // Nothing went out: the advisor keeps the quota and may retry now.
      await this.limiter.release(viewer.store_id, viewer.user_id, originalId);
      throw new VendixHttpException(ErrorCodes.CRM_EMAIL_RESEND_FAILED);
    }
    // r7 H10: who sent the copy again, and of which email (address masked).
    await this.audit.log({
      userId: viewer.user_id,
      storeId: viewer.store_id,
      action: AuditAction.CREATE,
      resource: 'crm_messages',
      resourceId: row.id,
      newValues: { resent_from_message_id: originalId, to: maskEmail(to) },
      metadata: { reason: 'crm_email.resend', conversation_id: row.conversation_id },
    });
    return {
      resent: true,
      to_address: to,
      resent_from_message_id: originalId,
      conversation_id: row.conversation_id,
    };
  }

  /** Outbound emails of the viewer's store in conversations they can see. */
  private async listWhere(
    viewer: InboxViewer,
    query: CrmEmailsFilterDto,
  ): Promise<Prisma.crm_messagesWhereInput> {
    const and: Prisma.crm_messagesWhereInput[] = [
      {
        store_id: viewer.store_id,
        channel: 'email',
        direction: 'outbound',
        conversation: {
          store_id: viewer.store_id,
          ...inboxVisibility(viewer),
          ...(query.customer_id ? { customer_id: query.customer_id } : {}),
        },
      },
    ];
    if (query.origin) and.push({ origin: query.origin });
    if (query.status) and.push({ status: emailStatusWhere(query.status) });
    const created = await resolveCreatedRange(
      this.prisma,
      viewer.store_id,
      query,
    );
    if (created) and.push(emailDateWhere(created));
    // r7 H17: like the inbox search (`crm-conversations.service.ts`), text
    // shorter than 3 characters does not filter: the trigram indexes on
    // `subject` and `to_address` (D113) cannot serve it. The address of the
    // conversation is read only for rows without `to_address` (sent before the
    // column existed, or CRM rows queued and never captured).
    // r9 H7: wildcards match literally and do not count toward the minimum.
    const text = query.q?.trim();
    if (text && literalSearchLength(text) >= EMAIL_SEARCH_MIN_LENGTH) {
      const q = escapeLikePattern(text);
      and.push({
        OR: [
          { subject: { contains: q, mode: 'insensitive' } },
          { to_address: { contains: q, mode: 'insensitive' } },
          {
            to_address: null,
            conversation: { contact_address: { contains: q, mode: 'insensitive' } },
          },
        ],
      });
    }
    return { AND: and };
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
      const compressed = await this.s3.downloadFile(
        storeKey(row.store_id, row.html_s3_key as string),
      );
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
          content: await this.s3.downloadFile(storeKey(row.store_id, attachment.s3_key as string)),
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

  /**
   * Delivery history of the conversation's address (one address per email
   * conversation) that makes a resend harmful: a complaint on any email of
   * the conversation, or a permanent bounce not followed by a later delivery
   * to the same address. Hard bounces and complaints hurt the reputation of
   * the SES account every store shares (r4 H1).
   */
  private async deliveryBlockReason(
    row: EmailRow,
  ): Promise<DeliveryBlockReason | null> {
    const conversationEmails = {
      store_id: row.store_id,
      conversation_id: row.conversation_id,
      channel: 'email',
      direction: 'outbound',
    } as const;
    const [complaint, bounce] = await Promise.all([
      this.prisma.crm_message_events.findFirst({
        where: {
          store_id: row.store_id,
          event_type: 'complained',
          message: {
            store_id: row.store_id,
            conversation_id: row.conversation_id,
          },
        },
        select: { id: true },
      }),
      this.prisma.crm_messages.findFirst({
        where: {
          ...conversationEmails,
          status: 'bounced',
          status_reason_code: { in: [...PERMANENT_BOUNCE_REASON_CODES] },
        },
        select: { bounced_at: true },
        orderBy: [{ bounced_at: 'desc' }, { id: 'desc' }],
      }),
    ]);
    if (complaint) return 'complained';
    if (!bounce) return null;
    if (!bounce.bounced_at) return 'bounced_permanent';
    const deliveredLater = await this.prisma.crm_messages.findFirst({
      where: { ...conversationEmails, delivered_at: { gt: bounce.bounced_at } },
      select: { id: true },
    });
    return deliveredLater ? null : 'bounced_permanent';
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
  /** Absent only in callers that predate r5 H7; then it is not checked. */
  status?: string;
  content_protected: boolean;
  storage_status: string | null;
  html_s3_key: string | null;
  attachments: Array<{ s3_key: string | null }>;
  conversation: { contact_address: string };
}): ResendBlockReason | null {
  if (isProtected(row)) return 'protected';
  // The original is still in the queue or with the worker: a resend now
  // would hand the customer two copies of the same email (r5 H7).
  if (row.status === 'queued' || row.status === 'sending') return 'in_progress';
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

/**
 * May be marketing, so a customer who opted out never gets it again: campaigns
 * and flow emails (r3 H12: the store writes a flow's content, it can be a
 * promotion). A resend keeps the origin key of the first email.
 */
function isMarketing(row: EmailRow): boolean {
  return (
    row.origin === 'campaign' ||
    row.origin === 'flow' ||
    row.campaign_id !== null ||
    row.origin_key === 'crm_campaign' ||
    row.origin_key === 'workflow_email'
  );
}

function toListItem(row: EmailListRow) {
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    to_address: row.conversation.contact_address,
    customer: row.conversation.customer,
    subject: row.subject,
    status: row.status,
    status_reason_code: row.status_reason_code,
    status_reason: statusReasonText(row),
    origin: row.origin,
    origin_key: row.origin_key,
    notice_label: emailNoticeLabel(row.origin_key),
    origin_name: row.origin_name ?? row.campaign?.name ?? null,
    template_key: row.template_key,
    is_automatic: row.is_automatic,
    sent_by: row.sent_by,
    attachments_count: row._count.attachments,
    resent_from_message_id: row.resent_from_message_id,
    created_at: row.created_at,
    sent_at: row.sent_at,
    delivered_at: row.delivered_at,
    read_at: row.read_at,
    failed_at: row.failed_at,
    bounced_at: row.bounced_at,
  };
}

/** Moment every view shows for an email (same rule as `emailDateWhere`). */
function emailShownAt(row: Pick<EmailListRow, 'sent_at' | 'created_at'>): Date {
  return row.sent_at ?? row.created_at;
}

function toExportRow(row: EmailListRow): Record<string, unknown> {
  const item = toListItem(row);
  return {
    created_at: emailShownAt(row),
    to_address: item.to_address,
    customer: personName(item.customer),
    subject: item.subject ?? '',
    origin: item.origin ? ORIGIN_LABEL[item.origin] : '',
    origin_name: item.origin_name ?? '',
    template_key:
      item.template_key ?? (item.notice_label ? `Aviso: ${item.notice_label}` : ''),
    automatic: item.is_automatic ? 'Sí' : 'No',
    status: STATUS_LABEL[item.status] ?? item.status,
    status_reason: item.status_reason ?? '',
    attachments: item.attachments_count,
    sent_by: personName(item.sent_by),
  };
}

function personName(
  person: { first_name: string | null; last_name: string | null } | null,
): string {
  if (!person) return '';
  return [person.first_name, person.last_name].filter(Boolean).join(' ');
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
 * `https://host/api/public/email-assets` (no query) when the public API base
 * is https; null otherwise (never widens the policy to plain http).
 */
export function emailAssetsSource(config?: Pick<ConfigService, 'get'>): string | null {
  if (!config) return null;
  try {
    const url = new URL(`${publicApiBaseUrl(config)}${EMAIL_ASSETS_PATH}`);
    return url.protocol === 'https:' ? `${url.origin}${url.pathname}` : null;
  } catch {
    return null;
  }
}

function urlOrigins(urls: string[]): string[] {
  const origins = new Set<string>();
  for (const url of urls) {
    try {
      origins.add(new URL(url).origin);
    } catch {
      // A malformed signed URL is simply not allowed.
    }
  }
  return [...origins];
}

/**
 * r2 H11: whether the HTML loads an image (or any URL from CSS) from outside
 * the given sources: `src`, `srcset`, `background` and `url(...)`. A source
 * is an origin (`https://host`) or, like a CSP source with a path, an exact
 * `origin + path` (r6 H2), whatever its query.
 */
export function hasRemoteImages(html: string, allowedOrigins: string[]): boolean {
  // Single `\s*` before an optional quote (never `\s*["']?\s*`, which
  // backtracks quadratically on long runs of spaces after `src=`).
  const pattern =
    /(?:\b(?:src|srcset|background)\s*=\s*(?:["']\s*)?|url\(\s*(?:["']\s*)?)((?:https?:)?\/\/[^"'\s)>,]+)/gi;
  for (const match of html.matchAll(pattern)) {
    try {
      const url = new URL(match[1].startsWith('//') ? `https:${match[1]}` : match[1]);
      if (
        !allowedOrigins.includes(url.origin) &&
        !allowedOrigins.includes(`${url.origin}${url.pathname}`)
      ) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Removes the campaign open-tracking pixel (`/public/crm/open?t=...`, see
 * `CrmUnsubscribeService.openUrl`): loading it marks the message as opened.
 * Any `<img>` that names that path goes; one linear pass (r8 H1).
 */
export function removeOpenTrackingPixel(html: string): string {
  return rewriteHtmlTags(html, (tag) =>
    tag.name === 'img' && tag.lower.includes(OPEN_TRACKING_PATH)
      ? { remove: true }
      : undefined,
  );
}

const OPEN_TRACKING_PATH = '/public/crm/open?';
/** Removed with their content, up to their closing tag when there is one. */
const ACTIVE_BLOCKS = new Set(['script', 'iframe', 'object']);
/** Removed alone: they have no content. */
const ACTIVE_VOID_TAGS = new Set(['embed', 'frame']);
/** Links: the first `target` attribute wins, so ours overrides the email's. */
const LINK_TAGS = new Set(['a', 'area']);

/**
 * Removes scripts, frames, plugins and meta refreshes; markup and styles
 * stay. Links get `target="_blank"` first (r8 H8): a `target="_self"` of the
 * email would otherwise load the site inside the preview iframe, where the
 * remote-image policy no longer applies. One linear pass (r8 H1).
 */
export function stripActiveContent(html: string): string {
  return rewriteHtmlTags(html, (tag) => {
    if (ACTIVE_BLOCKS.has(tag.name)) return { remove: true, through: tag.name };
    if (ACTIVE_VOID_TAGS.has(tag.name)) return { remove: true };
    if (
      tag.name === 'meta' &&
      tag.lower.includes('http-equiv') &&
      tag.lower.includes('refresh')
    ) {
      return { remove: true };
    }
    if (LINK_TAGS.has(tag.name)) {
      const rest = withoutUnsafeHrefs(tag.source.slice(1 + tag.name.length));
      return {
        replace: `<${tag.name} target="_blank" rel="noopener noreferrer"${rest}`,
      };
    }
    return undefined;
  });
}

/** `href` / `xlink:href` attributes of a tag, quoted or not. */
const HREF_ATTRIBUTE = /\s(?:xlink:)?href\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const SAFE_LINK_SCHEME = /^(?:https?:|mailto:|tel:)/i;

/**
 * r9 N7: a link of the preview may only go to the web, a mail or a phone. A
 * `javascript:`, `data:` or any other scheme (also written with entities or
 * control characters to hide it) is dropped before the HTML reaches the
 * sandboxed iframe. Relative links and fragments stay.
 */
export function isSafeHref(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  const compact = value.replace(/[\u0000-\u0020\u007f]/g, '');
  if (SAFE_LINK_SCHEME.test(compact)) return true;
  const beforePath = compact.split(/[/?#]/, 1)[0];
  return !beforePath.includes(':') && !beforePath.includes('&');
}

function withoutUnsafeHrefs(attributes: string): string {
  return attributes.replace(HREF_ATTRIBUTE, (attribute: string) => {
    const value = attribute
      .slice(attribute.indexOf('=') + 1)
      .trim()
      .replace(/^(["'])([\s\S]*)\1$/, '$2');
    return isSafeHref(value) ? attribute : '';
  });
}

/**
 * r9 N1: a stored file of an email is only read or signed under its own
 * store's prefix (`stores/<id>/`, written by the recorder and the reply
 * receiver). A key of another store, even if a row ever pointed to it,
 * throws instead of being signed; callers turn it into «not available».
 */
export function storeKey(storeId: number, key: string): string {
  if (!Number.isInteger(storeId) || storeId <= 0 || !key.startsWith(`stores/${storeId}/`) || key.includes('..')) {
    throw new Error(`S3 key outside store ${storeId}`);
  }
  return key;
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
