import { Injectable } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { signerPending, supportedBank } from '../payment-validation.types';
import { DUPLICATE_SOURCE_REASON } from '../contracts/notice-source.contract';
import { defaultSource, noticesOf, pickSource, storeSources, StoreSource } from '../sources/notice-source.store';

/** How far back the «Probar» button may look. */
const MAX_LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** First poll without `since`: a mail that arrived just before pressing «Probar» still counts. */
const START_GRACE_MS = 30 * 1000;

export type AssistantTestState =
  | { state: 'disabled' }
  | { state: 'waiting' }
  | {
      state: 'notice';
      /** `null` when an organization mail delivered it and its store is not known yet (QUI-1467). */
      notice_id: number | null;
      bank: string | null;
      bank_name: string | null;
      /** `false` when the bank template did not recognize the mail (`unrecognized`). */
      readable: boolean;
      /** `false` when the notice was not signed by the bank or not sent by the authorized forwarder. */
      trusted: boolean;
      /**
       * Why it is not trusted: `unsigned` (no bank signature), `forwarder_not_authorized` or
       * `signer_pending` (Vendix cannot check this bank's signature yet; nothing for the store to fix).
       */
      untrusted_reason: string | null;
      received_at: string;
    }
  | { state: 'gmail_code'; received_at: string }
  | { state: 'discarded'; reason: string | null; received_at: string };

interface TestNotice {
  id: number | null;
  status: string;
  bank: string | null;
  parse_status: string;
  status_reason: string | null;
  signature_verified: boolean;
  forwarder_authorized: boolean;
  received_at: Date;
}

/**
 * `since` is the server-side start of the test: the first poll omits it and
 * every later poll sends it back, so the browser clock never decides what
 * counts as new.
 */
export type AssistantTestResult = AssistantTestState & { since: string };

/**
 * QUI-1197 F3 — «Probar» in the assistant screen. Read-only: tells what was the
 * latest mail that reached the store payment mailbox after `since` (a notice,
 * the Gmail forwarding code or a discarded mail with its reason). It never
 * returns mail content and does not touch reception or parsing.
 * With `sourceId` it only looks at what arrived through that mail (QUI-1467).
 */
@Injectable()
export class PaymentAssistantTestService {
  constructor(private readonly prisma: StorePrismaService) {}

  async result(since?: string, sourceId?: number): Promise<AssistantTestResult> {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

    const settings: {
      enabled: boolean;
      notices_email_enabled: boolean;
      gmail_code_received_at: Date | null;
    } | null = await this.prisma.payment_assistant_settings.findFirst({
      where: { store_id: storeId },
      select: { enabled: true, notices_email_enabled: true, gmail_code_received_at: true },
    });
    const from = this.clampSince(since);
    const at = { since: from.toISOString() };
    if (!settings?.enabled || !settings.notices_email_enabled) return { state: 'disabled', ...at };

    const sources = await storeSources(this.prisma, storeId);
    const source = sourceId == null ? null : pickSource(sources, sourceId);
    const notice = await this.latestNotice(storeId, from, source);

    const gmailAt = (source ?? defaultSource(sources) ?? settings).gmail_code_received_at;
    const codeAt = gmailAt ? new Date(gmailAt) : null;
    const codeIsNew = codeAt !== null && codeAt.getTime() >= from.getTime();
    if (codeIsNew && (!notice || codeAt.getTime() >= new Date(notice.received_at).getTime())) {
      return { state: 'gmail_code', received_at: codeAt.toISOString(), ...at };
    }
    if (!notice) return { state: 'waiting', ...at };

    const receivedAt = new Date(notice.received_at).toISOString();
    const isCopy = notice.status_reason === DUPLICATE_SOURCE_REASON;
    if (notice.status === 'discarded' && !isCopy) {
      return { state: 'discarded', reason: notice.status_reason ?? null, received_at: receivedAt, ...at };
    }
    // The same payment had already arrived through another mail: this connection works all the same.
    const reason = !isCopy
      ? (notice.status_reason ?? null)
      : !notice.signature_verified
        ? 'unsigned'
        : notice.forwarder_authorized
          ? null
          : 'forwarder_not_authorized';
    const pendingSigner = reason === 'unsigned' && signerPending(supportedBank(notice.bank));
    return {
      state: 'notice',
      notice_id: notice.id,
      bank: notice.bank ?? null,
      bank_name: supportedBank(notice.bank)?.name ?? null,
      readable: notice.parse_status !== 'unrecognized',
      // From the reception verdict, not the current status (a notice linked by
      // hand becomes `assigned` but stays untrusted).
      trusted: !reason,
      // The forwarder can be checked even when the bank signature cannot.
      untrusted_reason: !pendingSigner
        ? reason
        : notice.forwarder_authorized
          ? 'signer_pending'
          : 'forwarder_not_authorized',
      received_at: receivedAt,
      ...at,
    };
  }

  private async latestNotice(storeId: number, from: Date, source: StoreSource | null): Promise<TestNotice | null> {
    const select = {
      id: true,
      status: true,
      bank: true,
      parse_status: true,
      status_reason: true,
      signature_verified: true,
      forwarder_authorized: true,
      received_at: true,
    };
    const orderBy = [{ received_at: 'desc' as const }, { id: 'desc' as const }];
    const received_at = { gte: from };
    const shared = source?.scope === 'organization';
    // An organization mail delivers to any of its stores, or keeps the notice until someone says which one.
    // Only the bank and whether it was accepted leave this method.
    const stored: TestNotice | null = shared
      ? await this.prisma.withoutScope().bank_payment_notices.findFirst({ where: { source_id: source.id, received_at }, orderBy, select })
      : await this.prisma.bank_payment_notices.findFirst({
          where: { store_id: storeId, received_at, ...(source ? noticesOf(source) : {}) },
          orderBy,
          select,
        });
    if (!source) return stored;
    // Also for the mail of one store: its notice may be a copy of one that waits for its store.
    const held = await this.prisma.withoutScope().payment_notice_holds.findFirst({
      where: { source_id: source.id, received_at },
      orderBy,
      select: { notice: true, received_at: true },
    });
    if (!held || (stored && stored.received_at >= held.received_at)) {
      return stored && (shared ? { ...stored, id: null } : stored);
    }
    const data = held.notice as unknown as Omit<TestNotice, 'id' | 'received_at'>;
    return { ...data, id: null, received_at: held.received_at };
  }

  /** `since` is limited to the last 24 hours and never later than now; absent → now minus a short grace. */
  private clampSince(since?: string): Date {
    const now = Date.now();
    const parsed = since ? new Date(since).getTime() : NaN;
    const value = Number.isFinite(parsed) ? parsed : now - START_GRACE_MS;
    return new Date(Math.min(now, Math.max(now - MAX_LOOKBACK_MS, value)));
  }
}
