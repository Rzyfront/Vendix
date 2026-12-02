import { randomBytes } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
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
  AI_TOPUP_OFFER,
  AI_TOPUP_PENDING_ORPHAN_MS,
  AI_TOPUP_RECONCILE_BATCH,
  AI_TOPUP_RECONCILE_MIN_AGE_MS,
  AI_TOPUP_REFERENCE_PREFIX,
  AiTopupReversalReason,
} from '../config/ai-topup.config';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * `reversed`: a credited top-up whose payment was voided, refunded or charged
 * back. Its unused tokens stop counting; tokens already spent stay recorded
 * (never a negative balance) and the case is logged for support.
 */
export type AiTopupState = 'pending' | 'paid' | 'failed' | 'reversed';

/** Stable failure reason when the saved card is gone / revoked (P2-3). */
export const AI_TOPUP_PAYMENT_SOURCE_REVOKED = 'payment_source_revoked';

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
  failure_reason: string | null;
  metadata?: Prisma.JsonValue | null;
};

/** What the gateway says about one charge, normalized. */
type GatewayOutcome =
  | {
      kind: 'approved';
      transactionId: string;
      amountInCents: number | null;
      /** When Wompi says the charge happened (null = unknown → detection time). */
      paidAt: Date | null;
    }
  | { kind: 'rejected'; transactionId: string | null; reason: string }
  | { kind: 'pending'; transactionId: string | null }
  | { kind: 'unknown'; reason: string };

