import { Injectable, Logger, OnApplicationShutdown, Optional } from '@nestjs/common';
import { promisify } from 'util';
import { gzip } from 'zlib';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { S3Service } from '../../common/services/s3.service';
import type {
  EmailResult,
  OutboundEmailLogContext,
} from '../interfaces/email.interface';
import {
  CONTACT_ADDRESS_MAX_LENGTH,
  isValidEmailAddress,
  maskEmail,
  parseRecipientAddresses,
} from './outbound-email-address';
import {
  findStoreCustomerIdByEmail,
  resolveOutboundEmailConversation,
} from './outbound-email-conversation';
import { DeliveryReasonCode, deliveryReasonText, providerFailureReason } from './delivery-reason';
import { staffRecipientExcluder } from './outbound-email-staff';
import { asciiLowerCase } from './html-tag-scan';
import { describeSentAttachment } from './email-notice-label';

const gzipAsync = promisify(gzip);

/** The recorder gives up after this; nobody awaits it, so nothing blocks. */
export const CAPTURE_TIMEOUT_MS = 10_000;
/**
 * A timed-out capture keeps its slot until its query ends (r2 H4), but never
 * past this: a query that never settles cannot take a slot forever.
 */
export const CAPTURE_SLOT_HARD_LIMIT_MS = 60_000;
/**
 * Captures that touch the database and S3 at once. Each one runs a few
 * queries and an upload, so a campaign or an invoice batch never takes more
 * than this share of the connection pool the sends and the API also use.
 */
export const MAX_CAPTURES_IN_FLIGHT = 8;
/**
 * Captures waiting for a slot (each one holds its HTML and attachments in
 * memory). Past this, a capture is dropped with an error log; the send it
 * belongs to already went out and is never affected.
 */
export const MAX_CAPTURES_QUEUED = 200;
/**
 * Content bytes (attachments and HTML, r9 H5) all waiting captures may hold
 * together (r3 H3). The count cap alone allowed {@link MAX_CAPTURES_QUEUED}
 * x 10 MB in the heap of the process that sends. A capture that would go past
 * it first drops its attachments' bytes (the inbox shows them without a
 * download); if its HTML alone still does not fit, it waits with a bounded
 * text summary only and is stored with `storage_status = 'failed'`. The send
 * already went out untouched.
 */
export const MAX_QUEUED_ATTACHMENT_BYTES = 64 * 1024 * 1024;
/**
 * r6 H4: on an orderly shutdown (deploy, restart) the process waits this long
 * for the captures it holds; the worker enables the shutdown hooks
 * (`main.ts`). Captures still pending are counted in one error log.
 */
export const SHUTDOWN_DRAIN_MS = 8_000;
/**
 * r6 H4: stable prefix of every lost or failed capture, for a log metric
 * filter and its alarm (plan S6.2 checklist). The send never depends on it.
 */
export const CAPTURE_FAILURE_LOG_TAG = 'OUTBOUND_EMAIL_CAPTURE_FAILED';

/** Attachments above this total keep only their metadata. */
export const MAX_STORED_ATTACHMENTS_BYTES = 10 * 1024 * 1024;
/** Plain-text summary kept in `crm_messages.body` (list and search). */
export const BODY_SUMMARY_MAX_LENGTH = 500;
export const PROTECTED_CONTENT_BODY =
  'Contenido protegido: este correo contiene un código o enlace de acceso.';

/** `crm_messages.subject`: the full header line (RFC 5322), so a resend keeps it (r3 H11). */
const SUBJECT_MAX_LENGTH = 998;
const TO_ADDRESS_MAX_LENGTH = 254;
const PROVIDER_MESSAGE_ID_MAX_LENGTH = 160;
const PROVIDER_MESSAGE_ID_ALT_MAX_LENGTH = 255;

/** In-memory copy of a send, taken before the provider call. */
export interface OutboundEmailSnapshot {
  context: OutboundEmailLogContext;
  /** `crm_messages.provider` value (`ses_email`, `resend_email`...). */
  provider: string;
  to: string;
  subject: string;
  html: string;
  text?: string;
  attachments: OutboundEmailAttachmentSnapshot[];
  /**
   * r9 H5: the HTML was dropped to keep the queue within its memory budget;
   * `text` holds its summary and the stored copy is marked failed.
   */
  content_dropped?: boolean;
}

export interface OutboundEmailAttachmentSnapshot {
  filename: string;
  contentType: string;
  cid?: string;
  /**
   * Only kept when the attachments will be stored (r2 H8): a queued capture
   * never holds the bytes of a send that only keeps metadata.
   */
  content?: Buffer;
  /** Size of the original attachment, kept even when `content` is dropped. */
  size?: number;
}

