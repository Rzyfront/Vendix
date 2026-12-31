import { randomBytes } from 'crypto';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { PlatformAlertService } from '../../../../common/platform-alerts/platform-alert.service';
import { WompiProcessor } from '../../payments/processors/wompi/wompi.processor';
import { WompiClientFactory } from '../../payments/processors/wompi/wompi.factory';
import {
  WompiConfig,
  WompiEnvironment,
  WompiTransactionData,
  WompiTransactionStatus,
  WompiWebhookEvent,
} from '../../payments/processors/wompi/wompi.types';
import {
  DecryptedCreds,
  PlatformGatewayService,
} from '../../../superadmin/subscriptions/gateway/platform-gateway.service';
import { PlatformGatewayEnvironmentEnum } from '../../../superadmin/subscriptions/gateway/dto/upsert-gateway.dto';
import {
  pickRenewalEligiblePaymentMethod,
  renewalEligiblePmWhere,
} from '../renewal-eligibility.contract';
import {
  AI_TOPUP_ALLOWED_SUBSCRIPTION_STATES,
  AI_TOPUP_LATE_APPROVAL_BATCH,
  AI_TOPUP_LATE_APPROVAL_MS,
  AI_TOPUP_LATE_CHECK_BEFORE_SALE,
  AI_TOPUP_LOOKUP_TIMEOUT_MS,
  AI_TOPUP_PENDING_ORPHAN_MS,
  AI_TOPUP_RECONCILE_BATCH,
  AI_TOPUP_RECONCILE_MIN_AGE_MS,
  AI_TOPUP_REFERENCE_PREFIX,
  AI_TOPUP_REWARD_METHOD,
  AiTopupPaymentMethod,
  AiTopupReversalReason,
} from '../config/ai-topup.config';
import { AiTopupOffer, AiTopupOffersService } from './ai-topup-offers.service';
import {
  AiTopupInvoiceQueueService,
  AiTopupInvoiceView,
} from './ai-topup-invoice-queue.service';
import {
  AiTopupBetterPlan,
  AiTopupPlanAdviceService,
} from './ai-topup-plan-advice.service';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * `reversed`: a credited top-up whose payment was voided, refunded or charged
 * back. Its unused tokens stop counting; tokens already spent stay recorded
 * (never a negative balance) and the case is logged for support.
 */
export type AiTopupState = 'pending' | 'paid' | 'failed' | 'reversed';

/** Stable failure reason when the saved card is gone / revoked (P2-3). */
export const AI_TOPUP_PAYMENT_SOURCE_REVOKED = 'payment_source_revoked';

/** The person left a window payment to start another one (QUI-1475). */
export const AI_TOPUP_ABANDONED = 'abandoned';

/** The bank never settled it: it stops blocking, but a late approval still counts. */
export const AI_TOPUP_BANK_TIMEOUT = 'bank_timeout';

const AI_TOPUP_AMOUNT_MISMATCH = 'amount_mismatch';

/**
 * Internal mark on a PAID row: Wompi announced a change and could not be asked,
 * or the bank still works on another payment of it, so the cron owes it a
 * lookup. Never shown (views hide the reason of `paid`).
 */
const AI_TOPUP_RECHECK_OWED = 'recheck_owed';

/** Result of checking a platform webhook that carries a top-up reference. */
export type AiTopupWebhookCheck =
  | { valid: true; reference: string }
  | {
      valid: false;
      reason: 'no_reference' | 'no_platform_creds' | 'bad_signature' | 'validation_error';
    };

/** Shape the panel reads. Never exposes gateway payloads or card data. */
export interface AiTopupView {
  id: number;
  state: AiTopupState;
  tokens_purchased: number;
  tokens_used: number;
  tokens_remaining: number;
  amount: number;
  currency: string;
  purchased_at: Date | null;
  expires_at: Date | null;
  created_at: Date;
  failure_reason: string | null;
  validity_days: number;
  payment_method: AiTopupPaymentMethod | typeof AI_TOPUP_REWARD_METHOD;
  /** What Wompi says was used: CARD, PSE, NEQUI... (null until known). */
  gateway_payment_method: string | null;
  /** Credited, but its time is over: what was left is worth zero. */
  expired: boolean;
  /** Window payment the person has not finished: nothing was charged. */
  awaiting_payment: boolean;
  /**
   * Pending, and the gateway could not be asked just now: it may already be
   * paid, so nobody can say that nothing was charged.
   */
  payment_unverified: boolean;
  /** Lets the panel recognize a purchase whose answer it never got. */
  idempotency_key: string;
}

/**
 * What the panel feeds Wompi's window with. Signed by the server for the exact
 * amount: the window rejects any other value.
 */
export interface AiTopupCheckout {
  public_key: string;
  currency: string;
  amount_in_cents: number;
  reference: string;
  signature_integrity: string;
  redirect_url: string;
  customer_email: string;
}

/** A purchase; `checkout` only while a window payment is left to finish. */
export type AiTopupPurchaseView = AiTopupView & { checkout?: AiTopupCheckout };

/** A top-up of the history, with its electronic invoice if it has one. */
export type AiTopupHistoryView = AiTopupView & { invoice: AiTopupInvoiceView | null };

export type AiTopupOfferView = AiTopupOffer & { better_plan: AiTopupBetterPlan | null };

export interface AiTopupPurchaseInput {
  idempotencyKey: string;
  offerCode: string;
  offerVersion: number;
  paymentMethod: AiTopupPaymentMethod;
  /** Who pays (email of Wompi's receipt). */
  userId?: number | null;
  returnUrl?: string;
}

export interface AiTopupBalance {
  /** Unused tokens of paid, not-yet-expired top-ups. Never negative. */
  tokens: number;
  /** Expiry of the top-up that will be consumed first (null when none). */
  next_expires_at: Date | null;
}

export interface AiTopupConsumeResult {
  /** Tokens actually drawn from top-ups. */
  consumed: number;
  /** Tokens that did not fit in the remaining balance (never charged). */
  unconsumed: number;
}

type TopupRow = {
  idempotency_key: string;
  id: number;
  store_id: number;
  state: string;
  tokens_purchased: number;
  tokens_used: number;
  amount: Prisma.Decimal | number | string;
  currency: string;
  reference: string;
  gateway_transaction_id: string | null;
  purchased_at: Date | null;
  expires_at: Date | null;
  created_at: Date;
  updated_at: Date;
  failure_reason: string | null;
  offer_code: string | null;
  validity_days: number;
  payment_method: string;
  gateway_payment_method: string | null;
  metadata?: Prisma.JsonValue | null;
};

/** What the gateway says about one charge, normalized. */
type GatewayOutcome = { method?: string | null } & (
  | {
      kind: 'approved';
      transactionId: string;
      amountInCents: number | null;
      /** When Wompi says the charge happened (null = unknown → detection time). */
      paidAt: Date | null;
    }
  | { kind: 'rejected'; transactionId: string | null; reason: string }
  | { kind: 'pending'; transactionId: string | null }
  | { kind: 'unknown'; reason: string }
);

