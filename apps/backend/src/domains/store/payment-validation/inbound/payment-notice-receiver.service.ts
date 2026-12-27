import { HttpException, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { simpleParser } from 'mailparser';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors';
import { EncryptionService } from '../../../../common/services/encryption.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  GMAIL_FORWARDING_SENDER,
  extractGmailForwardingCode,
  extractGmailForwardingLink,
} from '../../../received-documents/services/gmail-forwarding-code.util';
import {
  NOTICE_RAW_RETENTION_DAYS,
  PAYMENT_MAILBOX_ALIAS,
  SUPPORTED_BANKS,
  neverSendsAccount,
  type SupportedBank,
} from '../payment-validation.types';
import { addressDomain, addressOf } from './email-headers.util';
import {
  htmlToText,
  looksLikeTransferNotice,
  readBancolombiaNotice,
  type NoticeMail,
  type ParsedBankNotice,
} from './bancolombia-notice.parser';
import { looksLikeNequiIncoming, readNequiNotice } from './nequi-notice.parser';
import { onlyAccountOfBank } from '../services/recipient-account.util';
import { EmailSignatureVerifierService } from './email-signature-verifier.service';
import type {
  PaymentNoticeDelivery,
  PaymentNoticeOutcome,
  PaymentNoticeReceiver,
} from './payment-notice.types';

/** Hard cap of the raw mail we read (the bucket keeps larger ones, we never parse them). */
export const NOTICE_RAW_MAX_BYTES = 512 * 1024;
const GMAIL_CODE_TTL_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

interface SettingsRow {
  id: number;
  store_id: number;
  enabled: boolean;
  notices_email_enabled: boolean;
  authorized_forwarder_email: string | null;
}

/** A storage/network failure while reading the raw mail: the delivery is retried. */
class TransientNoticeError extends Error {}

/**
 * Database, storage and network failures are retried (the receiver throws);
 * business refusals and bugs in a single mail are final.
 */
function isTransient(e: unknown): boolean {
  if (e instanceof TransientNoticeError) return true;
  if (e instanceof VendixHttpException) return false;
  if (e instanceof HttpException) {
    const reason = (e.getResponse() as { reason_code?: string } | string | null) ?? null;
    return typeof reason === 'object' && reason?.reason_code === 'TECHNICAL_PROCESSING_ERROR';
  }
  const name = (e as { name?: string })?.name ?? '';
  if (name === 'PrismaClientValidationError') return false;
  return name.startsWith('PrismaClient') || typeof (e as { code?: unknown })?.code === 'string';
}

const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === 'P2002';

/** Lowercase address without the `+tag` of its local part (`user+caf_=x@gmail.com` -> `user@gmail.com`). */
export function normalizeForwarder(address: string | null | undefined): string | null {
  const addr = address ? addressOf(address) : null;
  if (!addr) return null;
  const at = addr.lastIndexOf('@');
  const local = addr.slice(0, at).split('+')[0];
  return local ? `${local}@${addr.slice(at + 1)}` : null;
}

function bankFor(fromHeader: string | null): SupportedBank | null {
  const fromDomain = fromHeader ? addressDomain(fromHeader) : null;
  if (!fromDomain) return null;
  const address = addressOf(fromHeader as string);
  return (
    SUPPORTED_BANKS.find(
      (bank) =>
        bank.status === 'active' &&
        (bank.sender_domains.some((d) => fromDomain === d || fromDomain.endsWith('.' + d)) ||
          (!!address && !!bank.sender_addresses?.includes(address))),
    ) ?? null
  );
}

/**
 * Why a mail that is not from a supported bank is refused, so the store knows
 * how to fix it (QUI-1447). It only explains: it never makes a mail trusted.
 * - `manual_forward`: the authorized person forwarded it by hand (`From` is them).
 * - `bank_not_supported`: it comes from a bank Vendix cannot read yet.
 */
function refusalReason(fromHeader: string | null, forwarder: string | null): string {
  const sender = normalizeForwarder(fromHeader);
  if (sender && sender === normalizeForwarder(forwarder)) return 'manual_forward';
  const domain = fromHeader ? addressDomain(fromHeader) : null;
  if (domain && SUPPORTED_BANKS.some((bank) => bank.status === 'coming_soon' && domain.includes(bank.key))) {
    return 'bank_not_supported';
  }
  return 'not_bank_sender';
}