/**
 * Attachment copies of a snapshot (r2 H8). Above
 * {@link MAX_STORED_ATTACHMENTS_BYTES} in total, or for protected content,
 * only the metadata is stored, so the bytes are not kept while the capture
 * waits for its slot.
 */
export function snapshotAttachments(
  attachments: Array<{ filename: string; contentType: string; cid?: string; content: Buffer }>,
  isProtected: boolean,
): OutboundEmailAttachmentSnapshot[] {
  const total = attachments.reduce((sum, a) => sum + byteLength(a.content), 0);
  const keepContent = !isProtected && total <= MAX_STORED_ATTACHMENTS_BYTES;
  return attachments.map((a) => ({
    filename: a.filename,
    contentType: a.contentType,
    cid: a.cid,
    size: byteLength(a.content),
    ...(keepContent ? { content: a.content } : {}),
  }));
}

function storedAttachmentBytes(attachments: OutboundEmailAttachmentSnapshot[] | undefined): number {
  return (attachments ?? []).reduce((sum, a) => sum + byteLength(a.content), 0);
}

function withoutAttachmentContent(
  attachments: OutboundEmailAttachmentSnapshot[],
): OutboundEmailAttachmentSnapshot[] {
  return attachments.map(({ content, ...meta }) => ({
    ...meta,
    size: meta.size ?? byteLength(content),
  }));
}

/** A flow retry completes a failed row of the same instance at most this old (r7 H6). */
export const FLOW_RETRY_WINDOW_MS = 24 * 60 * 60_000;

/**
 * Maps the configured email provider to the `crm_messages.provider` column.
 * It names the transport that really sent (r7 N6): `smtp` is sent by
 * `SesProvider` and `mailgun` has no provider, so `EmailService` falls back
 * to the console one (`email.service.ts`, provider switch).
 */
export function outboundProviderColumn(provider: string): string {
  switch (provider) {
    case 'ses':
    case 'smtp':
      return 'ses_email';
    case 'resend':
      return 'resend_email';
    case 'sendgrid':
      return 'sendgrid_email';
    default:
      return 'console_email';
  }
}

/**
 * QUI-1198: records every email sent to a store customer in the store inbox
 * (`crm_conversations` / `crm_messages`), with its rendered HTML and
 * attachments copied to S3.
 *
 * Golden rule: recording never stops nor changes a send. `EmailService`
 * calls `capture` after the provider answered and never awaits it; `capture`
 * never rejects, uses its own unscoped client (never the sender's
 * transaction) and gives up after {@link CAPTURE_TIMEOUT_MS}.
 */
@Injectable()
export class OutboundEmailRecorderService implements OnApplicationShutdown {
  private readonly logger = new Logger(OutboundEmailRecorderService.name);
  /** r6 H4: process counters (observability and specs). */
  private readonly counters = { dropped: 0, failed: 0, lost_at_shutdown: 0 };
  private inFlight = 0;
  private readonly waiting: Array<() => void> = [];
  /** Attachment bytes held by the captures in `waiting` (r3 H3). */
  private queuedContentBytes = 0;

  constructor(
    private readonly prisma: GlobalPrismaService,
    @Optional() private readonly s3?: S3Service,
  ) {}