/**
 * Cuotas de IA T7 — paid AI token top-ups (R10, R18, R23, R28).
 *
 * Money invariants (each one pinned by `ai-topup.service.spec.ts`):
 *  - A purchase is idempotent per `(store_id, idempotency_key)`: repeating it
 *    never opens a second charge.
 *  - At most one pending top-up per store (partial unique index): a second
 *    purchase while one is in flight returns the in-flight one. While the bank
 *    works on a payment nobody can leave it nor pay another: it is over when
 *    the bank approves or rejects it, or after `AI_TOPUP_LATE_APPROVAL_MS`.
 *  - Tokens are credited ONLY when the gateway reports the charge APPROVED for
 *    the exact amount. Pending, unknown or failed charges credit nothing.
 *  - Crediting is a conditional `pending → paid` update, so a repeated
 *    confirmation cannot credit twice.
 *  - Size, price and validity come from the offer in the database, never from
 *    the client; each row keeps what was sold, so a later change of the offer
 *    does not touch it (QUI-1475).
 *  - Each top-up expires `validity_days` after its own confirmed purchase;
 *    expired leftovers simply stop counting (they are worth zero).
 *  - Consumption locks the store's live rows (`FOR UPDATE`), draws from the
 *    earliest-expiring first and never goes below zero (also a DB CHECK).
 *  - Asynchronous charges settle through the platform webhook (routed by
 *    the `vendix_aitopup_` prefix), the panel and a 5-minute cron; the 30
 *    days run from Wompi's own payment time.
 *  - A definitive rejection (revoked card, pre-charge validation error)
 *    closes the row at once; only a truly unknown outcome stays pending.
 *  - A paid top-up whose charge is later voided / refunded / charged back is
 *    `reversed`: its unused tokens stop counting, spent ones stay recorded
 *    (never negative), and the case is logged for support.
 *
 * Two ways to pay, both with the platform Wompi credentials (QUI-1475):
 *  - `card`: the subscription's own saved card (same eligibility predicate as
 *    the renewal charge), charged by the server.
 *  - `checkout`: Wompi's window (PSE, Nequi...), the same one subscriptions
 *    use. The window may retry or be paid late, even after the person left:
 *    whatever closed that row, an approval for its exact amount credits it.
 *    Money that came in is never lost.
 * Neither uses the subscription invoice pipeline: a top-up never touches
 * subscription invoices, state, periods or commissions. Its own electronic
 * invoice is only noted here, with the credit (QUI-1502).
 *
 * R23 (when to draw from top-ups) is decided by the AI pool, not here: the
 * pool calls `getActiveBalance` / `consume` only while the plan window is at
 * 100 %.
 */
@Injectable()
export class AiTopupService {
  private readonly logger = new Logger(AiTopupService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly platformGw: PlatformGatewayService,
    private readonly wompiProcessor: WompiProcessor,
    private readonly wompiClientFactory: WompiClientFactory,
    private readonly offers: AiTopupOffersService,
    private readonly planAdvice: AiTopupPlanAdviceService,
    private readonly invoices: AiTopupInvoiceQueueService,
    @Optional() private readonly alerts?: PlatformAlertService,
  ) {}

  // ------------------------------------------------------------------
  // Balance and consumption (contract for AiPoolService)
  // ------------------------------------------------------------------

  async getActiveBalance(
    storeId: number,
    now: Date = new Date(),
  ): Promise<AiTopupBalance> {
    const rows = await this.prisma.store_ai_topups.findMany({
      where: { store_id: storeId, state: 'paid', expires_at: { gt: now } },
      select: { tokens_purchased: true, tokens_used: true, expires_at: true },
      orderBy: [{ expires_at: 'asc' }, { id: 'asc' }],
    });

    let tokens = 0;
    let nextExpiresAt: Date | null = null;
    for (const row of rows) {
      const remaining = Math.max(0, row.tokens_purchased - row.tokens_used);
      if (remaining <= 0) continue;
      tokens += remaining;
      if (!nextExpiresAt) nextExpiresAt = row.expires_at;
    }
    return { tokens, next_expires_at: nextExpiresAt };
  }

