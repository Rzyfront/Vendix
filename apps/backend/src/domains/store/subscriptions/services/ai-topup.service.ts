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
  AI_TOPUP_OFFER,
  AI_TOPUP_PENDING_ORPHAN_MS,
  AI_TOPUP_REFERENCE_PREFIX,
} from '../config/ai-topup.config';

const DAY_MS = 24 * 60 * 60 * 1000;

export type AiTopupState = 'pending' | 'paid' | 'failed';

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
};

/** What the gateway says about one charge, normalized. */
type GatewayOutcome =
  | { kind: 'approved'; transactionId: string; amountInCents: number | null }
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
      select: { id: true },
    });
    if (!subscription) {
      throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_001);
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
      // Timeout / network: the charge may or may not exist. Stay pending and
      // let reconciliation (by reference) decide. Never credit, never fail.
      outcome = {
        kind: 'unknown',
        reason: err instanceof Error ? err.message : 'charge error',
      };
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
      };
    }
    if (result.status === 'pending') {
      return { kind: 'pending', transactionId };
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
        const credited = await this.prisma.store_ai_topups.updateMany({
          where: { id: row.id, state: 'pending' },
          data: {
            state: 'paid',
            gateway_transaction_id: outcome.transactionId,
            purchased_at: now,
            expires_at: new Date(
              now.getTime() + AI_TOPUP_OFFER.validity_days * DAY_MS,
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

    const creds = await this.platformGw.getActiveCredentials('wompi');
    if (!creds) return row;

    let txns: WompiTransactionData[];
    try {
      const client = this.wompiClientFactory.getClient(
        'platform-ai-topup',
        this.toWompiConfig(creds),
      );
      const response = await client.getTransactionsByReference(row.reference);
      txns = response?.data ?? [];
    } catch (err) {
      this.logger.warn(
        `AI_TOPUP_RECONCILE_LOOKUP_FAILED topupId=${row.id}: ${err instanceof Error ? err.message : err}`,
      );
      return row;
    }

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
      failure_reason: row.state === 'failed' ? row.failure_reason : null,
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
