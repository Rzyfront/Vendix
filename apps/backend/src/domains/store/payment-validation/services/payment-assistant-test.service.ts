import { Injectable } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { SUPPORTED_BANKS } from '../payment-validation.types';

/** How far back the «Probar» button may look. */
const MAX_LOOKBACK_MS = 24 * 60 * 60 * 1000;

export type AssistantTestResult =
  | { state: 'disabled' }
  | { state: 'waiting' }
  | {
      state: 'notice';
      notice_id: number;
      bank: string | null;
      bank_name: string | null;
      /** `false` when the bank template did not recognize the mail (`unrecognized`). */
      readable: boolean;
      /** `false` when the notice was not signed by the bank or not sent by the authorized forwarder. */
      trusted: boolean;
      received_at: string;
    }
  | { state: 'gmail_code'; received_at: string }
  | { state: 'discarded'; reason: string | null; received_at: string };

/**
 * QUI-1197 F3 — «Probar» in the assistant screen. Read-only: tells what was the
 * latest mail that reached the store payment mailbox after `since` (a notice,
 * the Gmail forwarding code or a discarded mail with its reason). It never
 * returns mail content and does not touch reception or parsing.
 */
@Injectable()
export class PaymentAssistantTestService {
  constructor(private readonly prisma: StorePrismaService) {}

  async result(since: string): Promise<AssistantTestResult> {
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
    if (!settings?.enabled || !settings.notices_email_enabled) return { state: 'disabled' };

    const from = this.clampSince(since);
    const notice: {
      id: number;
      status: string;
      bank: string | null;
      parse_status: string;
      status_reason: string | null;
      received_at: Date;
    } | null = await this.prisma.bank_payment_notices.findFirst({
      where: { store_id: storeId, received_at: { gte: from } },
      orderBy: [{ received_at: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        status: true,
        bank: true,
        parse_status: true,
        status_reason: true,
        received_at: true,
      },
    });

    const codeAt = settings.gmail_code_received_at ? new Date(settings.gmail_code_received_at) : null;
    const codeIsNew = codeAt !== null && codeAt.getTime() >= from.getTime();
    if (codeIsNew && (!notice || codeAt.getTime() >= new Date(notice.received_at).getTime())) {
      return { state: 'gmail_code', received_at: codeAt.toISOString() };
    }
    if (!notice) return { state: 'waiting' };

    const receivedAt = new Date(notice.received_at).toISOString();
    if (notice.status === 'discarded') {
      return { state: 'discarded', reason: notice.status_reason ?? null, received_at: receivedAt };
    }
    return {
      state: 'notice',
      notice_id: notice.id,
      bank: notice.bank ?? null,
      bank_name: SUPPORTED_BANKS.find((b) => b.key === notice.bank)?.name ?? null,
      readable: notice.parse_status !== 'unrecognized',
      trusted: notice.status !== 'untrusted',
      received_at: receivedAt,
    };
  }

  /** `since` is limited to the last 24 hours and never later than now. */
  private clampSince(since: string): Date {
    const now = Date.now();
    const parsed = new Date(since).getTime();
    const value = Number.isFinite(parsed) ? parsed : now;
    return new Date(Math.min(now, Math.max(now - MAX_LOOKBACK_MS, value)));
  }
}
