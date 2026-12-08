import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import {
  crmReplyReceptionDomain,
  emailReceptionEnabled,
  generateCrmReplyLocalPart,
} from './crm-reply-mailbox';

/** The send waits at most this for the Reply-To; past it, it keeps the current one. */
export const REPLY_TO_RESOLVE_TIMEOUT_MS = 250;
/** A store's answer (mailbox or "keep the Reply-To") is reused this long. */
export const REPLY_TO_CACHE_TTL_MS = 60_000;
/** After a lookup failure the store keeps its Reply-To this long before retrying. */
export const REPLY_TO_ERROR_TTL_MS = 15_000;

/**
 * QUI-1198 P6: decides whether an email registered in the store inbox goes out
 * with `Reply-To: bandeja-<token>@<reception domain>`, so the customer's reply
 * lands in the conversation instead of the store mailbox.
 *
 * Only when the environment receives email (`EMAIL_RECEPTION_ENABLED=true`)
 * and the store turned on `crm.email_replies_to_inbox`. With the environment
 * off it answers `null` without any I/O, so the send is the same as before.
 * It never rejects and never makes a send wait more than
 * {@link REPLY_TO_RESOLVE_TIMEOUT_MS}: on a timeout or an error the email
 * keeps its current Reply-To.
 */
@Injectable()
export class OutboundEmailReplyToService {
  private readonly logger = new Logger(OutboundEmailReplyToService.name);
  private readonly cache = new Map<number, { address: string | null; expires: number }>();
  private readonly pending = new Map<number, Promise<string | null>>();

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly config: ConfigService,
  ) {}

  /** Inbox mailbox address for the store, or `null` to keep the current Reply-To. */
  async resolve(storeId: number): Promise<string | null> {
    try {
      if (!emailReceptionEnabled(this.config)) return null;
      if (!Number.isInteger(storeId) || storeId <= 0) return null;
      const cached = this.cache.get(storeId);
      if (cached && cached.expires > Date.now()) return cached.address;
      return await withTimeout(this.lookupOnce(storeId), REPLY_TO_RESOLVE_TIMEOUT_MS);
    } catch (error) {
      this.logger.error(`Reply-To lookup failed (store ${storeId}): ${errorMessage(error)}`);
      return null;
    }
  }

  /** One lookup per store at a time; a slow one still fills the cache for the next send. */
  private lookupOnce(storeId: number): Promise<string | null> {
    const running = this.pending.get(storeId);
    if (running) return running;
    const lookup = this.lookup(storeId)
      .then((address) => {
        this.cache.set(storeId, { address, expires: Date.now() + REPLY_TO_CACHE_TTL_MS });
        return address;
      })
      .catch((error) => {
        this.logger.error(`Reply-To lookup failed (store ${storeId}): ${errorMessage(error)}`);
        this.cache.set(storeId, { address: null, expires: Date.now() + REPLY_TO_ERROR_TTL_MS });
        return null;
      })
      .finally(() => this.pending.delete(storeId));
    this.pending.set(storeId, lookup);
    return lookup;
  }

  private async lookup(storeId: number): Promise<string | null> {
    const domain = crmReplyReceptionDomain(this.config);
    if (!domain) return null;
    const row = await this.prisma.store_settings.findUnique({
      where: { store_id: storeId },
      select: { settings: true },
    });
    if (!repliesToInbox(row?.settings)) return null;
    const box = await this.mailboxOf(storeId, domain);
    // A mailbox of another reception domain (environment moved) receives nothing here.
    return box.domain === domain ? `${box.local_part}@${box.domain}` : null;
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

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