  /**
   * Draws `tokens` from the store's live top-ups, earliest expiry first.
   * Atomic: the rows are locked for the duration of the transaction, so two
   * concurrent calls serialize and cannot spend the same tokens.
   */
  async consume(
    storeId: number,
    tokens: number,
    now: Date = new Date(),
  ): Promise<AiTopupConsumeResult> {
    const wanted = Number.isFinite(tokens) ? Math.max(0, Math.floor(tokens)) : 0;
    if (wanted === 0) return { consumed: 0, unconsumed: 0 };

    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const rows = await tx.$queryRaw<
        Array<{ id: number; tokens_purchased: number; tokens_used: number }>
      >(Prisma.sql`
        SELECT id, tokens_purchased, tokens_used
          FROM store_ai_topups
         WHERE store_id = ${storeId}
           AND state = 'paid'
           AND expires_at > ${now}
           AND tokens_used < tokens_purchased
         ORDER BY expires_at ASC, id ASC
         FOR UPDATE`);

      let left = wanted;
      for (const row of rows) {
        if (left <= 0) break;
        const available = Number(row.tokens_purchased) - Number(row.tokens_used);
        const take = Math.min(left, available);
        if (take <= 0) continue;
        await tx.store_ai_topups.update({
          where: { id: Number(row.id) },
          data: { tokens_used: { increment: take }, updated_at: now },
        });
        left -= take;
      }
      return { consumed: wanted - left, unconsumed: left };
    });
  }

  // ------------------------------------------------------------------
  // Panel reads
  // ------------------------------------------------------------------

  /**
   * Live (paid, not expired, with balance) and in-flight top-ups of the
   * store. Pending ones are re-checked against the gateway first, so polling
   * this endpoint is what confirms an asynchronous charge.
   */
  async listForStore(
    storeId: number,
    now: Date = new Date(),
  ): Promise<{
    offers: AiTopupOfferView[];
    saved_card: { brand: string | null; last4: string | null } | null;
    balance: AiTopupBalance;
    topups: AiTopupView[];
  }> {
    const pending = await this.prisma.store_ai_topups.findMany({
      where: { store_id: storeId, state: 'pending' },
    });
    const unverified = new Set<number>();
    for (const row of pending) {
      const { verified } = await this.reconcile(row as TopupRow, now);
      if (!verified) unverified.add(row.id);
    }

    const rows = await this.prisma.store_ai_topups.findMany({
      where: {
        store_id: storeId,
        OR: [
          { state: 'pending' },
          { state: 'paid', expires_at: { gt: now } },
        ],
      },
      orderBy: [{ expires_at: 'asc' }, { id: 'asc' }],
    });

    const offers = await this.offers.listOnSale();
    const [betterPlans, subscription] = await Promise.all([
      this.planAdvice.forOffers(storeId, offers),
      this.prisma.store_subscriptions.findUnique({
        where: { store_id: storeId },
        select: { id: true },
      }),
    ]);
    const card = subscription ? await this.findSavedCard(subscription.id, now) : null;

    return {
      offers: offers.map((o) => ({ ...o, better_plan: betterPlans[o.code] ?? null })),
      saved_card: card ? { brand: card.brand, last4: card.last4 } : null,
      balance: await this.getActiveBalance(storeId, now),
      topups: rows
        .map((r) => this.toView(r as TopupRow, now, !unverified.has(r.id)))
        .filter((v) => v.state === 'pending' || v.tokens_remaining > 0),
    };
  }

  /**
   * Every top-up the store paid for (also expired or returned) plus the one in
   * flight, newest first. Attempts that charged nothing are not listed.
   */
  async listHistory(
    storeId: number,
    query: { page: number; limit: number },
    now: Date = new Date(),
  ): Promise<{ items: AiTopupHistoryView[]; total: number }> {
    const where = {
      store_id: storeId,
      state: { in: ['pending', 'paid', 'reversed'] },
    };
    const [rows, total] = await Promise.all([
      this.prisma.store_ai_topups.findMany({
        where,
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.prisma.store_ai_topups.count({ where }),
    ]);
    const invoices = await this.invoices.viewsFor(rows.map((r) => r.id));
    const items = rows.map((r) => ({
      ...this.toView(r as TopupRow, now),
      invoice: invoices.get(r.id) ?? null,
    }));
    return { items, total };
  }

  /**
   * Re-checks one top-up of THIS store against the gateway. When a window
   * payment is still unfinished it also returns the window, to go on with it.
   */
  async confirm(
    storeId: number,
    topupId: number,
    input: { userId?: number | null; returnUrl?: string } = {},
    now: Date = new Date(),
  ): Promise<AiTopupPurchaseView> {
    const row = await this.findOwned(storeId, topupId);
    const { row: current, verified } = await this.reconcile(row, now);
    return verified
      ? this.withCheckout(current, input, now)
      : this.toView(current, now, false);
  }

  /**
   * The person gives up an unfinished window payment to start another one. The
   * gateway is asked first: if it was paid, it is credited instead of closed.
   * If the bank approves it later anyway, its tokens are still credited. A
   * payment the bank is already working on cannot be left.
   */
  async abandon(
    storeId: number,
    topupId: number,
    now: Date = new Date(),
  ): Promise<AiTopupView> {
    const row = await this.findOwned(storeId, topupId);
    if (row.state !== 'pending' || row.payment_method !== 'checkout') {
      return this.toView(row, now);
    }
    const { row: current, verified } = await this.reconcile(row, now);
    if (!verified) {
      throw new VendixHttpException(
        ErrorCodes.AI_TOPUP_008,
        'No pudimos confirmar ese pago con el banco. Intenta de nuevo en un momento.',
      );
    }
    if (!this.isAwaitingPayment(current)) return this.toView(current, now);
    return this.toView(await this.closeAbandoned(current, now), now);
  }

  // ------------------------------------------------------------------
  // Asynchronous confirmation (P2-1): platform webhook + cron
  // ------------------------------------------------------------------

  /** True when a Wompi reference belongs to an AI top-up. */
  static isTopupReference(reference: unknown): reference is string {
    return (
      typeof reference === 'string' &&
      reference.startsWith(AI_TOPUP_REFERENCE_PREFIX)
    );
  }

  /**
   * Verifies a platform Wompi webhook with the PLATFORM events secret (the
   * same credentials that charged the top-up). Never throws.
   */
  async verifyWebhook(body: unknown): Promise<AiTopupWebhookCheck> {
    try {
      const event = body as WompiWebhookEvent;
      const reference = event?.data?.transaction?.reference;
      if (!AiTopupService.isTopupReference(reference)) {
        return { valid: false, reason: 'no_reference' };
      }
      const creds = await this.platformGw.getActiveCredentials('wompi');
      if (!creds) return { valid: false, reason: 'no_platform_creds' };
      const client = this.wompiClientFactory.getClient(
        'platform-webhook',
        this.toWompiConfig(creds),
      );
      if (!client.validateWebhookSignature(event)) {
        return { valid: false, reason: 'bad_signature' };
      }
      return { valid: true, reference };
    } catch (err) {
      this.logger.error(
        `AI_TOPUP_WEBHOOK_VALIDATION_ERROR: ${err instanceof Error ? err.message : err}`,
      );
      return { valid: false, reason: 'validation_error' };
    }
  }

  /**
   * Handles a VERIFIED top-up webhook. The payload is only a trigger: the
   * outcome is re-read from Wompi by reference (Wompi signs only a few
   * fields, so the reference/status in the body are not trusted alone).
   *  - pending row  → same reconciliation as the panel (credit / fail).
   *  - paid row     → if Wompi now reports the credited transaction VOIDED,
   *                   the top-up is reversed (P2-2). If Wompi cannot be asked,
   *                   it throws and the cron asks again.
   *  - reversed row → another payment of the same reference may have been
   *                   approved after the return: it is kept for support.
   * Returns null when the reference matches no top-up (logged, ACKed).
   */
  async handleWebhookEvent(
    reference: string,
    now: Date = new Date(),
  ): Promise<AiTopupView | null> {
    const row = (await this.prisma.store_ai_topups.findUnique({
      where: { reference },
    })) as TopupRow | null;
    if (!row) {
      this.logger.warn(`AI_TOPUP_WEBHOOK_UNKNOWN_REFERENCE reference=${reference}`);
      return null;
    }
    if (this.canStillBePaid(row)) {
      return this.toView((await this.reconcile(row, now)).row, now);
    }
    if (row.state === 'paid' && row.gateway_transaction_id) {
      return (await this.recheckPaid(row, now)).view;
    }
    if (row.state === 'reversed') await this.recheckReversed(row, now);
    return this.toView(row, now);
  }

  /**
   * Asks Wompi whether the payment of a credited top-up still stands, and takes
   * its unused tokens back when it was voided. If Wompi cannot be asked, the row
   * is marked for the cron and it throws: nobody may take it as processed. The
   * mark also stays while the bank works on another payment of the same
   * reference (`inProcess`): its approval has to be kept for support.
   */
  private async recheckPaid(
    row: TopupRow,
    now: Date,
  ): Promise<{ view: AiTopupView; inProcess: boolean }> {
    const txns = await this.lookupByReference(row.reference);
    // A paid top-up always has a transaction: an empty answer says nothing.
    if (!txns?.length) {
      await this.owePaidRecheck(row.id, now);
      throw new VendixHttpException(
        ErrorCodes.AI_TOPUP_008,
        'Wompi no respondió al revisar una recarga ya pagada. Se vuelve a consultar en unos minutos.',
      );
    }
    const inProcess = this.hasPaymentInProcess(txns);
    if (inProcess) await this.owePaidRecheck(row.id, now);
    const credited = txns.find(
      (t) => String(t.id) === row.gateway_transaction_id,
    );
    if (credited?.status === WompiTransactionStatus.VOIDED) {
      // The same payment was approved twice and the credited one was given
      // back: the other one still pays for these tokens.
      const standing = txns.find(
        (t) =>
          t.status === WompiTransactionStatus.APPROVED &&
          t.amount_in_cents === this.amountInCents(row),
      );
      if (standing) {
        const extra = this.extraApprovals(txns, String(standing.id));
        this.reportExtraApprovals(row, extra);
        await this.prisma.store_ai_topups.updateMany({
          where: { id: row.id, state: 'paid' },
          data: {
            gateway_transaction_id: String(standing.id),
            metadata: {
              ...this.metadataOf(row),
              extra_approvals: extra,
              returned_transaction_id: row.gateway_transaction_id,
            },
            updated_at: now,
          },
        });
        return { view: this.toView(row, now), inProcess };
      }
      const view = await this.reverse(
        row.id,
        { reason: 'voided', source: 'gateway', note: credited.status_message ?? null },
        now,
      );
      return { view, inProcess };
    }
    await this.recordExtraApprovals(row, txns, now);
    return { view: this.toView(row, now), inProcess };
  }

  private async owePaidRecheck(topupId: number, now: Date): Promise<void> {
    await this.prisma.store_ai_topups.updateMany({
      where: { id: topupId, state: 'paid' },
      data: { failure_reason: AI_TOPUP_RECHECK_OWED, updated_at: now },
    });
  }

  private hasPaymentInProcess(txns: WompiTransactionData[]): boolean {
    return txns.some((t) => t.status === WompiTransactionStatus.PENDING);
  }

  /**
   * The same reference can be paid from two tabs, and the bank may approve the
   * second payment after the first one was returned. That money gives no tokens
   * by itself: it is kept on the row and logged so support returns it. The cron
   * keeps asking while another payment is in process or Wompi does not answer.
   */
  private async recheckReversed(row: TopupRow, now: Date): Promise<void> {
    const txns = await this.lookupByReference(row.reference);
    if (!txns?.length) {
      await this.oweReversedRecheck(row.id, now);
      throw new VendixHttpException(
        ErrorCodes.AI_TOPUP_008,
        'Wompi no respondió al revisar una recarga ya devuelta. Se vuelve a consultar en unos minutos.',
      );
    }
    const metadata = this.metadataOf(row);
    const known = this.knownExtraApprovals(row);
    const extra = this.extraApprovals(txns, row.gateway_transaction_id);
    const inProcess = this.hasPaymentInProcess(txns);
    const unchanged = extra.length === known.length && extra.every((id) => known.includes(id));
    if (unchanged && !inProcess && !metadata[AI_TOPUP_RECHECK_OWED]) return;

    this.reportExtraApprovals(row, extra);
    const saved = await this.prisma.store_ai_topups.updateMany({
      where: { id: row.id, state: 'reversed', updated_at: row.updated_at },
      data: {
        metadata: {
          ...metadata,
          extra_approvals: extra,
          [AI_TOPUP_RECHECK_OWED]: inProcess,
        },
        updated_at: now,
      },
    });
    // Someone else wrote meanwhile, maybe with newer news: ask once more.
    if (saved.count === 0) await this.oweReversedRecheck(row.id, now);
  }

  private async oweReversedRecheck(topupId: number, now: Date): Promise<void> {
    const row = (await this.prisma.store_ai_topups.findUnique({
      where: { id: topupId },
    })) as TopupRow;
    await this.prisma.store_ai_topups.updateMany({
      where: { id: topupId, state: 'reversed' },
      data: {
        metadata: { ...this.metadataOf(row), [AI_TOPUP_RECHECK_OWED]: true },
        updated_at: now,
      },
    });
  }

  /**
   * Cron entry point: re-checks every pending top-up (any store) old enough
   * not to race its own in-flight charge, so a charge approved after the
   * modal closed is credited even if nobody opens the panel again. Window
   * payments closed in the last days are re-checked too: the bank may approve
   * them late. So are the paid ones whose change could not be verified when
   * Wompi announced it, until Wompi answers, and the paid or returned ones
   * another payment may still arrive for.
   */
  async reconcilePending(now: Date = new Date()): Promise<{
    checked: number;
    settled: number;
  }> {
    const rows = (await this.prisma.store_ai_topups.findMany({
      where: {
        state: 'pending',
        created_at: { lte: new Date(now.getTime() - AI_TOPUP_RECONCILE_MIN_AGE_MS) },
      },
      orderBy: { id: 'asc' },
      take: AI_TOPUP_RECONCILE_BATCH,
    })) as TopupRow[];
    const closed = (await this.prisma.store_ai_topups.findMany({
      where: {
        state: 'failed',
        OR: [
          {
            payment_method: 'checkout',
            failure_reason: { not: AI_TOPUP_AMOUNT_MISMATCH },
            created_at: { gte: new Date(now.getTime() - AI_TOPUP_LATE_APPROVAL_MS) },
          },
          // It was already that old when it stopped blocking: as long again.
          {
            failure_reason: AI_TOPUP_BANK_TIMEOUT,
            created_at: { gte: new Date(now.getTime() - 2 * AI_TOPUP_LATE_APPROVAL_MS) },
          },
        ],
      },
      orderBy: [{ updated_at: 'asc' }, { id: 'asc' }],
      take: AI_TOPUP_LATE_APPROVAL_BATCH,
    })) as TopupRow[];
    // Marks the turn, so a busy day never leaves the same ones waiting.
    if (closed.length) {
      await this.prisma.store_ai_topups.updateMany({
        where: { id: { in: closed.map((r) => r.id) }, state: 'failed' },
        data: { updated_at: now },
      });
    }

    const owed = (await this.prisma.store_ai_topups.findMany({
      where: { state: 'paid', failure_reason: AI_TOPUP_RECHECK_OWED },
      orderBy: [{ updated_at: 'asc' }, { id: 'asc' }],
      take: AI_TOPUP_LATE_APPROVAL_BATCH,
    })) as TopupRow[];

    const returned = (await this.prisma.store_ai_topups.findMany({
      where: {
        state: 'reversed',
        metadata: { path: [AI_TOPUP_RECHECK_OWED], equals: true },
      },
      orderBy: [{ updated_at: 'asc' }, { id: 'asc' }],
      take: AI_TOPUP_LATE_APPROVAL_BATCH,
    })) as TopupRow[];

    let settled = 0;
    for (const row of [...rows, ...closed]) {
      try {
        const { row: after } = await this.reconcile(row, now);
        if (after.state !== row.state) settled += 1;
      } catch (err) {
        this.logger.error(
          `AI_TOPUP_RECONCILE_FAILED topupId=${row.id}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    for (const row of owed) {
      const mark = { id: row.id, state: 'paid', failure_reason: AI_TOPUP_RECHECK_OWED };
      try {
        await this.prisma.store_ai_topups.updateMany({
          where: mark,
          data: { updated_at: now },
        });
        const { view, inProcess } = await this.recheckPaid(row, now);
        if (view.state !== row.state) settled += 1;
        if (inProcess) continue;
        // A webhook that failed meanwhile wrote its own time: its mark stays.
        await this.prisma.store_ai_topups.updateMany({
          where: { ...mark, updated_at: now },
          data: { failure_reason: null },
        });
      } catch (err) {
        this.logger.error(
          `AI_TOPUP_RECHECK_FAILED topupId=${row.id}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    for (const row of returned) {
      try {
        await this.recheckReversed(row, now);
      } catch (err) {
        this.logger.error(
          `AI_TOPUP_RECHECK_FAILED topupId=${row.id}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    return {
      checked: rows.length + closed.length + owed.length + returned.length,
      settled,
    };
  }

  // ------------------------------------------------------------------
  // Reversal (P2-2): voided / refunded / charged back after crediting
  // ------------------------------------------------------------------

  /**
   * Marks a PAID top-up as reversed. Conservative by design:
   *  - its unused tokens stop counting at once (balance and consume only
   *    read `paid` rows);
   *  - tokens already spent stay recorded as spent — the store's balance is
   *    never driven negative and nothing is clawed back from the plan;
   *  - if part of it was already spent the case is logged as
   *    AI_TOPUP_REVERSED_AFTER_CONSUMPTION and kept in `metadata.reversal`
   *    for support to decide (no automatic debt or charge is invented).
   * Idempotent: reversing an already reversed top-up returns it unchanged.
   * The row is locked so a concurrent `consume` cannot slip in between.
   */
  async reverse(
    topupId: number,
    input: {
      reason: AiTopupReversalReason;
      source: 'gateway' | 'superadmin';
      note?: string | null;
      actorUserId?: number | null;
    },
    now: Date = new Date(),
  ): Promise<AiTopupView> {
    const result = await this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        const locked = await tx.$queryRaw<Array<{ id: number }>>(Prisma.sql`
          SELECT id FROM store_ai_topups WHERE id = ${topupId} FOR UPDATE`);
        if (!locked.length) {
          throw new VendixHttpException(ErrorCodes.AI_TOPUP_002);
        }
        const row = (await tx.store_ai_topups.findUnique({
          where: { id: topupId },
        })) as TopupRow;
        if (row.state === 'reversed') return { row, changed: false, invoiceDue: false };
        if (row.state !== 'paid') {
          throw new VendixHttpException(ErrorCodes.AI_TOPUP_004, undefined, {
            state: row.state,
          });
        }

        const previous =
          row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
            ? (row.metadata as Prisma.JsonObject)
            : {};
        const forfeited = Math.max(0, row.tokens_purchased - row.tokens_used);
        const updated = (await tx.store_ai_topups.update({
          where: { id: topupId },
          data: {
            state: 'reversed',
            failure_reason: input.reason,
            updated_at: now,
            metadata: {
              ...previous,
              // Another payment of the same window may still be approved.
              ...(row.payment_method === 'checkout' && { [AI_TOPUP_RECHECK_OWED]: true }),
              reversal: {
                reason: input.reason,
                source: input.source,
                note: input.note ? String(input.note).slice(0, 500) : null,
                actor_user_id: input.actorUserId ?? null,
                reversed_at: now.toISOString(),
                tokens_used_at_reversal: row.tokens_used,
                tokens_forfeited: forfeited,
              },
            },
          },
        })) as TopupRow;
        const invoiceDue = await this.invoices.returned(tx, topupId, now);
        return { row: updated, changed: true, invoiceDue };
      },
    );

    const row = result.row;
    if (result.invoiceDue) this.invoices.announce(topupId);
    if (result.changed) {
      const msg =
        `topupId=${row.id} storeId=${row.store_id} reason=${input.reason} ` +
        `source=${input.source} used=${row.tokens_used} purchased=${row.tokens_purchased} ` +
        `txn=${row.gateway_transaction_id}`;
      if (row.tokens_used > 0) {
        this.logger.error(`AI_TOPUP_REVERSED_AFTER_CONSUMPTION ${msg}`);
      } else {
        this.logger.warn(`AI_TOPUP_REVERSED ${msg}`);
      }
    }
    return this.toView(row, now);
  }

  // ------------------------------------------------------------------
  // Purchase
  // ------------------------------------------------------------------

  async purchase(
    storeId: number,
    input: AiTopupPurchaseInput,
    now: Date = new Date(),
  ): Promise<AiTopupPurchaseView> {
    const { idempotencyKey, paymentMethod } = input;

    // 1. Same request again → same top-up, no new charge.
    const repeated = (await this.prisma.store_ai_topups.findUnique({
      where: {
        store_id_idempotency_key: {
          store_id: storeId,
          idempotency_key: idempotencyKey,
        },
      },
    })) as TopupRow | null;
    if (repeated) return this.repeatedPurchase(repeated, input, now);

    // 2. What is being sold, read from the server and as the person saw it.
    const offer = await this.offers.requireOnSale(input.offerCode, input.offerVersion);

    // 3. A payment already in flight for this store → refresh and return it. A
    //    window the person left before paying does not block another choice.
    const inFlight = (await this.prisma.store_ai_topups.findFirst({
      where: { store_id: storeId, state: 'pending' },
    })) as TopupRow | null;
    let unpaidWindow: TopupRow | null = null;
    if (inFlight) {
      const { row: current, verified } = await this.reconcile(inFlight, now);
      if (current.state === 'pending') {
        if (!verified || !this.isAwaitingPayment(current)) {
          return this.toView(current, now, verified);
        }
        unpaidWindow = current;
      } else if (current.state === 'paid') {
        // This request is what found out it was approved: the person did not
        // know, so it is shown instead of charging another one.
        return this.toView(current, now);
      }
    }
    // A window left or rejected before may have been paid afterwards.
    const late = await this.findLatePayment(storeId, unpaidWindow, inFlight?.id ?? null, now);
    if (late) return this.toView(late, now);
    if (unpaidWindow) {
      if (paymentMethod === 'checkout' && this.isSameSale(unpaidWindow, offer)) {
        return this.withCheckout(unpaidWindow, input, now);
      }
      const closed = await this.closeAbandoned(unpaidWindow, now);
      // Paid, or taken by the bank, in the meantime: show it instead of
      // charging again.
      if (closed.state !== 'failed') return this.toView(closed, now);
    }

    const subscription = await this.prisma.store_subscriptions.findUnique({
      where: { store_id: storeId },
      select: { id: true, state: true },
    });
    if (!subscription) {
      throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_001);
    }
    // P3-3: never sell tokens the store could not use (AI is blocked in
    // these subscription states).
    if (!AI_TOPUP_ALLOWED_SUBSCRIPTION_STATES.has(String(subscription.state))) {
      throw new VendixHttpException(
        ErrorCodes.AI_TOPUP_003,
        'Tu suscripción no está activa. Reactívala para poder recargar IA.',
        { subscription_state: subscription.state },
      );
    }

    const card =
      paymentMethod === 'card' ? await this.findSavedCard(subscription.id, now) : null;
    if (paymentMethod === 'card' && !card) {
      throw new VendixHttpException(ErrorCodes.AI_TOPUP_001);
    }

    const creds = await this.platformGw.getActiveCredentials('wompi');
    if (!creds || (paymentMethod === 'checkout' && !creds.integrity_secret)) {
      throw new VendixHttpException(
        ErrorCodes.SUBSCRIPTION_GATEWAY_003,
        'Credenciales de pasarela de plataforma no configuradas',
      );
    }

    // 4. Claim the row BEFORE charging. Both unique indexes (idempotency key
    //    and one-pending-per-store) make a concurrent duplicate fail here,
    //    before any money moves.
    const reference = `${AI_TOPUP_REFERENCE_PREFIX}${storeId}_${now.getTime()}_${randomBytes(4).toString('hex')}`;
    let row: TopupRow;
    try {
      row = (await this.prisma.store_ai_topups.create({
        data: {
          store_id: storeId,
          store_subscription_id: subscription.id,
          offer_code: offer.code,
          tokens_purchased: offer.tokens,
          tokens_used: 0,
          amount: new Prisma.Decimal(offer.price),
          currency: offer.currency,
          validity_days: offer.validity_days,
          state: 'pending',
          idempotency_key: idempotencyKey,
          reference,
          payment_method: paymentMethod,
          payment_method_id: card?.id ?? null,
          created_at: now,
          updated_at: now,
        },
      })) as TopupRow;
    } catch (err) {
      if (this.isUniqueViolation(err)) {
        const winner = (await this.prisma.store_ai_topups.findFirst({
          where: {
            store_id: storeId,
            OR: [{ idempotency_key: idempotencyKey }, { state: 'pending' }],
          },
          orderBy: { id: 'desc' },
        })) as TopupRow | null;
        if (winner) return this.withCheckout(winner, input, now);
      }
      throw err;
    }

    // The person pays in Wompi's window; the webhook, the panel or the cron
    // settles the row.
    if (!card) return this.withCheckout(row, input, now);

    // 5. Charge. The idempotency key is bound to the row, so a gateway retry
    //    of this same request can never create a second transaction.
    let outcome: GatewayOutcome;
    try {
      const result = await this.wompiProcessor.processPayment({
        orderId: row.id,
        amount: offer.price,
        currency: offer.currency,
        storeId,
        idempotencyKey: `ai_topup_${row.id}`,
        metadata: {
          ai_topup: true,
          ai_topup_id: row.id,
          reference,
          wompiConfig: this.toWompiConfig(creds),
          payment_source_id: card.provider_payment_source_id,
          customerEmail: `saas-${storeId}@vendix.app`,
          saved_payment_method_id: card.id,
        },
      });
      outcome = this.outcomeFromChargeResult(result);
    } catch (err) {
      if (err instanceof VendixHttpException) {
        // WompiProcessor only rethrows its own validation errors, raised
        // BEFORE any request to the gateway: no charge exists, close now.
        outcome = {
          kind: 'rejected',
          transactionId: null,
          reason: 'charge_not_attempted',
        };
      } else {
        // Timeout / network: the charge may or may not exist. Stay pending
        // and let reconciliation (by reference) decide. Never credit.
        outcome = {
          kind: 'unknown',
          reason: err instanceof Error ? err.message : 'charge error',
        };
      }
    }

    return this.toView(await this.applyOutcome(row, outcome, now), now);
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------

  /** The same key only ever stands for the same size paid the same way. */
  private repeatedPurchase(
    row: TopupRow,
    input: AiTopupPurchaseInput,
    now: Date,
  ): Promise<AiTopupPurchaseView> {
    if (
      row.offer_code !== null &&
      (row.offer_code !== input.offerCode || row.payment_method !== input.paymentMethod)
    ) {
      throw new VendixHttpException(
        ErrorCodes.AI_TOPUP_007,
        'Ese pago ya se había iniciado con otra recarga. No se cobró nada nuevo: cierra la ventana y vuelve a intentarlo.',
      );
    }
    return this.withCheckout(row, input, now);
  }

  /** The subscription's card that can be charged now, or null. */
  private async findSavedCard(subscriptionId: number, now: Date) {
    const candidates = await this.prisma.subscription_payment_methods.findMany({
      where: renewalEligiblePmWhere(subscriptionId, now),
      orderBy: [
        { is_default: 'desc' },
        { cof_registered_at: 'desc' },
        { created_at: 'desc' },
      ],
    });
    const picked = pickRenewalEligiblePaymentMethod(
      candidates.filter((c) => !!c.provider_payment_source_id),
      now,
    );
    return candidates.find((c) => c.id === picked?.id) ?? null;
  }

  /** A window payment nobody has started in the gateway yet. */
  private isAwaitingPayment(row: TopupRow): boolean {
    return (
      row.state === 'pending' &&
      row.payment_method === 'checkout' &&
      !row.gateway_transaction_id
    );
  }

  /**
   * An approval can still credit this row: it is pending, or it was closed
   * before the bank answered (a window rejected, left or expired, or any
   * payment the bank did not settle in time).
   */
  private canStillBePaid(row: TopupRow): boolean {
    return (
      row.state === 'pending' ||
      (row.state === 'failed' &&
        (row.payment_method === 'checkout' || row.failure_reason === AI_TOPUP_BANK_TIMEOUT) &&
        row.failure_reason !== AI_TOPUP_AMOUNT_MISMATCH)
    );
  }

  /** The payment of the row the bank is still working on, unless it ran out of time. */
  private paymentInBank(
    row: TopupRow,
    txns: WompiTransactionData[],
    now: Date,
  ): { txn: WompiTransactionData; expired: boolean } | null {
    const txn = this.latestOf(
      txns.filter((t) => t.status === WompiTransactionStatus.PENDING),
    );
    if (!txn) return null;
    const startedAt = new Date(txn.created_at).getTime();
    const since = Number.isNaN(startedAt) ? row.created_at.getTime() : startedAt;
    return { txn, expired: now.getTime() - since >= AI_TOPUP_LATE_APPROVAL_MS };
  }

  /**
   * One top-up at a time (QUI-1475): a window that was closed can still be paid
   * from the tab where it stayed open. Returns that payment when the bank is
   * working on it or just approved it. A window opened later and not paid yet
   * (`unpaidWindow`) gives it its place. If the gateway does not answer about a
   * window of the last hour, nothing else is sold until it does.
   */
  private async findLatePayment(
    storeId: number,
    unpaidWindow: TopupRow | null,
    alreadyAskedId: number | null,
    now: Date,
  ): Promise<TopupRow | null> {
    const rows = (await this.prisma.store_ai_topups.findMany({
      where: {
        store_id: storeId,
        state: 'failed',
        payment_method: 'checkout',
        failure_reason: { not: AI_TOPUP_AMOUNT_MISMATCH },
        created_at: { gte: new Date(now.getTime() - AI_TOPUP_LATE_APPROVAL_MS) },
        ...(alreadyAskedId !== null ? { id: { not: alreadyAskedId } } : {}),
      },
      orderBy: { id: 'desc' },
      take: AI_TOPUP_LATE_CHECK_BEFORE_SALE,
    })) as TopupRow[];
    const answers = await Promise.all(rows.map((r) => this.lookupByReference(r.reference)));

    let blocking = unpaidWindow;
    let unanswered = false;
    for (const [index, row] of rows.entries()) {
      const txns = answers[index];
      // Not answered is not «nobody paid it».
      unanswered ||= txns === null && now.getTime() - row.created_at.getTime() < AI_TOPUP_PENDING_ORPHAN_MS;
      if (!txns?.length) continue;
      let after = await this.applyTransactions(row, txns, now);
      const inBank = this.paymentInBank(row, txns, now);
      if (after.state === 'failed' && blocking && inBank && !inBank.expired) {
        const closed = await this.closeAbandoned(blocking, now);
        if (closed.state !== 'failed') return closed;
        blocking = null;
        after = await this.applyTransactions(after, txns, now);
      }
      if (after.state === 'pending' || after.state === 'paid') return after;
    }
    if (unanswered) {
      throw new VendixHttpException(
        ErrorCodes.AI_TOPUP_008,
        'No pudimos confirmar con el banco si tu pago anterior se hizo. No se cobró nada nuevo: intenta de nuevo en un momento.',
      );
    }
    return null;
  }

  private isSameSale(row: TopupRow, offer: AiTopupOffer): boolean {
    return (
      row.offer_code === offer.code &&
      row.tokens_purchased === offer.tokens &&
      row.validity_days === offer.validity_days &&
      new Prisma.Decimal(row.amount).equals(offer.price)
    );
  }

  /**
   * The same reference approved twice: only one is credited, the other one is
   * kept on the row and logged so support returns that money. Once Wompi says
   * it was given back, it leaves the list.
   */
  private async recordExtraApprovals(
    row: TopupRow,
    txns: WompiTransactionData[],
    now: Date,
  ): Promise<void> {
    const extra = this.extraApprovals(txns, row.gateway_transaction_id);
    const givenBack = txns.length > 0 && this.knownExtraApprovals(row).length > 0;
    if (!extra.length && !givenBack) return;
    this.reportExtraApprovals(row, extra);
    await this.prisma.store_ai_topups.updateMany({
      where: { id: row.id, state: 'paid' },
      data: {
        metadata: { ...this.metadataOf(row), extra_approvals: extra },
        updated_at: now,
      },
    });
  }

  /**
   * Tells support (monitoring bot: Telegram, ticket and e-mail) that the store
   * paid money that gives no tokens. Only for approvals not noted on the row
   * yet: the cron and Wompi's repeated webhooks look at the same ones again.
   */
  private reportExtraApprovals(row: TopupRow, extra: string[]): void {
    const known = this.knownExtraApprovals(row);
    const fresh = extra.filter((id) => !known.includes(id));
    if (!fresh.length) return;
    this.logger.error(
      `AI_TOPUP_DOUBLE_APPROVAL topupId=${row.id} storeId=${row.store_id} state=${row.state} ` +
        `credited=${row.gateway_transaction_id} extra=${extra.join(',')}`,
    );
    this.alerts?.capture({
      source: 'ai_topup',
      process: 'Recargas de IA',
      errorType: 'ai_topup_double_approval',
      severity: 'critical',
      title: `Pago de más en la recarga de IA #${row.id}`,
      message:
        'El banco aprobó más de un pago de la misma recarga y lo que sobra no suma tokens. Devuélvelo a la tienda desde Wompi: los pagos salen con la misma referencia.',
      details: {
        'Recarga (id)': row.id,
        'Pagos por devolver': extra.length,
        'Valor de la recarga': Number(row.amount),
        Moneda: row.currency,
      },
      storeId: row.store_id,
      groupKey: ['ai_topup', 'double_approval', row.id].join('|'),
      context: {
        module: 'Mi Suscripción',
        action: 'recargar IA',
        origin: 'ai_topup:double_approval',
      },
    });
  }

  /** Second payments already noted on the row for support. */
  private knownExtraApprovals(row: TopupRow): string[] {
    const known = this.metadataOf(row).extra_approvals;
    return Array.isArray(known) ? known.map(String) : [];
  }

  /** Approved transactions other than the one that pays for the tokens. */
  private extraApprovals(
    txns: WompiTransactionData[],
    creditedId: string | null,
  ): string[] {
    return txns
      .filter(
        (t) =>
          t.status === WompiTransactionStatus.APPROVED && String(t.id) !== creditedId,
      )
      .map((t) => String(t.id));
  }

  private metadataOf(row: TopupRow): Prisma.JsonObject {
    return row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
      ? (row.metadata as Prisma.JsonObject)
      : {};
  }

  /**
   * Closes a window payment nobody started. If another request learned in the
   * meantime that the bank is working on it, it stays pending.
   */
  private async closeAbandoned(row: TopupRow, now: Date): Promise<TopupRow> {
    await this.prisma.store_ai_topups.updateMany({
      where: { id: row.id, state: 'pending', gateway_transaction_id: null },
      data: { state: 'failed', failure_reason: AI_TOPUP_ABANDONED, updated_at: now },
    });
    return (await this.prisma.store_ai_topups.findUnique({
      where: { id: row.id },
    })) as TopupRow;
  }

  /**
   * Rejected or left, and tried again inside the same window: the bank is
   * working on it, so the row is pending again. If the store already has another payment
   * in flight it stays closed; an approval credits it all the same.
   */
  private async reopen(
    row: TopupRow,
    transactionId: string,
    method: { gateway_payment_method?: string },
    now: Date,
  ): Promise<void> {
    try {
      await this.prisma.store_ai_topups.updateMany({
        where: { id: row.id, state: 'failed' },
        data: {
          state: 'pending',
          gateway_transaction_id: transactionId,
          failure_reason: null,
          ...method,
          updated_at: now,
        },
      });
    } catch (err) {
      if (!this.isUniqueViolation(err)) throw err;
    }
  }

  /** The view, plus Wompi's window while the payment is left to finish. */
  private async withCheckout(
    row: TopupRow,
    input: { userId?: number | null; returnUrl?: string },
    now: Date,
  ): Promise<AiTopupPurchaseView> {
    const view = this.toView(row, now);
    if (!view.awaiting_payment) return view;
    const creds = await this.platformGw.getActiveCredentials('wompi');
    if (!creds?.integrity_secret) return view;

    const client = this.wompiClientFactory.getClient(
      'platform-ai-topup',
      this.toWompiConfig(creds),
    );
    const amountInCents = this.amountInCents(row);
    const user = input.userId
      ? await this.prisma.users.findUnique({
          where: { id: input.userId },
          select: { email: true },
        })
      : null;
    return {
      ...view,
      checkout: {
        public_key: creds.public_key,
        currency: row.currency,
        amount_in_cents: amountInCents,
        reference: row.reference,
        signature_integrity: client.generateIntegritySignature(
          row.reference,
          amountInCents,
          row.currency,
        ),
        redirect_url: this.returnUrl(input.returnUrl, row.id),
        customer_email: user?.email ?? `saas-${row.store_id}@vendix.app`,
      },
    };
  }

  /** Panel page of the bank's way back, marked with the top-up to show. */
  private returnUrl(raw: string | undefined, topupId: number): string {
    if (!raw) return '';
    const url = new URL(raw);
    url.searchParams.set('recarga', String(topupId));
    return url.toString();
  }

  private amountInCents(row: TopupRow): number {
    return new Prisma.Decimal(row.amount).times(100).round().toNumber();
  }

  private outcomeFromChargeResult(result: {
    success: boolean;
    status: string;
    transactionId?: string;
    message?: string;
    errorCode?: string;
    gatewayResponse?: unknown;
  }): GatewayOutcome {
    const txn = (result.gatewayResponse ?? null) as Partial<WompiTransactionData> | null;
    const transactionId = result.transactionId ?? (txn?.id ? String(txn.id) : null);

    if (result.status === 'succeeded' && transactionId) {
      return {
        kind: 'approved',
        transactionId,
        amountInCents:
          typeof txn?.amount_in_cents === 'number' ? txn.amount_in_cents : null,
        paidAt: this.gatewayPaidAt(txn),
        method: 'CARD',
      };
    }
    if (result.status === 'pending') {
      return { kind: 'pending', transactionId };
    }
    // P2-3: Wompi answered that the saved card is gone or revoked (404 /
    // INVALID_PAYMENT_SOURCE). With or without a transaction id this is final
    // and nothing was charged: close the row now with a stable reason the
    // panel turns into «actualiza tu tarjeta».
    if (result.status === 'failed' && result.errorCode === 'PAYMENT_SOURCE_REVOKED') {
      return {
        kind: 'rejected',
        transactionId,
        reason: AI_TOPUP_PAYMENT_SOURCE_REVOKED,
      };
    }
    // A rejection is only final when the gateway itself answered (it has a
    // transaction). A processor-side error without one is an unknown outcome.
    if (transactionId) {
      return {
        kind: 'rejected',
        transactionId,
        reason: result.message ?? `Wompi ${result.status}`,
      };
    }
    return { kind: 'unknown', reason: result.message ?? 'no gateway answer' };
  }

  private outcomeFromTransaction(txn: WompiTransactionData): GatewayOutcome {
    const method = txn.payment_method_type
      ? String(txn.payment_method_type).slice(0, 32)
      : null;
    switch (txn.status) {
      case WompiTransactionStatus.APPROVED:
        return {
          kind: 'approved',
          transactionId: String(txn.id),
          amountInCents:
            typeof txn.amount_in_cents === 'number' ? txn.amount_in_cents : null,
          paidAt: this.gatewayPaidAt(txn),
          method,
        };
      case WompiTransactionStatus.PENDING:
        return { kind: 'pending', transactionId: String(txn.id), method };
      default:
        return {
          kind: 'rejected',
          transactionId: String(txn.id),
          reason: txn.status_message || `Wompi ${txn.status}`,
          method,
        };
    }
  }

  /**
   * Applies a gateway outcome. Every write is conditional on the state it
   * leaves (`pending`; for an approval also a window payment closed before the
   * bank answered), so applying the same outcome twice is a no-op.
   * `othersInProcess` leaves the credited row marked for the cron in the same
   * write: another payment of it may still be approved.
   */
  private async applyOutcome(
    row: TopupRow,
    outcome: GatewayOutcome,
    now: Date,
    othersInProcess = false,
  ): Promise<TopupRow> {
    const expectedCents = this.amountInCents(row);
    const method = outcome.method ? { gateway_payment_method: outcome.method } : {};
    const creditable =
      row.payment_method === 'checkout' || row.failure_reason === AI_TOPUP_BANK_TIMEOUT
        ? { id: row.id, state: { in: ['pending', 'failed'] } }
        : { id: row.id, state: 'pending' };

    if (outcome.kind === 'approved') {
      if (
        outcome.amountInCents !== null &&
        outcome.amountInCents !== expectedCents
      ) {
        this.logger.error(
          `AI_TOPUP_AMOUNT_MISMATCH topupId=${row.id} storeId=${row.store_id} ` +
            `expected=${expectedCents} got=${outcome.amountInCents} txn=${outcome.transactionId}`,
        );
        await this.prisma.store_ai_topups.updateMany({
          where: creditable,
          data: {
            state: 'failed',
            gateway_transaction_id: outcome.transactionId,
            failure_reason: AI_TOPUP_AMOUNT_MISMATCH,
            ...method,
            updated_at: now,
          },
        });
      } else {
        // R28: the days sold run from the moment Wompi took the money, not from
        // when we happened to notice it. Clamped to [row creation, now].
        const paidAt = this.clampPaidAt(outcome.paidAt, row.created_at, now);
        const invoiceVat = await this.invoices.vatOfSale();
        const credited = await this.prisma.$transaction(
          async (tx: Prisma.TransactionClient) => {
            const result = await tx.store_ai_topups.updateMany({
              where: creditable,
              data: {
                state: 'paid',
                gateway_transaction_id: outcome.transactionId,
                purchased_at: paidAt,
                expires_at: new Date(
                  paidAt.getTime() + row.validity_days * DAY_MS,
                ),
                failure_reason: othersInProcess ? AI_TOPUP_RECHECK_OWED : null,
                ...method,
                updated_at: now,
              },
            });
            if (result.count > 0 && invoiceVat) {
              await this.invoices.owe(tx, row.id, invoiceVat, now);
            }
            return result;
          },
        );
        if (credited.count > 0) {
          if (invoiceVat) this.invoices.announce(row.id);
          this.logger.log(
            `AI_TOPUP_CREDITED topupId=${row.id} storeId=${row.store_id} tokens=${row.tokens_purchased} txn=${outcome.transactionId}`,
          );
        }
      }
    } else if (outcome.kind === 'rejected') {
      await this.prisma.store_ai_topups.updateMany({
        where: { id: row.id, state: 'pending' },
        data: {
          state: 'failed',
          gateway_transaction_id: outcome.transactionId,
          failure_reason: outcome.reason.slice(0, 500),
          ...method,
          updated_at: now,
        },
      });
    } else if (outcome.kind === 'pending' && outcome.transactionId) {
      await this.prisma.store_ai_topups.updateMany({
        where: { id: row.id, state: 'pending', gateway_transaction_id: null },
        data: {
          gateway_transaction_id: outcome.transactionId,
          ...method,
          updated_at: now,
        },
      });
      if (row.state === 'failed') {
        await this.reopen(row, outcome.transactionId, method, now);
      }
    } else if (outcome.kind === 'unknown') {
      this.logger.warn(
        `AI_TOPUP_OUTCOME_UNKNOWN topupId=${row.id} storeId=${row.store_id} reason=${outcome.reason}`,
      );
    }

    return (await this.prisma.store_ai_topups.findUnique({
      where: { id: row.id },
    })) as TopupRow;
  }

  /**
   * Asks the gateway about a row by its reference. A pending row with no
   * transaction at all, older than the orphan window, was never charged and is
   * closed as failed — only when the lookup itself succeeded. `verified` is
   * false when the gateway could not be asked: nothing may be decided on it.
   */
  private async reconcile(
    row: TopupRow,
    now: Date,
  ): Promise<{ row: TopupRow; verified: boolean }> {
    if (!this.canStillBePaid(row)) return { row, verified: true };

    const txns = await this.lookupByReference(row.reference);
    if (!txns) return { row, verified: false };
    return { row: await this.applyTransactions(row, txns, now), verified: true };
  }

  private async applyTransactions(
    row: TopupRow,
    txns: WompiTransactionData[],
    now: Date,
  ): Promise<TopupRow> {
    const approvals = txns.filter((t) => t.status === WompiTransactionStatus.APPROVED);
    // The same reference can be paid from two tabs: a newer rejection does not
    // settle the purchase while the bank still works on another payment of it.
    const inBank = this.paymentInBank(row, txns, now);
    const txn = approvals[0] ?? inBank?.txn ?? this.latestOf(txns);

    if (!txn) {
      if (now.getTime() - row.created_at.getTime() >= AI_TOPUP_PENDING_ORPHAN_MS) {
        return this.applyOutcome(
          row,
          { kind: 'rejected', transactionId: null, reason: 'no_gateway_transaction' },
          now,
        );
      }
      return row;
    }
    if (!approvals.length && inBank?.expired) {
      // The bank never settled it: the store can pay another one.
      return this.applyOutcome(
        row,
        { kind: 'rejected', transactionId: String(txn.id), reason: AI_TOPUP_BANK_TIMEOUT },
        now,
      );
    }
    const after = await this.applyOutcome(
      row,
      this.outcomeFromTransaction(txn),
      now,
      inBank !== null,
    );
    if (approvals.length > 1) {
      if (after.state === 'paid') {
        await this.recordExtraApprovals(after, txns, now);
      } else {
        this.reportExtraApprovals(
          after,
          approvals.map((t) => String(t.id)),
        );
      }
    }
    return after;
  }

  private latestOf(txns: WompiTransactionData[]): WompiTransactionData | null {
    return txns.reduce<WompiTransactionData | null>(
      (acc, t) =>
        !acc || new Date(t.created_at) > new Date(acc.created_at) ? t : acc,
      null,
    );
  }

  /** Wompi's own payment time: `finalized_at`, else `created_at`. */
  private gatewayPaidAt(
    txn: (Partial<WompiTransactionData> & { finalized_at?: string | null }) | null,
  ): Date | null {
    const raw = txn?.finalized_at ?? txn?.created_at ?? null;
    if (!raw) return null;
    const at = new Date(raw);
    return Number.isNaN(at.getTime()) ? null : at;
  }

  /** A payment cannot predate its own row nor happen in the future. */
  private clampPaidAt(paidAt: Date | null, createdAt: Date, now: Date): Date {
    if (!paidAt) return now;
    if (paidAt.getTime() > now.getTime()) return now;
    if (paidAt.getTime() < createdAt.getTime()) return createdAt;
    return paidAt;
  }

  private async lookupByReference(
    reference: string,
  ): Promise<WompiTransactionData[] | null> {
    try {
      const creds = await this.platformGw.getActiveCredentials('wompi');
      if (!creds) return null;
      const client = this.wompiClientFactory.getClient(
        'platform-ai-topup',
        this.toWompiConfig(creds),
      );
      const response = await client.getTransactionsByReference(
        reference,
        AI_TOPUP_LOOKUP_TIMEOUT_MS,
      );
      return response?.data ?? [];
    } catch (err) {
      this.logger.warn(
        `AI_TOPUP_LOOKUP_FAILED reference=${reference}: ${err instanceof Error ? err.message : err}`,
      );
      return null;
    }
  }

  private async findOwned(storeId: number, topupId: number): Promise<TopupRow> {
    const row = await this.prisma.store_ai_topups.findFirst({
      where: { id: topupId, store_id: storeId },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.AI_TOPUP_002);
    return row as TopupRow;
  }

  /** `verified` is false when the gateway was asked and did not answer. */
  private toView(row: TopupRow, now: Date, verified = true): AiTopupView {
    const expired =
      row.state === 'paid' && !!row.expires_at && row.expires_at.getTime() <= now.getTime();
    const remaining =
      row.state === 'paid' && !expired
        ? Math.max(0, row.tokens_purchased - row.tokens_used)
        : 0;
    return {
      id: row.id,
      state: row.state as AiTopupState,
      tokens_purchased: row.tokens_purchased,
      tokens_used: row.tokens_used,
      tokens_remaining: remaining,
      amount: Number(row.amount),
      currency: row.currency,
      purchased_at: row.purchased_at,
      expires_at: row.expires_at,
      created_at: row.created_at,
      failure_reason:
        row.state === 'failed' || row.state === 'reversed'
          ? row.failure_reason
          : null,
      validity_days: row.validity_days,
      payment_method: row.payment_method as AiTopupView['payment_method'],
      gateway_payment_method: row.gateway_payment_method,
      expired,
      awaiting_payment: this.isAwaitingPayment(row),
      payment_unverified: row.state === 'pending' && !verified,
      idempotency_key: row.idempotency_key,
    };
  }

  private toWompiConfig(creds: DecryptedCreds): WompiConfig {
    return {
      public_key: creds.public_key,
      private_key: creds.private_key,
      events_secret: creds.events_secret ?? '',
      integrity_secret: creds.integrity_secret ?? '',
      environment:
        creds.environment === PlatformGatewayEnvironmentEnum.PRODUCTION
          ? WompiEnvironment.PRODUCTION
          : WompiEnvironment.SANDBOX,
    };
  }

  private isUniqueViolation(err: unknown): boolean {
    return (
      typeof err === 'object' &&
      err !== null &&
      (err as { code?: string }).code === 'P2002'
    );
  }
}