  async capture(
    snapshot: OutboundEmailSnapshot,
    result: EmailResult,
  ): Promise<void> {
    const context = snapshot?.context;
    if (!context) return;
    if (!Number.isInteger(context.store_id) || context.store_id <= 0) {
      // r9 H15: a sender asked to record the email but could not name its
      // store (e.g. no request context): visible in the logs, never silent.
      this.logger.warn(
        `Outbound email not recorded: inbox context without a valid store_id (${context.origin_key ?? 'unknown origin'})`,
      );
      return;
    }
    if (this.inFlight >= MAX_CAPTURES_IN_FLIGHT && this.waiting.length >= MAX_CAPTURES_QUEUED) {
      this.counters.dropped += 1;
      this.logFailure('capture', context, snapshot.to, new Error('capture queue full; dropped'));
      return;
    }
    let held = 0;
    if (this.inFlight >= MAX_CAPTURES_IN_FLIGHT) {
      const htmlBytes = Buffer.byteLength(snapshot.html ?? '', 'utf8');
      const attachmentBytes = storedAttachmentBytes(snapshot.attachments);
      held = htmlBytes + attachmentBytes;
      if (attachmentBytes > 0 && this.queuedContentBytes + held > MAX_QUEUED_ATTACHMENT_BYTES) {
        this.logger.warn(
          `Outbound email capture queued without attachment content (store ${context.store_id}, ${context.origin_key}): queue memory budget reached`,
        );
        snapshot = { ...snapshot, attachments: withoutAttachmentContent(snapshot.attachments) };
        held = htmlBytes;
      }
      if (htmlBytes > 0 && this.queuedContentBytes + held > MAX_QUEUED_ATTACHMENT_BYTES) {
        this.logger.warn(
          `Outbound email capture queued without its HTML (store ${context.store_id}, ${context.origin_key}): queue memory budget reached`,
        );
        snapshot = {
          ...snapshot,
          text: summarize(snapshot.text, snapshot.html) ?? '',
          html: '',
          content_dropped: true,
        };
        held = 0;
      }
      this.queuedContentBytes += held;
    }
    try {
      await this.acquireSlot();
    } finally {
      this.queuedContentBytes -= held;
    }
    try {
      await this.captureWithTimeout(snapshot, result);
    } finally {
      this.releaseSlot();
    }
  }

  /**
   * Captures dropped (queue full), failed steps and captures still pending
   * at shutdown, since the process started.
   */
  get stats(): { dropped: number; failed: number; lost_at_shutdown: number; pending: number } {
    return { ...this.counters, pending: this.pending };
  }

  private get pending(): number {
    // `inFlight` keeps its slots while captures wait (handed over in `releaseSlot`).
    return this.inFlight + this.waiting.length;
  }

  /**
   * r6 H4: a deploy or restart no longer drops what the process holds in
   * memory without a trace: it waits up to {@link SHUTDOWN_DRAIN_MS} for the
   * captures in flight and queued, and logs the ones it could not finish.
   */
  async onApplicationShutdown(): Promise<void> {
    await this.drain(SHUTDOWN_DRAIN_MS);
  }

  /** True when every capture finished within `timeoutMs`. */
  async drain(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.pending > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const pending = this.pending;
    if (pending > 0) {
      this.counters.lost_at_shutdown += pending;
      this.logger.error(
        `${CAPTURE_FAILURE_LOG_TAG} step=shutdown pending=${pending}: outbound emails already sent were not recorded`,
      );
    }
    return pending === 0;
  }

  /** Attachment and HTML bytes the waiting captures hold now (observability and specs). */
  get queuedBytes(): number {
    return this.queuedContentBytes;
  }

  private acquireSlot(): Promise<void> {
    if (this.inFlight < MAX_CAPTURES_IN_FLIGHT) {
      this.inFlight += 1;
      return Promise.resolve();
    }
    // The slot is handed over by `releaseSlot` without decrementing.
    return new Promise<void>((resolve) => this.waiting.push(resolve));
  }

  private releaseSlot(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.inFlight -= 1;
  }