/**
 * Cuotas de IA T7 — paid AI token top-ups (R10, R18, R23, R28).
 *
 * Money invariants (each one pinned by `ai-topup.service.spec.ts`):
 *  - A purchase is idempotent per `(store_id, idempotency_key)`: repeating it
 *    never opens a second charge.
 *  - At most one pending top-up per store (partial unique index): a second
 *    purchase while one is in flight returns the in-flight one.
 *  - Tokens are credited ONLY when the gateway reports the charge APPROVED for
 *    the exact amount. Pending, unknown or failed charges credit nothing.
 *  - Crediting is a conditional `pending → paid` update, so a repeated
 *    confirmation cannot credit twice.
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
 * The charge reuses the subscription's own saved card (same eligibility
 * predicate as the renewal charge) and the platform Wompi credentials, but
 * NOT the subscription invoice pipeline: a top-up never touches invoices,
 * subscription state, periods or commissions.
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
  ) {}

  getOffer() {
    return { ...AI_TOPUP_OFFER };
  }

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
    offer: ReturnType<AiTopupService['getOffer']>;
    balance: AiTopupBalance;
    topups: AiTopupView[];
  }> {
    const pending = await this.prisma.store_ai_topups.findMany({
      where: { store_id: storeId, state: 'pending' },
    });
    for (const row of pending) {
      await this.reconcileRow(row as TopupRow, now);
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

    return {
      offer: this.getOffer(),
      balance: await this.getActiveBalance(storeId, now),
      topups: rows
        .map((r) => this.toView(r as TopupRow))
        .filter((v) => v.state === 'pending' || v.tokens_remaining > 0),
    };
  }

  /** Re-checks one top-up of THIS store against the gateway. */
  async confirm(
    storeId: number,
    topupId: number,
    now: Date = new Date(),
  ): Promise<AiTopupView> {
    const row = await this.findOwned(storeId, topupId);
    if (row.state !== 'pending') return this.toView(row);
    return this.toView(await this.reconcileRow(row, now));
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
   *                   the top-up is reversed (P2-2).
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
    if (row.state === 'pending') {
      return this.toView(await this.reconcileRow(row, now));
    }
    if (row.state === 'paid' && row.gateway_transaction_id) {
      const txns = await this.lookupByReference(row.reference);
      const credited = txns?.find(
        (t) => String(t.id) === row.gateway_transaction_id,
      );
      if (credited?.status === WompiTransactionStatus.VOIDED) {
        return this.reverse(
          row.id,
          { reason: 'voided', source: 'gateway', note: credited.status_message ?? null },
          now,
        );
      }
    }
    return this.toView(row);
  }

  /**
   * Cron entry point: re-checks every pending top-up (any store) old enough
   * not to race its own in-flight charge, so a charge approved after the
   * modal closed is credited even if nobody opens the panel again.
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

    let settled = 0;
    for (const row of rows) {
      try {
        const after = await this.reconcileRow(row, now);
        if (after.state !== 'pending') settled += 1;
      } catch (err) {
        this.logger.error(
          `AI_TOPUP_RECONCILE_FAILED topupId=${row.id}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    return { checked: rows.length, settled };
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
        if (row.state === 'reversed') return { row, changed: false };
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
        return { row: updated, changed: true };
      },
    );

    const row = result.row;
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
    return this.toView(row);
  }

  // ------------------------------------------------------------------
  // Purchase
  // ------------------------------------------------------------------

  async purchase(
    storeId: number,
    input: { idempotencyKey: string },
    now: Date = new Date(),
  ): Promise<AiTopupView> {
    const idempotencyKey = input.idempotencyKey;

    // 1. Same request again → same top-up, no new charge.
    const repeated = await this.prisma.store_ai_topups.findUnique({
      where: {
        store_id_idempotency_key: {
          store_id: storeId,
          idempotency_key: idempotencyKey,
        },
      },
    });
    if (repeated) return this.toView(repeated as TopupRow);

    // 2. A charge already in flight for this store → refresh and return it.
    const inFlight = await this.prisma.store_ai_topups.findFirst({
      where: { store_id: storeId, state: 'pending' },
    });
    if (inFlight) {
      const refreshed = await this.reconcileRow(inFlight as TopupRow, now);
      if (refreshed.state === 'pending') return this.toView(refreshed);
    }

    // 3. Same payment method as the subscription.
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

    const candidates = await this.prisma.subscription_payment_methods.findMany({
      where: renewalEligiblePmWhere(subscription.id, now),
      orderBy: [
        { is_default: 'desc' },
        { cof_registered_at: 'desc' },
        { created_at: 'desc' },
      ],
    });
    const pm = pickRenewalEligiblePaymentMethod(
      candidates.filter((c) => !!c.provider_payment_source_id),
      now,
    );
    if (!pm || !pm.provider_payment_source_id) {
      throw new VendixHttpException(ErrorCodes.AI_TOPUP_001);
    }

    const creds = await this.platformGw.getActiveCredentials('wompi');
    if (!creds) {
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
          tokens_purchased: AI_TOPUP_OFFER.tokens,
          tokens_used: 0,
          amount: new Prisma.Decimal(AI_TOPUP_OFFER.price),
          currency: AI_TOPUP_OFFER.currency,
          state: 'pending',
          idempotency_key: idempotencyKey,
          reference,
          payment_method_id: pm.id,
          created_at: now,
          updated_at: now,
        },
      })) as TopupRow;
    } catch (err) {
      if (this.isUniqueViolation(err)) {
        const winner = await this.prisma.store_ai_topups.findFirst({
          where: {
            store_id: storeId,
            OR: [{ idempotency_key: idempotencyKey }, { state: 'pending' }],
          },
          orderBy: { id: 'desc' },
        });
        if (winner) return this.toView(winner as TopupRow);
      }
      throw err;
    }

    // 5. Charge. The idempotency key is bound to the row, so a gateway retry
    //    of this same request can never create a second transaction.
    let outcome: GatewayOutcome;
    try {
      const result = await this.wompiProcessor.processPayment({
        orderId: row.id,
        amount: AI_TOPUP_OFFER.price,
        currency: AI_TOPUP_OFFER.currency,
        storeId,
        idempotencyKey: `ai_topup_${row.id}`,
        metadata: {
          ai_topup: true,
          ai_topup_id: row.id,
          reference,
          wompiConfig: this.toWompiConfig(creds),
          payment_source_id: pm.provider_payment_source_id,
          customerEmail: `saas-${storeId}@vendix.app`,
          saved_payment_method_id: pm.id,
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

    return this.toView(await this.applyOutcome(row, outcome, now));
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------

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
    switch (txn.status) {
      case WompiTransactionStatus.APPROVED:
        return {
          kind: 'approved',
          transactionId: String(txn.id),
          amountInCents:
            typeof txn.amount_in_cents === 'number' ? txn.amount_in_cents : null,
          paidAt: this.gatewayPaidAt(txn),
        };
      case WompiTransactionStatus.PENDING:
        return { kind: 'pending', transactionId: String(txn.id) };
      default:
        return {
          kind: 'rejected',
          transactionId: String(txn.id),
          reason: txn.status_message || `Wompi ${txn.status}`,
        };
    }
  }

  /**
   * Applies a gateway outcome to a pending row. Every write is conditional on
   * `state = 'pending'`, so applying the same outcome twice is a no-op.
   */
  private async applyOutcome(
    row: TopupRow,
    outcome: GatewayOutcome,
    now: Date,
  ): Promise<TopupRow> {
    const expectedCents = Math.round(Number(row.amount) * 100);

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
          where: { id: row.id, state: 'pending' },
          data: {
            state: 'failed',
            gateway_transaction_id: outcome.transactionId,
            failure_reason: 'amount_mismatch',
            updated_at: now,
          },
        });
      } else {
        // R28: the 30 days run from the moment Wompi took the money, not from
        // when we happened to notice it. Clamped to [row creation, now].
        const paidAt = this.clampPaidAt(outcome.paidAt, row.created_at, now);
        const credited = await this.prisma.store_ai_topups.updateMany({
          where: { id: row.id, state: 'pending' },
          data: {
            state: 'paid',
            gateway_transaction_id: outcome.transactionId,
            purchased_at: paidAt,
            expires_at: new Date(
              paidAt.getTime() + AI_TOPUP_OFFER.validity_days * DAY_MS,
            ),
            failure_reason: null,
            updated_at: now,
          },
        });
        if (credited.count > 0) {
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
          updated_at: now,
        },
      });
    } else if (outcome.kind === 'pending' && outcome.transactionId) {
      await this.prisma.store_ai_topups.updateMany({
        where: { id: row.id, state: 'pending', gateway_transaction_id: null },
        data: { gateway_transaction_id: outcome.transactionId, updated_at: now },
      });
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
   * Asks the gateway about a pending row by its reference. A pending row with
   * no transaction at all, older than the orphan window, was never charged
   * and is closed as failed — only when the lookup itself succeeded.
   */
  private async reconcileRow(row: TopupRow, now: Date): Promise<TopupRow> {
    if (row.state !== 'pending') return row;

    const txns = await this.lookupByReference(row.reference);
    if (!txns) return row;

    const approved = txns.find((t) => t.status === WompiTransactionStatus.APPROVED);
    const latest = txns.reduce<WompiTransactionData | null>(
      (acc, t) =>
        !acc || new Date(t.created_at) > new Date(acc.created_at) ? t : acc,
      null,
    );
    const txn = approved ?? latest;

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
    return this.applyOutcome(row, this.outcomeFromTransaction(txn), now);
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
    const creds = await this.platformGw.getActiveCredentials('wompi');
    if (!creds) return null;
    try {
      const client = this.wompiClientFactory.getClient(
        'platform-ai-topup',
        this.toWompiConfig(creds),
      );
      const response = await client.getTransactionsByReference(reference);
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

  private toView(row: TopupRow): AiTopupView {
    const remaining =
      row.state === 'paid'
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