/** Reading rules of each active bank. */
const BANK_READERS: Record<string, { read: (mail: NoticeMail) => ParsedBankNotice | null; looksLikeNotice: (text: string) => boolean }> = {
  bancolombia: { read: readBancolombiaNotice, looksLikeNotice: looksLikeTransferNotice },
  nequi: { read: readNequiNotice, looksLikeNotice: looksLikeNequiIncoming },
};

/**
 * Turns a mail delivered to `pagos-<hex32>@...` into a bank payment notice of
 * the owning store (QUI-1197, S2). The box is the opaque address stored in
 * `payment_assistant_settings`; there is no mailbox table.
 *
 * - Unknown address or assistant/email switch off: `ignored`, nothing stored (S10).
 * - Virus/spam, oversized or not-from-a-bank mails: stored as `discarded` with
 *   only the reason and the date: no sender, subject or body (D8).
 * - Gmail forwarding confirmation: its code (or its Google link when there is no
 *   code) is stored encrypted on the settings. The link is never opened here.
 * - A bank notice is `unassigned` only when its DKIM/ARC signature is valid for
 *   the bank domain AND it arrives from the authorized forwarder; otherwise it
 *   is `untrusted` and never validates a payment by itself.
 *
 * Never throws for a bad mail. A throw means a transient failure (database,
 * storage): the queue delivers the mail again.
 */
@Injectable()
export class PaymentNoticeReceiverService implements PaymentNoticeReceiver {
  private readonly logger = new Logger(PaymentNoticeReceiverService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly encryption: EncryptionService,
    private readonly signatures: EmailSignatureVerifierService,
  ) {}

  async receive(delivery: PaymentNoticeDelivery): Promise<PaymentNoticeOutcome> {
    const at = delivery.recipient.lastIndexOf('@');
    const local = at > 0 ? delivery.recipient.slice(0, at).toLowerCase() : '';
    const domain = at > 0 ? delivery.recipient.slice(at + 1).toLowerCase() : '';
    if (!PAYMENT_MAILBOX_ALIAS.test(local) || !domain) return { status: 'ignored' };

    const db = this.prisma.withoutScope();
    const settings = (await db.payment_assistant_settings.findFirst({
      where: { mailbox_local_part: local, mailbox_domain: domain },
      select: { id: true, store_id: true, enabled: true, notices_email_enabled: true, authorized_forwarder_email: true },
    })) as SettingsRow | null;
    // An unknown address owns no tenant, and a switched-off assistant stores nothing.
    if (!settings || !settings.enabled || !settings.notices_email_enabled) return { status: 'ignored' };
    const store = await db.stores.findFirst({ where: { id: settings.store_id }, select: { organization_id: true } });
    if (!store) return { status: 'ignored' };

    try {
      return await RequestContextService.runIsolated(
        {
          store_id: settings.store_id,
          organization_id: store.organization_id,
          is_super_admin: false,
          is_owner: false,
        },
        () => this.receiveInStore(settings, delivery),
      );
    } catch (e) {
      if (isTransient(e)) {
        this.logger.warn(`Payment notice box ${settings.id}: mail deferred after a transient failure.`);
        throw e;
      }
      this.logger.warn(`Payment notice box ${settings.id}: mail could not be processed.`);
      return { status: 'discarded' };
    }
  }

