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
  signerPending,
  type SupportedBank,
} from '../payment-validation.types';
import { addressDomain, addressOf, normalizeForwarder } from './email-headers.util';
import {
  htmlToText,
  looksLikeTransferNotice,
  readBancolombiaNotice,
  type NoticeMail,
  type ParsedBankNotice,
} from './bancolombia-notice.parser';
import { looksLikeNequiIncoming, readNequiNotice } from './nequi-notice.parser';
import { onlyAccountOfBank } from '../services/recipient-account.util';
import { saveFromStoreMail } from '../sources/held-copies';
import { NoticeData, ownHashes, sourceHashes } from '../sources/notice-copies';
import {
  createPrimarySource,
  lockAssistant,
  sourceAccounts,
  SOURCE_RELATIONS,
  storeSources,
  StoreSource,
  toStoreSource,
} from '../sources/notice-source.store';
import { PaymentNoticeHoldsService } from '../sources/payment-notice-holds.service';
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

/** El correo por el que entró y la tienda donde se registra lo que no lleva datos. */
interface Inbox {
  source: StoreSource;
  store_id: number;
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
 * the owning store (QUI-1197, S2). Every mail that sends notices has its own
 * opaque address (`payment_notice_sources`, QUI-1467).
 *
 * - Unknown address or assistant/email switch off: `ignored`, nothing stored (S10).
 * - Virus/spam, oversized or not-from-a-bank mails: stored as `discarded` with
 *   only the reason and the date: no sender, subject or body (D8).
 * - Gmail forwarding confirmation: its code (or its Google link when there is no
 *   code) is stored encrypted on the settings. The link is never opened here.
 * - A bank notice is `unassigned` only when its DKIM/ARC signature is valid for
 *   the bank domain AND it arrives from the mail authorized for THAT address,
 *   while it is neither paused nor removed; otherwise it is `untrusted` and
 *   never validates a payment by itself.
 * - The same payment through two mails counts once in the whole organization (`findOriginal`).
 *   When the mails are of different stores, the one with the sale keeps it (`regroup`).
 * - A mail of the organization: `PaymentNoticeHoldsService` finds the store.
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
    private readonly holds: PaymentNoticeHoldsService,
  ) {}

  async receive(delivery: PaymentNoticeDelivery): Promise<PaymentNoticeOutcome> {
    const at = delivery.recipient.lastIndexOf('@');
    const local = at > 0 ? delivery.recipient.slice(0, at).toLowerCase() : '';
    const domain = at > 0 ? delivery.recipient.slice(at + 1).toLowerCase() : '';
    if (!PAYMENT_MAILBOX_ALIAS.test(local) || !domain) return { status: 'ignored' };

    const inbox = await this.findInbox(local, domain);
    if (!inbox) return { status: 'ignored' };
    const { source, store_id } = inbox;

    try {
      return await RequestContextService.runIsolated(
        { store_id, organization_id: source.organization_id, is_super_admin: false, is_owner: false },
        () => this.receiveInStore(inbox, delivery),
      );
    } catch (e) {
      if (isTransient(e)) {
        this.logger.warn(`Payment notice source ${source.id}: mail deferred after a transient failure.`);
        throw e;
      }
      this.logger.warn(`Payment notice source ${source.id}: mail could not be processed.`);
      return { status: 'discarded' };
    }
  }

  /** An unknown address owns no tenant, and a store with the assistant switched off stores nothing. */
  private async findInbox(local: string, domain: string): Promise<Inbox | null> {
    const db = this.prisma.withoutScope();
    const row = await db.payment_notice_sources.findFirst({
      where: { mailbox_local_part: local, mailbox_domain: domain },
      include: SOURCE_RELATIONS,
    });
    const source = row ? toStoreSource(row as never) : await this.adoptSettings(local, domain);
    if (!source) return null;
    const on = await db.payment_assistant_settings.findFirst({
      where: { store_id: { in: source.store_ids }, enabled: true, notices_email_enabled: true },
      select: { store_id: true },
      orderBy: { store_id: 'asc' },
    });
    return on ? { source, store_id: on.store_id } : null;
  }

  /**
   * An address still kept only in the settings (written by the previous version
   * during a deploy) becomes the first mail of its store. A store that already
   * has mails, even removed ones, never goes back to it: a removed mail would
   * be trusted again.
   */
  private async adoptSettings(local: string, domain: string): Promise<StoreSource | null> {
    const db = this.prisma.withoutScope();
    const where = { mailbox_local_part: local, mailbox_domain: domain };
    const found = await db.payment_assistant_settings.findFirst({ where, select: { store_id: true } });
    if (!found) return null;
    const store = await db.stores.findFirst({ where: { id: found.store_id }, select: { organization_id: true } });
    if (!store) return null;
    return db.$transaction(async (tx) => {
      await lockAssistant(tx, found.store_id);
      const existing = await storeSources(tx, found.store_id);
      if (existing.length) return existing.find((source) => source.mailbox_local_part === local) ?? null;
      const settings = await tx.payment_assistant_settings.findFirst({
        where,
        include: { destination_accounts: { select: { bank_account_id: true } } },
      });
      if (!settings) return null;
      return createPrimarySource(tx as never, {
        storeId: found.store_id,
        organizationId: store.organization_id,
        settings,
        accountIds: settings.destination_accounts.map((account) => account.bank_account_id),
        isFirst: true,
      });
    });
  }

  private async receiveInStore(inbox: Inbox, delivery: PaymentNoticeDelivery): Promise<PaymentNoticeOutcome> {
    const { source } = inbox;
    const shared = source.scope === 'organization';
    const key = { ses_message_id: delivery.ses_message_id };
    const seen =
      !shared &&
      (await this.prisma.bank_payment_notices.findFirst({ where: { store_id: inbox.store_id, ...key }, select: { id: true } }));
    // A copy of a notice that waits for its store is kept with it.
    if (seen || (await this.holds.alreadySeen(source.id, key))) return { status: 'duplicate' };

    if (delivery.facts.virus_status !== 'PASS') return this.discard(inbox, delivery, 'virus');
    if (delivery.facts.spam_status === 'FAIL') return this.discard(inbox, delivery, 'spam');

    const sender = delivery.from_header ? addressOf(delivery.from_header) : null;
    if (sender === GMAIL_FORWARDING_SENDER) return this.receiveGmailCode(inbox, delivery);

    const bank = bankFor(delivery.from_header);
    // Not a bank mail: discarded without reading or keeping anything (D8).
    if (!bank) {
      return this.discard(inbox, delivery, refusalReason(delivery.from_header, source.email));
    }

    const raw = await this.readRaw(delivery);
    if (raw === 'too_large') return this.discard(inbox, delivery, 'too_large');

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
      return this.discard(inbox, delivery, 'unreadable');
    }
    const html = typeof parsedMail.html === 'string' ? parsedMail.html : '';
    const htmlText = htmlToText(html);
    const subject = typeof parsedMail.subject === 'string' ? parsedMail.subject : '';
    const text = (parsedMail.text || htmlText).toString();

    // Remitente autorizado (ticket 21): el remitente de SOBRE del reenvío
    // automático debe ser el correo configurado y SES debe haberlo validado
    // con SPF. Las cabeceras como `X-Forwarded-For` no cuentan: no van
    // firmadas y las controla quien envía.
    const forwarderSetting = normalizeForwarder(source.email);
    const forwarder = delivery.spf_status === 'PASS' ? normalizeForwarder(delivery.envelope_sender) : null;
    const forwarderAuthorized = forwarderSetting !== null && forwarder === forwarderSetting;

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
      return this.discard(inbox, delivery, 'not_payment_notice');
    }
    // Paused or removed: its notices stop counting right away (QUI-1467).
    const listening = source.status === 'active' || source.status === 'pending';
    const trusted = signature.verified && forwarderAuthorized && listening;
    // The bank is proven, or Vendix cannot check this bank yet: the mail itself did its job.
    const fromBank = signature.verified || signerPending(bank);
    const misdirected =
      listening && fromBank && !!forwarder && !forwarderAuthorized && (await this.isAnotherListedMail(source, forwarder));
    const refusal = !listening
      ? `source_${source.status}`
      : misdirected
        ? 'other_mailbox'
        : !signature.verified
          ? 'unsigned'
          : 'forwarder_not_authorized';
    // QUI-1450: Nequi never says which account received the money. It is proven
    // only when the bank signed `To`, it is the registered owner, and that mail
    // has a single account of that bank. Otherwise a person decides.
    const recipientProven =
      !!parsed && byRecipient && trusted && normalizeForwarder(signature.signed_recipient) === forwarderSetting;
    const normalizedText = text.replace(/\s+/g, ' ').trim();
    const baseHash = createHash('sha256')
      .update(`${(parsedMail.messageId ?? '').trim()}\n${normalizedText}`)
      .digest('hex');
    const data: NoticeData = {
      status: trusted ? 'unassigned' : 'untrusted',
      bank: bank.key,
      amount: parsed?.amount ?? null,
      currency: 'COP',
      occurred_at: parsed?.occurred_at ?? null,
      destination_account_last4: parsed?.destination_account_last4 ?? null,
      payer_name: parsed?.payer_name ?? null,
      reference: parsed?.reference ?? null,
      ...(parsed?.payer_bank ? { payer_bank: parsed.payer_bank.slice(0, 80) } : {}),
      parse_status: !parsed ? 'unrecognized' : parsed.issues.length ? 'partial' : 'template',
      signature_method: signature.method,
      signature_verified: signature.verified,
      signing_domain: signature.signing_domain,
      forwarder_authorized: forwarderAuthorized,
      status_reason: trusted ? null : refusal,
      // An authentic notice from a mail that is not in the list: the store is offered to add it.
      ...(listening && fromBank && forwarder && !forwarderAuthorized && !misdirected ? { unlisted_forwarder_email: forwarder } : {}),
      ses_message_id: delivery.ses_message_id,
      raw_bucket: delivery.raw_bucket,
      raw_key: delivery.raw_key,
      raw_expires_at: new Date(delivery.received_at.getTime() + NOTICE_RAW_RETENTION_DAYS * DAY_MS),
      received_at: delivery.received_at,
    };

    // No store is asked about the notices of an organization mail that is paused or removed.
    if (shared && !listening) return { status: 'discarded' };

    let outcome: PaymentNoticeOutcome;
    try {
      outcome = shared
        ? await this.holds.deliver({ source, data, baseHash, recipientProven })
        : await this.store(inbox, data, baseHash, recipientProven);
    } catch (e) {
      if (isUniqueViolation(e)) return { status: 'duplicate' };
      throw e;
    }
    if (outcome.status === 'accepted') {
      await this.touchLastNotice(inbox, forwarderAuthorized && listening && fromBank);
    }
    return outcome;
  }

  /** That mail is in the list of these stores: only its forwarding points to the address of another one. */
  private async isAnotherListedMail(source: StoreSource, forwarder: string): Promise<boolean> {
    const others = await this.prisma.withoutScope().payment_notice_sources.findMany({
      where: {
        id: { not: source.id },
        organization_id: source.organization_id,
        status: { not: 'removed' },
        email: { not: null },
        stores: { some: { store_id: { in: source.store_ids } } },
      },
      select: { email: true },
    });
    return others.some((other) => normalizeForwarder(other.email) === forwarder);
  }

  private async store(
    inbox: Inbox,
    data: NoticeData,
    baseHash: string,
    recipientProven: boolean,
  ): Promise<PaymentNoticeOutcome> {
    const { source, store_id } = inbox;
    const content_hash = { in: ownHashes(baseHash, source) };
    const repeated = await this.prisma.bank_payment_notices.findFirst({ where: { store_id, content_hash }, select: { id: true } });
    if (repeated || (await this.holds.alreadySeen(source.id, { content_hash: { in: sourceHashes(baseHash, source.id) } }))) return { status: 'duplicate' };
    const sources = await storeSources(this.prisma, store_id);
    const last4 = recipientProven
      ? await onlyAccountOfBank(this.prisma, data.bank, source.account_ids, await sourceAccounts(this.prisma, sources, source.id))
      : null;
    // Without the store scope: the same payment may already be in another store.
    const saved = await this.prisma.withoutScope().$transaction(
      (tx) =>
        saveFromStoreMail(tx, {
          storeId: store_id,
          source,
          baseHash,
          recipientProven,
          data: last4 ? { ...data, destination_account_last4: last4 } : data,
        }),
      { timeout: 20_000 },
    );
    return { status: 'accepted', notice_id: await this.holds.settled(saved), kind: 'notice' };
  }

  /** Gmail forwarding confirmation: keep the code (or the link, without one) encrypted for the owner to read; no notice row. */
  private async receiveGmailCode(inbox: Inbox, delivery: PaymentNoticeDelivery): Promise<PaymentNoticeOutcome> {
    if (inbox.source.status === 'removed') return { status: 'ignored' };
    if (!delivery.facts.gmail_authenticated) return this.discard(inbox, delivery, 'not_bank_sender');
    const raw = await this.readRaw(delivery);
    if (raw === 'too_large') return this.discard(inbox, delivery, 'too_large');
    let text = '';
    let html = '';
    try {
      const parsed = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true, skipTextLinks: true });
      html = typeof parsed.html === 'string' ? parsed.html : '';
      text = parsed.text || htmlToText(html);
    } catch {
      return this.discard(inbox, delivery, 'unreadable');
    }
    const confirmation =
      extractGmailForwardingCode(text) ?? extractGmailForwardingLink(text) ?? extractGmailForwardingLink(html);
    if (!confirmation) return this.discard(inbox, delivery, 'not_bank_sender');
    const now = new Date();
    await this.prisma.withoutScope().payment_notice_sources.updateMany({
      where: { id: inbox.source.id, status: { not: 'removed' } },
      data: {
        gmail_code_encrypted: this.encryption.encrypt(confirmation),
        gmail_code_received_at: now,
        gmail_code_expires_at: new Date(now.getTime() + GMAIL_CODE_TTL_MS),
      },
    });
    return { status: 'accepted', notice_id: null, kind: 'gmail_code' };
  }

  /** Stores only the reason and the date: no sender, subject, body or raw pointer. */
  private async discard(inbox: Inbox, delivery: PaymentNoticeDelivery, reason: string): Promise<PaymentNoticeOutcome> {
    // Nothing about the other mails of someone who is no longer in the list.
    if (inbox.source.status === 'removed') return { status: 'discarded' };
    try {
      await this.prisma.bank_payment_notices.create({
        data: {
          store_id: inbox.store_id,
          source_id: inbox.source.id,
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

  /** `confirmed`: an authentic notice arrived from that very mail, so it is proven. */
  private async touchLastNotice({ source, store_id }: Inbox, confirmed: boolean): Promise<void> {
    const now = new Date();
    try {
      // An organization mail dates the store that got the notice when it delivers it.
      if (source.scope === 'store') {
        await this.prisma.payment_assistant_settings.updateMany({ where: { store_id }, data: { last_notice_at: now } });
      }
      if (!confirmed) return;
      const db = this.prisma.withoutScope();
      await db.payment_notice_sources.updateMany({ where: { id: source.id }, data: { last_notice_at: now } });
      // `status` and `email` again: it may have been paused or changed meanwhile.
      await db.payment_notice_sources.updateMany({
        where: { id: source.id, status: 'pending', email: source.email },
        data: { status: 'active', confirmed_at: now },
      });
    } catch {
      // The notice is already stored; a stale "last notice" indicator is harmless.
      this.logger.warn(`Payment notice source ${source.id}: last notice date could not be updated.`);
    }
  }
}