  /**
   * The time limit starts once the capture has its slot. Past it the capture
   * is logged as failed and stops at its next step (`assertInTime`), but the
   * slot is only released once its in-flight query really ended (r2 H4): a
   * slow database never has more than {@link MAX_CAPTURES_IN_FLIGHT} captures
   * on it (up to {@link CAPTURE_SLOT_HARD_LIMIT_MS}). Nobody awaits
   * `capture`, so this wait never reaches a send.
   */
  private async captureWithTimeout(
    snapshot: OutboundEmailSnapshot,
    result: EmailResult,
  ): Promise<void> {
    const { context } = snapshot;
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const deadline = Date.now() + CAPTURE_TIMEOUT_MS;
    const work = this.record(snapshot, result ?? { success: false }, deadline);
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error('outbound email capture timed out'));
        }, CAPTURE_TIMEOUT_MS);
        timer.unref?.();
      });
      await Promise.race([work, timeout]);
    } catch (error) {
      this.logFailure('capture', context, snapshot.to, error);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (timedOut) {
      let hardTimer: NodeJS.Timeout | undefined;
      const hardLimit = new Promise<void>((resolve) => {
        hardTimer = setTimeout(() => {
          this.logFailure('capture slot', context, snapshot.to, new Error('query still running; slot released'));
          resolve();
        }, CAPTURE_SLOT_HARD_LIMIT_MS - CAPTURE_TIMEOUT_MS);
        hardTimer.unref?.();
      });
      await Promise.race([
        work.catch((error) => this.logFailure('late capture', context, snapshot.to, error)),
        hardLimit,
      ]);
      if (hardTimer) clearTimeout(hardTimer);
    }
  }

  private async record(
    original: OutboundEmailSnapshot,
    result: EmailResult,
    deadline: number,
  ): Promise<void> {
    if (!result.success && original.context.record_failure === false) {
      // r7 H6: the caller sends its fallback email; that one is recorded.
      return;
    }
    const snapshot = await this.withResolvedOriginName(original);
    assertInTime(deadline);
    const { context } = snapshot;
    if (context.crm_message_id) {
      await this.linkCrmMessage(snapshot, result, deadline);
      return;
    }
    const addresses = parseRecipientAddresses(snapshot.to);
    // One SES message id covers every recipient of the same send; the unique
    // (provider, provider_message_id) keeps it on the first RECORDED row
    // (an excluded staff address does not take it). The other rows carry it
    // in provider_message_id_alt, so delivery events reach them too (r5 H4).
    let providerIdTaken = false;
    for (const address of addresses) {
      if (address.length > CONTACT_ADDRESS_MAX_LENGTH) {
        this.logger.warn(
          `Outbound email not recorded: address too long (store ${context.store_id}, ${context.origin_key})`,
        );
        continue;
      }
      try {
        if (await this.isExcluded(context, address)) continue;
        assertInTime(deadline);
        await this.recordForAddress(snapshot, result, address, !providerIdTaken, deadline);
        providerIdTaken = true;
      } catch (error) {
        this.logFailure('message', context, address, error);
      }
    }
  }

  private async recordForAddress(
    snapshot: OutboundEmailSnapshot,
    result: EmailResult,
    address: string,
    ownsProviderMessageId: boolean,
    deadline: number,
  ): Promise<void> {
    const { context } = snapshot;
    const now = new Date();
    const customerId =
      context.customer_id ?? (await this.findCustomerId(context.store_id, address));
    assertInTime(deadline);

    const conversation = await resolveOutboundEmailConversation(this.prisma, {
      store_id: context.store_id,
      address,
      customer_id: customerId,
      at: now,
    });
    assertInTime(deadline);

    const reason = result.success ? null : failureReason(address, result);
    const isProtected = context.protected_content === true;
    if (
      await this.completeFlowRetry(snapshot, result, conversation.id, reason, ownsProviderMessageId, now)
    ) {
      return;
    }
    const resentFromId = await this.resentFromId(snapshot);
    const message = await this.prisma.crm_messages.create({
      data: {
        store_id: context.store_id,
        conversation_id: conversation.id,
        direction: 'outbound',
        channel: 'email',
        status: result.success ? 'sent' : 'failed',
        body: isProtected
          ? PROTECTED_CONTENT_BODY
          : summarize(snapshot.text, snapshot.html),
        subject: truncate(snapshot.subject, SUBJECT_MAX_LENGTH),
        provider: snapshot.provider,
        provider_message_id: ownsProviderMessageId
          ? truncate(result.providerMessageId, PROVIDER_MESSAGE_ID_MAX_LENGTH)
          : null,
        provider_message_id_alt: truncate(
          ownsProviderMessageId
            ? result.messageId
            : (result.providerMessageId ?? result.messageId),
          PROVIDER_MESSAGE_ID_ALT_MAX_LENGTH,
        ),
        error_code: reason,
        error_message: reason ? deliveryReasonText(reason) : null,
        status_reason_code: reason,
        sent_by_user_id: context.sent_by_user_id ?? null,
        sent_at: result.success ? now : null,
        failed_at: result.success ? null : now,
        ...originColumns(context),
        // r10 H9: only this row's recipient; a copy to an accountant or a
        // relative never shows (nor is found by search) on the customer's row.
        to_address: truncate(address, TO_ADDRESS_MAX_LENGTH),
        content_protected: isProtected,
        storage_status: isProtected ? 'protected' : null,
        business_ref_type: context.business_ref?.type ?? null,
        business_ref_id: context.business_ref?.id ?? null,
        resent_from_message_id: resentFromId,
      },
      select: { id: true },
    });

    await this.recordSendEvent(snapshot, result, message.id, reason, now);
    if (resentFromId) {
      await this.recordResentEvent(snapshot, resentFromId, now);
    }
    assertInTime(deadline);
    await this.storeContent(snapshot, message.id, now, isProtected);
  }

  /**
   * r7 H6: a flow retries a send that failed for every recipient (nothing
   * left the platform). The retry of the same flow instance, to the same
   * address, with the same subject, completes the failed row of the last
   * 24 h instead of adding another one: the inbox shows one email, with the
   * failed and the sent attempt in its events. `true` when it did so.
   */
  private async completeFlowRetry(
    snapshot: OutboundEmailSnapshot,
    result: EmailResult,
    conversationId: number,
    reason: DeliveryReasonCode | null,
    ownsProviderMessageId: boolean,
    now: Date,
  ): Promise<boolean> {
    const { context } = snapshot;
    if (context.business_ref?.type !== 'workflow_instance') return false;
    const previous = await this.prisma.crm_messages.findFirst({
      where: {
        store_id: context.store_id,
        conversation_id: conversationId,
        channel: 'email',
        direction: 'outbound',
        status: 'failed',
        business_ref_type: 'workflow_instance',
        business_ref_id: context.business_ref.id,
        origin_key: context.origin_key,
        subject: truncate(snapshot.subject, SUBJECT_MAX_LENGTH),
        created_at: { gte: new Date(now.getTime() - FLOW_RETRY_WINDOW_MS) },
      },
      orderBy: { id: 'desc' },
      select: { id: true, html_s3_key: true, storage_status: true },
    });
    if (!previous) return false;
    const updated = await this.prisma.crm_messages.updateMany({
      where: { id: previous.id, status: 'failed' },
      data: result.success
        ? {
            status: 'sent',
            sent_at: now,
            failed_at: null,
            error_code: null,
            error_message: null,
            status_reason_code: null,
            provider: snapshot.provider,
            provider_message_id: ownsProviderMessageId
              ? truncate(result.providerMessageId, PROVIDER_MESSAGE_ID_MAX_LENGTH)
              : null,
            provider_message_id_alt: truncate(
              ownsProviderMessageId
                ? result.messageId
                : (result.providerMessageId ?? result.messageId),
              PROVIDER_MESSAGE_ID_ALT_MAX_LENGTH,
            ),
          }
        : {
            failed_at: now,
            error_code: reason,
            error_message: reason ? deliveryReasonText(reason) : null,
            status_reason_code: reason,
          },
    });
    // Another capture took the row meanwhile: record this one as usual.
    if (updated.count === 0) return false;
    await this.recordSendEvent(snapshot, result, previous.id, reason, now);
    if (!previous.html_s3_key && !previous.storage_status) {
      await this.storeContent(snapshot, previous.id, now, context.protected_content === true);
    }
    return true;
  }

  /**
   * CRM direct messages and campaigns already have their row: the worker
   * owns `status` / `sent_at` / `failed_at`. The capture only completes the
   * origin, the stored HTML, the RFC Message-ID and the event.
   */
  private async linkCrmMessage(
    snapshot: OutboundEmailSnapshot,
    result: EmailResult,
    deadline: number,
  ): Promise<void> {
    const { context } = snapshot;
    const existing = await this.prisma.crm_messages.findFirst({
      where: {
        id: context.crm_message_id,
        store_id: context.store_id,
        channel: 'email',
        direction: 'outbound',
      },
      select: { id: true, html_s3_key: true, _count: { select: { attachments: true } } },
    });
    if (!existing) {
      this.logger.warn(
        `Outbound email capture: CRM message ${context.crm_message_id} not found in store ${context.store_id}`,
      );
      return;
    }
    const isProtected = context.protected_content === true;
    const now = new Date();
    const reason = result.success
      ? null
      : failureReason(parseRecipientAddresses(snapshot.to)[0] ?? '', result);
    // r4 H10: the CRM row may already name its library template (campaign):
    // a context without one never overwrites it with null.
    const { template_key, email_template_id, ...origin } = originColumns(context);
    await this.prisma.crm_messages.update({
      where: { id: existing.id },
      data: {
        ...origin,
        ...(template_key ? { template_key } : {}),
        ...(email_template_id ? { email_template_id } : {}),
        to_address: truncate(snapshot.to, TO_ADDRESS_MAX_LENGTH),
        content_protected: isProtected,
        ...(isProtected ? { storage_status: 'protected' } : {}),
        ...(result.messageId
          ? {
              provider_message_id_alt: truncate(
                result.messageId,
                PROVIDER_MESSAGE_ID_ALT_MAX_LENGTH,
              ),
            }
          : {}),
      },
    });
    if (reason) {
      // r7 H3: the capture of a failed attempt may finish after the worker's
      // retry already sent it: a sent row never takes a failure reason.
      await this.prisma.crm_messages.updateMany({
        where: { id: existing.id, status: { in: ['queued', 'sending', 'failed'] } },
        data: { status_reason_code: reason },
      });
    }
    await this.recordSendEvent(snapshot, result, existing.id, reason, now);
    assertInTime(deadline);
    // A worker retry sends the same message again: store its content once.
    if (!existing.html_s3_key && existing._count.attachments === 0) {
      await this.storeContent(snapshot, existing.id, now, isProtected);
    }
  }

  /**
   * r2 H3: the sender's deferred name lookup (e.g. the flow name), run here,
   * after the send. A failure keeps `origin_name`.
   */
  private async withResolvedOriginName(
    snapshot: OutboundEmailSnapshot,
  ): Promise<OutboundEmailSnapshot> {
    const resolve = snapshot.context.resolve_origin_name;
    if (!resolve) return snapshot;
    try {
      const name = await resolve();
      return name ? { ...snapshot, context: { ...snapshot.context, origin_name: name } } : snapshot;
    } catch (error) {
      this.logger.warn(
        `Outbound email capture: origin name lookup failed (store ${snapshot.context.store_id}, ${snapshot.context.origin_key}): ${errorMessage(error)}`,
      );
      return snapshot;
    }
  }

  /**
   * r2 H3: internal recipients (a flow copy to the store staff) are never
   * recorded. A failed check counts as internal: better a missing record
   * than a staff email in the customer inbox.
   */
  private async isExcluded(
    context: OutboundEmailLogContext,
    address: string,
  ): Promise<boolean> {
    // r6 H6: the store's own team is never recorded, whatever the sender;
    // an explicit check replaces this one. A resend goes to an address that
    // was already recorded, so it needs no lookup.
    const exclude =
      context.exclude_recipient ??
      (context.origin === 'resend'
        ? null
        : staffRecipientExcluder(this.prisma, { store_id: context.store_id }));
    if (!exclude) return false;
    try {
      return (await exclude(address)) === true;
    } catch (error) {
      this.logger.warn(
        `Outbound email not recorded: recipient check failed (store ${context.store_id}, ${context.origin_key}, ${maskEmail(address)}): ${errorMessage(error)}`,
      );
      return true;
    }
  }

  /** Customer of THIS store with that email (staff never matches). */
  private async findCustomerId(storeId: number, address: string): Promise<number | null> {
    try {
      return await findStoreCustomerIdByEmail(this.prisma, storeId, address);
    } catch (error) {
      this.logger.warn(
        `Outbound email capture: customer lookup failed (store ${storeId}, ${maskEmail(address)}): ${errorMessage(error)}`,
      );
      return null;
    }
  }

  private async recordSendEvent(
    snapshot: OutboundEmailSnapshot,
    result: EmailResult,
    messageId: number,
    reason: DeliveryReasonCode | null,
    at: Date,
  ): Promise<void> {
    try {
      await this.prisma.crm_message_events.create({
        data: {
          store_id: snapshot.context.store_id,
          message_id: messageId,
          event_type: result.success ? 'sent' : 'failed',
          provider: snapshot.provider,
          reason_code: reason,
          reason_text: reason ? deliveryReasonText(reason) : null,
          ...(result.success ? {} : failedEventRaw(result.error)),
          occurred_at: at,
        },
      });
    } catch (error) {
      this.logFailure('event', snapshot.context, snapshot.to, error);
    }
  }

  /**
   * The original of a resend, only if it belongs to the store of the send
   * (r7 N7): the column is never linked to another store's message, even if
   * a future caller forgets to check it. `null` when absent or foreign.
   */
  private async resentFromId(snapshot: OutboundEmailSnapshot): Promise<number | null> {
    const originalId = snapshot.context.resent_from_message_id;
    if (!originalId) return null;
    const original = await this.prisma.crm_messages.findFirst({
      where: { id: originalId, store_id: snapshot.context.store_id },
      select: { id: true },
    });
    return original?.id ?? null;
  }

  /** Marks the original message (already checked by {@link resentFromId}) as resent. */
  private async recordResentEvent(
    snapshot: OutboundEmailSnapshot,
    originalId: number,
    at: Date,
  ): Promise<void> {
    try {
      await this.prisma.crm_message_events.create({
        data: {
          store_id: snapshot.context.store_id,
          message_id: originalId,
          event_type: 'resent',
          provider: snapshot.provider,
          occurred_at: at,
        },
      });
    } catch (error) {
      this.logFailure('resent event', snapshot.context, snapshot.to, error);
    }
  }

  /**
   * HTML (gzip) and attachments to S3, so the store sees the email exactly
   * as the customer received it. Protected content keeps only attachment
   * metadata. Any upload failure leaves `storage_status = 'failed'`.
   */
  private async storeContent(
    snapshot: OutboundEmailSnapshot,
    messageId: number,
    at: Date,
    isProtected: boolean,
  ): Promise<void> {
    const storeId = snapshot.context.store_id;
    const base = `stores/${storeId}/outbound-email/${at.getUTCFullYear()}/${String(
      at.getUTCMonth() + 1,
    ).padStart(2, '0')}/${messageId}`;
    let failed = false;
    let htmlKey: string | null = null;

    if (!isProtected && snapshot.content_dropped) {
      // r9 H5: the HTML did not fit the queue budget; nothing to upload.
      failed = true;
      this.logFailure(
        'html upload',
        snapshot.context,
        snapshot.to,
        new Error('HTML dropped by the capture queue memory budget'),
      );
    } else if (!isProtected) {
      try {
        if (!this.s3) throw new Error('S3 storage not available');
        const html = snapshot.html || textAsHtml(snapshot.text ?? '');
        const compressed = await gzipAsync(Buffer.from(html, 'utf8'));
        htmlKey = await this.s3.uploadFile(compressed, `${base}/body.html.gz`, 'application/gzip');
      } catch (error) {
        failed = true;
        this.logFailure('html upload', snapshot.context, snapshot.to, error);
      }
    }

    const attachments = snapshot.attachments ?? [];
    const totalBytes = attachments.reduce((sum, a) => sum + attachmentSize(a), 0);
    const storeAttachments =
      !isProtected &&
      totalBytes <= MAX_STORED_ATTACHMENTS_BYTES &&
      attachments.every((a) => Buffer.isBuffer(a.content));
    const rows: Array<{
      store_id: number;
      message_id: number;
      filename: string;
      content_type: string;
      size_bytes: number;
      content_id: string | null;
      s3_key: string | null;
      description: string | null;
    }> = [];
    for (const [index, attachment] of attachments.entries()) {
      let key: string | null = null;
      if (storeAttachments) {
        try {
          if (!this.s3) throw new Error('S3 storage not available');
          key = await this.s3.uploadFile(
            attachment.content as Buffer,
            `${base}/att-${index + 1}-${safeFilename(attachment.filename)}`,
            attachment.contentType || 'application/octet-stream',
          );
        } catch (error) {
          failed = true;
          this.logFailure('attachment upload', snapshot.context, snapshot.to, error);
        }
      }
      rows.push({
        store_id: storeId,
        message_id: messageId,
        filename: truncate(attachment.filename, 255) || `adjunto-${index + 1}`,
        content_type: truncate(attachment.contentType, 120) || 'application/octet-stream',
        size_bytes: attachmentSize(attachment),
        content_id: truncate(attachment.cid, 160),
        s3_key: key,
        // r10 H3: what the attachment really held (e.g. the invoice ZIP without its PDF).
        description: truncate(
          describeSentAttachment(
            snapshot.context.origin_key,
            attachment.filename,
            attachment.contentType,
            attachment.content,
          ),
          160,
        ),
      });
    }

    try {
      if (rows.length) {
        await this.prisma.crm_message_attachments.createMany({ data: rows });
      }
      if (!isProtected) {
        await this.prisma.crm_messages.update({
          where: { id: messageId },
          data: { html_s3_key: htmlKey, storage_status: failed ? 'failed' : 'stored' },
        });
      }
    } catch (error) {
      this.logFailure('storage metadata', snapshot.context, snapshot.to, error);
    }
  }

  private logFailure(
    step: string,
    context: OutboundEmailLogContext,
    to: string,
    error: unknown,
  ): void {
    this.counters.failed += 1;
    this.logger.error(
      `${CAPTURE_FAILURE_LOG_TAG} step=${step.replace(/\s+/g, '_')} Outbound email ${step} not recorded (store ${context?.store_id}, ${context?.origin_key}, ${maskEmail(
        parseRecipientAddresses(to ?? '')[0] ?? '',
      )}): ${errorMessage(error)}`,
    );
  }
}

