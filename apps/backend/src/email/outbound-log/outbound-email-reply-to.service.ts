import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { emailReceptionLink } from '../../common/utils/email-reception-link.util';
import { generateCrmReplyLocalPart } from './crm-reply-mailbox';
import { parseRecipientAddresses } from './outbound-email-address';
import { isInternalAddress, loadStoreInternalAddresses } from './outbound-email-staff';

/**
 * A store's answer (mailbox or "keep the Reply-To") is fresh this long: every
 * process (API replicas and the worker) sees a change of
 * `crm.email_replies_to_inbox`, or a new staff member, within this time.
 * Accepted delay (r7 N5, D121): the settings modal says so.
 */
export const REPLY_TO_CACHE_TTL_MS = 60_000;
/** After a lookup failure the store keeps its Reply-To this long before retrying. */
export const REPLY_TO_ERROR_TTL_MS = 15_000;

/**
 * QUI-1198 P6: decides whether an email registered in the store inbox goes out
 * with `Reply-To: bandeja-<token>@<reception domain>`, so the customer's reply
 * lands in the conversation instead of the store mailbox.
 *
 * Only when the environment receives email (`emailReceptionLink`) and the
 * store turned on `crm.email_replies_to_inbox`. Without reception it answers
 * `null` without any I/O, so the send is the same as before.
 *
 * r7 H1: never for an internal recipient. The same background lookup loads
 * the store's internal addresses (staff of its organization, the
 * organization's mailbox, Vendix reception mailboxes); a send with any of
 * them among its recipients keeps its current Reply-To, so the team never
 * answers into the customer inbox.
 *
 * Golden rule: the send never waits for this. `resolve` is synchronous and
 * only reads an in-memory cache; a missing or stale entry starts one lookup
 * in the background. Until a store's first lookup finishes (once per process)
 * its emails keep their current Reply-To; a stale entry keeps being served
 * while it refreshes. A lookup failure never rejects: the email keeps its
 * current Reply-To.
 */
@Injectable()
export class OutboundEmailReplyToService {
  private readonly logger = new Logger(OutboundEmailReplyToService.name);
  private readonly cache = new Map<number, ReplyToEntry & { expires: number }>();
  private readonly pending = new Map<number, Promise<ReplyToEntry>>();

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Inbox mailbox address for an email of the store to `to`, or `null` to
   * keep the current Reply-To. Never does I/O on the caller's path and never
   * throws.
   */
  resolve(storeId: number, to: string): string | null {
    try {
      if (!emailReceptionLink(this.config)) return null;
      if (!Number.isInteger(storeId) || storeId <= 0) return null;
      const cached = this.cache.get(storeId);
      if (!cached || cached.expires <= Date.now()) void this.lookupOnce(storeId);
      if (!cached?.address) return null;
      const recipients = parseRecipientAddresses(to);
      if (!recipients.length) return null;
      return recipients.some((address) => isInternalAddress(address, cached.internal))
        ? null
        : cached.address;
    } catch (error) {
      this.logger.error(`Reply-To lookup failed (store ${storeId}): ${errorMessage(error)}`);
      return null;
    }
  }

  /** One background lookup per store at a time; it never rejects. */
  private lookupOnce(storeId: number): Promise<ReplyToEntry> {
    const running = this.pending.get(storeId);
    if (running) return running;
    const lookup = this.lookup(storeId)
      .then((entry) => {
        this.cache.set(storeId, { ...entry, expires: Date.now() + REPLY_TO_CACHE_TTL_MS });
        return entry;
      })
      .catch((error) => {
        this.logger.error(`Reply-To lookup failed (store ${storeId}): ${errorMessage(error)}`);
        this.cache.set(storeId, { ...KEEP_REPLY_TO, expires: Date.now() + REPLY_TO_ERROR_TTL_MS });
        return KEEP_REPLY_TO;
      })
      .finally(() => this.pending.delete(storeId));
    this.pending.set(storeId, lookup);
    return lookup;
  }

  private async lookup(storeId: number): Promise<ReplyToEntry> {
    const domain = emailReceptionLink(this.config)?.domain;
    if (!domain) return KEEP_REPLY_TO;
    const row = await this.prisma.store_settings.findUnique({
      where: { store_id: storeId },
      select: { settings: true },
    });
    if (!repliesToInbox(row?.settings)) return KEEP_REPLY_TO;
    const internal = await loadStoreInternalAddresses(this.prisma, storeId);
    if (!internal) {
      this.logger.warn(
        `Store ${storeId}: too many staff addresses to tell them apart; its emails keep their Reply-To.`,
      );
      return KEEP_REPLY_TO;
    }
    const box = await this.mailboxOf(storeId, domain);
    // A mailbox of another reception domain (environment moved) receives nothing here.
    return box.domain === domain
      ? { address: `${box.local_part}@${box.domain}`, internal }
      : KEEP_REPLY_TO;
  }

  /** The mailbox is created the first time a store with the setting on sends. */
  private async mailboxOf(
    storeId: number,
    domain: string,
  ): Promise<{ local_part: string; domain: string }> {
    const select = { local_part: true, domain: true } as const;
    const existing = await this.prisma.crm_email_mailboxes.findUnique({
      where: { store_id: storeId },
      select,
    });
    if (existing) return existing;
    try {
      return await this.prisma.crm_email_mailboxes.create({
        data: { store_id: storeId, local_part: generateCrmReplyLocalPart(), domain },
        select,
      });
    } catch (error) {
      // Two sends of the same store at once: the loser reads the winner's row.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const winner = await this.prisma.crm_email_mailboxes.findUnique({
          where: { store_id: storeId },
          select,
        });
        if (winner) return winner;
      }
      throw error;
    }
  }
}

/** Mailbox of the store (or `null`) and the internal addresses that never get it. */
interface ReplyToEntry {
  address: string | null;
  internal: ReadonlySet<string>;
}

const KEEP_REPLY_TO: ReplyToEntry = { address: null, internal: new Set() };

/** Only an explicit `true` in `settings.crm.email_replies_to_inbox` turns it on. */
function repliesToInbox(settings: unknown): boolean {
  if (!settings || typeof settings !== 'object') return false;
  const crm = (settings as { crm?: unknown }).crm;
  return (
    !!crm &&
    typeof crm === 'object' &&
    (crm as { email_replies_to_inbox?: unknown }).email_replies_to_inbox === true
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