  private async receiveInStore(settings: SettingsRow, delivery: PaymentNoticeDelivery): Promise<PaymentNoticeOutcome> {
    const seen = await this.prisma.bank_payment_notices.findFirst({
      where: { store_id: settings.store_id, ses_message_id: delivery.ses_message_id },
      select: { id: true },
    });
    if (seen) return { status: 'duplicate' };

    if (delivery.facts.virus_status !== 'PASS') return this.discard(settings, delivery, 'virus');
    if (delivery.facts.spam_status === 'FAIL') return this.discard(settings, delivery, 'spam');

    const sender = delivery.from_header ? addressOf(delivery.from_header) : null;
    if (sender === GMAIL_FORWARDING_SENDER) return this.receiveGmailCode(settings, delivery);

    const bank = bankFor(delivery.from_header);
    // Not a bank mail: discarded without reading or keeping anything (D8).
    if (!bank) {
      return this.discard(settings, delivery, refusalReason(delivery.from_header, settings.authorized_forwarder_email));
    }

    const raw = await this.readRaw(delivery);
    if (raw === 'too_large') return this.discard(settings, delivery, 'too_large');

    const byRecipient = neverSendsAccount(bank.key);
    const signature = await this.signatures.verify(raw, {
      allowed_domains: bank.sender_domains,
      ...(bank.sender_addresses
        ? { from_domains: bank.sender_addresses.map((address) => address.slice(address.lastIndexOf('@') + 1)) }
        : {}),
      ...(byRecipient ? { read_recipient: true } : {}),
    });
    let parsedMail: Awaited<ReturnType<typeof simpleParser>>;
    try {
      parsedMail = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true, skipTextLinks: true });
    } catch {
      return this.discard(settings, delivery, 'unreadable');
    }
    const html = typeof parsedMail.html === 'string' ? parsedMail.html : '';
    const htmlText = htmlToText(html);
    const subject = typeof parsedMail.subject === 'string' ? parsedMail.subject : '';
    const text = (parsedMail.text || htmlText).toString();

    // Remitente autorizado (ticket 21): el remitente de SOBRE del reenvío
    // automático debe ser el correo configurado y SES debe haberlo validado
    // con SPF. Las cabeceras como `X-Forwarded-For` no cuentan: no van
    // firmadas y las controla quien envía.
    const forwarderSetting = normalizeForwarder(settings.authorized_forwarder_email);
    const forwarderAuthorized =
      forwarderSetting !== null &&
      delivery.spf_status === 'PASS' &&
      normalizeForwarder(delivery.envelope_sender) === forwarderSetting;

    // D18: tolerant reading of text and HTML; anything unsafe is `null`
    // (stored `unrecognized`, «sin leer / revisar») and an unsure account is
    // `partial`: both are kept for manual review and never auto-confirm.
    const reader = BANK_READERS[bank.key];
    const parsed = reader?.read({ subject, text: parsedMail.text, html }) ?? null;
    // Ticket 30: mail from the bank's domain that is not a money movement
    // (marketing, security alerts) is discarded without keeping the original.
    // An unknown notice FORMAT (amount + transfer wording) is kept as
    // `unrecognized` for manual review.
    if (!parsed && !(reader?.looksLikeNotice ?? looksLikeTransferNotice)(`${subject}\n${text}\n${htmlText}`)) {
      return this.discard(settings, delivery, 'not_payment_notice');
    }
    const trusted = signature.verified && forwarderAuthorized;
    // QUI-1450: Nequi never says which account received the money. It is proven
    // only when the bank signed `To`, it is the registered owner, and the store
    // has a single account of that bank. Otherwise a person decides.
    const provenAccount =
      parsed && byRecipient && trusted && normalizeForwarder(signature.signed_recipient) === forwarderSetting
        ? await onlyAccountOfBank(this.prisma, bank.key, await this.destinationIds(settings))
        : null;
    const normalizedText = text.replace(/\s+/g, ' ').trim();
    const contentHash = createHash('sha256')
      .update(`${(parsedMail.messageId ?? '').trim()}\n${normalizedText}`)
      .digest('hex');

    const duplicate = await this.prisma.bank_payment_notices.findFirst({
      where: { store_id: settings.store_id, content_hash: contentHash },
      select: { id: true },
    });
    if (duplicate) return { status: 'duplicate' };

    try {
      const created = await this.prisma.bank_payment_notices.create({
        data: {
          store_id: settings.store_id,
          status: trusted ? 'unassigned' : 'untrusted',
          bank: bank.key,
          amount: parsed?.amount ?? null,
          currency: 'COP',
          occurred_at: parsed?.occurred_at ?? null,
          destination_account_last4: parsed?.destination_account_last4 ?? provenAccount,
          payer_name: parsed?.payer_name ?? null,
          reference: parsed?.reference ?? null,
          ...(parsed?.payer_bank ? { payer_bank: parsed.payer_bank.slice(0, 80) } : {}),
          parse_status: !parsed ? 'unrecognized' : parsed.issues.length ? 'partial' : 'template',
          signature_method: signature.method,
          signature_verified: signature.verified,
          signing_domain: signature.signing_domain,
          forwarder_authorized: forwarderAuthorized,
          status_reason: trusted ? null : !signature.verified ? 'unsigned' : 'forwarder_not_authorized',
          ses_message_id: delivery.ses_message_id,
          content_hash: contentHash,
          raw_bucket: delivery.raw_bucket,
          raw_key: delivery.raw_key,
          raw_expires_at: new Date(delivery.received_at.getTime() + NOTICE_RAW_RETENTION_DAYS * DAY_MS),
          received_at: delivery.received_at,
        },
        select: { id: true },
      });
      await this.touchLastNotice(settings);
      return { status: 'accepted', notice_id: created.id, kind: 'notice' };
    } catch (e) {
      if (isUniqueViolation(e)) return { status: 'duplicate' };
      throw e;
    }
  }

  private async destinationIds(settings: SettingsRow): Promise<number[]> {
    const rows: Array<{ bank_account_id: number }> = await this.prisma.payment_assistant_destination_accounts.findMany({
      where: { store_id: settings.store_id, settings_id: settings.id },
      select: { bank_account_id: true },
    });
    return rows.map((row) => row.bank_account_id);
  }

  /** Gmail forwarding confirmation: keep the code (or the link, without one) encrypted for the owner to read; no notice row. */
  private async receiveGmailCode(settings: SettingsRow, delivery: PaymentNoticeDelivery): Promise<PaymentNoticeOutcome> {
    if (!delivery.facts.gmail_authenticated) return this.discard(settings, delivery, 'not_bank_sender');
    const raw = await this.readRaw(delivery);
    if (raw === 'too_large') return this.discard(settings, delivery, 'too_large');
    let text = '';
    let html = '';
    try {
      const parsed = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true, skipTextLinks: true });
      html = typeof parsed.html === 'string' ? parsed.html : '';
      text = parsed.text || htmlToText(html);
    } catch {
      return this.discard(settings, delivery, 'unreadable');
    }
    const confirmation =
      extractGmailForwardingCode(text) ?? extractGmailForwardingLink(text) ?? extractGmailForwardingLink(html);
    if (!confirmation) return this.discard(settings, delivery, 'not_bank_sender');
    const now = new Date();
    await this.prisma.payment_assistant_settings.updateMany({
      where: { id: settings.id, store_id: settings.store_id },
      data: {
        gmail_code_encrypted: this.encryption.encrypt(confirmation),
        gmail_code_received_at: now,
        gmail_code_expires_at: new Date(now.getTime() + GMAIL_CODE_TTL_MS),
      },
    });
    return { status: 'accepted', notice_id: null, kind: 'gmail_code' };
  }

  /** Stores only the reason and the date: no sender, subject, body or raw pointer. */
  private async discard(settings: SettingsRow, delivery: PaymentNoticeDelivery, reason: string): Promise<PaymentNoticeOutcome> {
    try {
      await this.prisma.bank_payment_notices.create({
        data: {
          store_id: settings.store_id,
          status: 'discarded',
          bank: null,
          amount: null,
          currency: 'COP',
          occurred_at: null,
          destination_account_last4: null,
          payer_name: null,
          reference: null,
          parse_status: 'none',
          signature_method: 'none',
          signature_verified: false,
          signing_domain: null,
          forwarder_authorized: false,
          status_reason: reason,
          ses_message_id: delivery.ses_message_id,
          content_hash: createHash('sha256').update(`discarded:${delivery.ses_message_id}`).digest('hex'),
          raw_bucket: null,
          raw_key: null,
          raw_expires_at: null,
          received_at: delivery.received_at,
        },
        select: { id: true },
      });
    } catch (e) {
      if (isUniqueViolation(e)) return { status: 'duplicate' };
      throw e;
    }
    return { status: 'discarded' };
  }

  private async readRaw(delivery: PaymentNoticeDelivery): Promise<Buffer | 'too_large'> {
    try {
      const stream = await delivery.openRaw();
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of stream) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        size += bytes.length;
        if (size > NOTICE_RAW_MAX_BYTES) {
          stream.destroy();
          return 'too_large';
        }
        chunks.push(bytes);
      }
      return Buffer.concat(chunks);
    } catch (e) {
      throw new TransientNoticeError(e instanceof Error ? e.message : 'raw mail could not be read');
    }
  }

  private async touchLastNotice(settings: SettingsRow): Promise<void> {
    try {
      await this.prisma.payment_assistant_settings.updateMany({
        where: { id: settings.id, store_id: settings.store_id },
        data: { last_notice_at: new Date() },
      });
    } catch {
      // The notice is already stored; a stale "last notice" indicator is harmless.
      this.logger.warn(`Payment notice box ${settings.id}: last notice date could not be updated.`);
    }
  }
}