function originColumns(context: OutboundEmailLogContext) {
  return {
    origin: context.origin,
    origin_key: truncate(context.origin_key, 80),
    origin_name: truncate(context.origin_name, 160),
    template_key: truncate(context.template_key, 120),
    email_template_id: context.email_template_id ?? null,
    // System outbound: «Automático» badge. A notification a staff member sent
    // by hand (e.g. «Enviar factura») carries `sent_by_user_id` and is not.
    is_automatic:
      (context.origin === 'notification' || context.origin === 'flow') &&
      !context.sent_by_user_id,
  };
}

function failureReason(address: string, result: EmailResult): DeliveryReasonCode {
  if (!isValidEmailAddress(address)) return 'invalid_address';
  return result.failureReason ?? providerFailureReason(result.error);
}

function failedEventRaw(error: string | undefined): { raw?: { provider_error: string } } {
  const excerpt = providerErrorExcerpt(error);
  return excerpt ? { raw: { provider_error: excerpt } } : {};
}

/** Longest provider error kept on the `failed` event (support diagnosis). */
export const MAX_PROVIDER_ERROR_LENGTH = 500;

/**
 * r10 H4: bounded excerpt of the provider's own error for support, with
 * addresses masked. Shown to nobody in the store (`error_message` keeps the
 * plain-language reason).
 */
function providerErrorExcerpt(error: string | undefined): string | null {
  if (!error) return null;
  const masked = error.replace(/[^\s<>()"',;:]+@[^\s<>()"',;:]+/g, (address) => maskEmail(address));
  return truncate(masked.trim(), MAX_PROVIDER_ERROR_LENGTH);
}

function assertInTime(deadline: number): void {
  if (Date.now() > deadline) throw new Error('outbound email capture timed out');
}

function truncate(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  return value.length > max ? value.slice(0, max) : value;
}

function byteLength(content: Buffer | undefined): number {
  return Buffer.isBuffer(content) ? content.length : 0;
}

function attachmentSize(attachment: OutboundEmailAttachmentSnapshot): number {
  return attachment.size ?? byteLength(attachment.content);
}

/** Plain-text summary from the text part, or from the HTML without markup. */
export function summarize(text: string | undefined, html: string): string | null {
  const source =
    text && text.trim()
      ? text
      : stripTags(html ?? '')
          .replace(/&nbsp;/gi, ' ')
          .replace(/&amp;/gi, '&')
          .replace(/&lt;/gi, '<')
          .replace(/&gt;/gi, '>')
          .replace(/&quot;/gi, '"')
          .replace(/&#39;/gi, "'");
  const collapsed = source.replace(/\s+/g, ' ').trim();
  return truncate(collapsed, BODY_SUMMARY_MAX_LENGTH);
}

const SKIPPED_BLOCKS = ['style', 'script', 'head'] as const;

/**
 * Text of an HTML document: tags out, `<style>`, `<script>` and `<head>`
 * blocks out with their content. One linear pass (r5 H13): the store writes
 * campaign HTML, and a backtracking regex over a large document with
 * unclosed tags would block the event loop that also sends the emails.
 * Every `indexOf` moves forward and a closing tag that is not there is
 * remembered, so no position is scanned more than a bounded number of times.
 */
export function stripTags(html: string): string {
  // ASCII-only, so every index of `lower` is an index of `html` too
  // (`'İ'.toLowerCase()` is two code units).
  const lower = asciiLowerCase(html);
  const nextClose = new Map<string, number>();
  const parts: string[] = [];
  let i = 0;
  let nextGt = -2;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      parts.push(html.slice(i));
      break;
    }
    parts.push(html.slice(i, lt));
    if (nextGt !== -1 && nextGt <= lt) nextGt = html.indexOf('>', lt + 1);
    if (nextGt === -1) {
      // No `>` left: the rest is not a tag (same as the former regex).
      parts.push(html.slice(lt));
      break;
    }
    const gt = nextGt;
    parts.push(' ');
    i = gt + 1;
    const block = SKIPPED_BLOCKS.find(
      (tag) =>
        lower.startsWith(tag, lt + 1) &&
        !/[a-z0-9-]/.test(lower.charAt(lt + 1 + tag.length)),
    );
    if (!block) continue;
    let close = nextClose.get(block);
    if (close === undefined || (close !== -1 && close < gt)) {
      close = lower.indexOf(`</${block}`, gt + 1);
      nextClose.set(block, close);
    }
    if (close === -1) continue;
    const end = html.indexOf('>', close);
    i = end === -1 ? html.length : end + 1;
  }
  return parts.join('');
}

function textAsHtml(text: string): string {
  const escaped = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return `<pre style="white-space:pre-wrap;font-family:inherit">${escaped}</pre>`;
}

/** S3-safe file name of an attachment (also used by the inbox reply receiver). */
export function safeFilename(filename: string): string {
  const cleaned = (filename || 'adjunto')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._]+/, '')
    .slice(0, 120);
  return cleaned || 'adjunto';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
