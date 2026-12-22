import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { WompiClientFactory } from '../processors/wompi/wompi.factory';
import {
  WompiConfig,
  WompiEnvironment,
  WompiTransactionData,
  WompiTransactionStatus,
} from '../processors/wompi/wompi.types';
import { PaymentEncryptionService } from './payment-encryption.service';
import { WebhookHandlerService } from './webhook-handler.service';
import {
  CREDIT_DISCARD_SOURCE,
  CREDIT_EXPIRED_SOURCE,
  CREDIT_ONLINE_LEG_KEY,
  readCreditOnlineLeg,
} from '../utils/credit-payment-legs.util';

/**
 * `not_found` / `pending`: Wompi answered. `lookup_failed`: it could not be
 * asked, so nothing can be concluded. `skipped`: the store has no credentials.
 */
type ReconcileOutcome =
  | 'transitioned'
  | 'not_found'
  | 'pending'
  | 'lookup_failed'
  | 'skipped';

/**
 * Periodic reconciliation cron for Wompi payments stuck in `pending`.
 *
 * Why: webhook delivery failures, processor outages, or async flows
 * (PSE / NEQUI / BANCOLOMBIA_TRANSFER) where Wompi only emits the final
 * webhook after the user confirms in their bank app — sometimes hours
 * later, sometimes never. Without a poll-based safety net the local
 * payment row stays `pending` forever and the order is never fulfilled
 * even though Wompi has already settled it.
 *
 * Strategy:
 *  - Every 15 min, scan `payments` rows with state = pending and
 *    age in [5 min, 24 h] whose method type is `wompi`.
 *  - For each row, configure a per-tenant WompiClient using the store's
 *    decrypted custom_config and ask Wompi for the canonical status
 *    (lookup by gateway_reference first, fallback to transaction_id).
 *  - Hand the resulting txn off to `WebhookHandlerService.applyWompiTransaction`
 *    — same atomic CAS-based code path used by webhook arrivals and the
 *    frontend force-confirm flow. Idempotent by construction.
 *
 * Safety:
 *  - Uses `prisma.withoutScope()` (no tenant context in cron — webhook
 *    handler does the same).
 *  - Batched (50 per run) to stay under Wompi rate limits.
 *  - Upper-bound on age (24h) avoids resurrecting ancient garbage rows.
 *  - Per-payment try/catch + circuit breaker after 5 consecutive errors
 *    (5 min cooldown) — protects against Wompi outage cascading into the
 *    rest of the cron jobs.
 *  - Top-level try/catch so a single bad batch never crashes the
 *    scheduler.
 *  - Feature flag `WOMPI_RECONCILIATION_ENABLED` (default: enabled). Set
 *    to `false` to disable in emergencies without a redeploy.
 */
@Injectable()
export class WompiReconciliationService {
  private readonly logger = new Logger(WompiReconciliationService.name);

  // Circuit breaker state — opens after N consecutive errors and stays
  // open for COOLDOWN_MS to give the upstream time to recover.
  private circuitBreakerOpen = false;
  private circuitBreakerOpenedAt: Date | null = null;
  private consecutiveErrors = 0;

  private static readonly CIRCUIT_BREAKER_THRESHOLD = 5;
  private static readonly CIRCUIT_BREAKER_COOLDOWN_MS = 5 * 60 * 1000;
  private static readonly BATCH_SIZE = 50;
  private static readonly MIN_AGE_MS = 5 * 60 * 1000; // 5 min
  private static readonly MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 h
  // QUI-1287: online legs of credit abonos hold part of the balance, so they
  // must expire instead of staying pending forever.
  private static readonly CREDIT_LEG_NOT_FOUND_MS = 30 * 60 * 1000; // 30 min
  private static readonly CREDIT_LEG_UNREACHABLE_MS = 72 * 60 * 60 * 1000; // 72 h

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly wompiClientFactory: WompiClientFactory,
    private readonly paymentEncryption: PaymentEncryptionService,
    private readonly webhookHandler: WebhookHandlerService,
  ) {}

  /**
   * Every 15 minutes. Cron expression chosen to balance:
   *  - Reasonable latency for the user (worst case ~15min between Wompi
   *    final-status and order fulfilment).
   *  - Low Wompi API pressure (≤ 50 GETs every 15 min per backend instance).
   */
  @Cron('*/15 * * * *')
  async reconcilePendingWompiPayments(): Promise<void> {
    if (process.env.WOMPI_RECONCILIATION_ENABLED === 'false') {
      this.logger.debug('Wompi reconciliation disabled by env flag');
      return;
    }

    if (this.isCircuitBreakerTripped()) {
      this.logger.warn(
        'Wompi reconciliation circuit breaker open — skipping run',
      );
      return;
    }

    try {
      await this.runReconciliationBatch();
    } catch (err) {
      // Top-level safety net: never let an unexpected error crash the
      // scheduler or take down the backend on first run.
      this.logger.error(
        `Wompi reconciliation top-level error: ${err?.message ?? err}`,
        err?.stack,
      );
    }
  }

  private isCircuitBreakerTripped(): boolean {
    if (!this.circuitBreakerOpen) return false;

    const elapsed = Date.now() - (this.circuitBreakerOpenedAt?.getTime() ?? 0);

    if (elapsed >= WompiReconciliationService.CIRCUIT_BREAKER_COOLDOWN_MS) {
      // Cooldown elapsed — reset breaker for next run.
      this.circuitBreakerOpen = false;
      this.circuitBreakerOpenedAt = null;
      this.consecutiveErrors = 0;
      this.logger.log(
        'Wompi reconciliation circuit breaker reset after cooldown',
      );
      return false;
    }

    return true;
  }

  private async runReconciliationBatch(): Promise<void> {
    const now = Date.now();
    const minAgeCutoff = new Date(now - WompiReconciliationService.MIN_AGE_MS);
    const maxAgeCutoff = new Date(now - WompiReconciliationService.MAX_AGE_MS);

    // Cron has no tenant context: use withoutScope() to bypass scope
    // (webhook flow does the exact same thing).
    const stalePayments = await this.prisma.withoutScope().payments.findMany({
      where: {
        created_at: { lt: minAgeCutoff },
        OR: [
          { state: 'pending', created_at: { gt: maxAgeCutoff } },
          {
            state: 'pending',
            gateway_response: { path: [CREDIT_ONLINE_LEG_KEY], equals: true },
          },
          // Never approved, whatever closed it here (void, discard, cancel,
          // refund, cleanup): the customer may still pay it, so a missed
          // webhook must not lose that money. A `failed` leg that staff did not
          // discard and did not expire was rejected by Wompi: asking again only
          // takes a batch slot from payments that can still change. Written as
          // positive matches because a negated JSON path drops rows without it.
          {
            paid_at: null,
            created_at: { gt: maxAgeCutoff },
            gateway_response: { path: [CREDIT_ONLINE_LEG_KEY], equals: true },
            OR: [
              { state: { not: 'failed' } },
              ...[CREDIT_DISCARD_SOURCE, CREDIT_EXPIRED_SOURCE].map((source) => ({
                gateway_response: {
                  path: ['gateway_event', 'source'],
                  equals: source,
                },
              })),
            ],
          },
        ],
        store_payment_method: {
          system_payment_method: { type: 'wompi' },
        },
      },
      include: {
        store_payment_method: {
          include: { system_payment_method: true },
        },
      },
      orderBy: { created_at: 'asc' },
      take: WompiReconciliationService.BATCH_SIZE,
    });

    if (stalePayments.length === 0) {
      this.logger.debug('No stale Wompi payments to reconcile');
      return;
    }

    this.logger.log(`Reconciling ${stalePayments.length} stale Wompi payments`);

    let succeeded = 0;
    let failed = 0;
    let unchanged = 0;

    for (const payment of stalePayments) {
      try {
        const result = await this.reconcileOne(payment);
        if (
          result === 'transitioned' ||
          (await this.expireCreditLegIfDue(payment, result, now))
        ) {
          succeeded++;
        } else unchanged++;
        this.consecutiveErrors = 0; // reset on success
      } catch (err) {
        failed++;
        this.consecutiveErrors++;
        this.logger.warn(
          `Reconcile error for payment ${payment.id}: ${err?.message ?? err}`,
        );

        if (
          this.consecutiveErrors >=
          WompiReconciliationService.CIRCUIT_BREAKER_THRESHOLD
        ) {
          this.circuitBreakerOpen = true;
          this.circuitBreakerOpenedAt = new Date();
          this.logger.error(
            `Wompi reconciliation circuit breaker tripped after ${this.consecutiveErrors} consecutive errors — halting batch`,
          );
          break;
        }
      }
    }

    this.logger.log(
      `Reconciliation done: transitioned=${succeeded} unchanged=${unchanged} failed=${failed}`,
    );
  }

  /**
   * QUI-1287: gives the reserved balance back when the online leg of a credit
   * abono was never paid. A failed lookup only expires it after 72 h.
   */
  private async expireCreditLegIfDue(
    payment: any,
    outcome: ReconcileOutcome,
    now: number,
  ): Promise<boolean> {
    if (payment.state !== 'pending' || !readCreditOnlineLeg(payment)) return false;
    const age = now - new Date(payment.created_at).getTime();
    const limit =
      outcome === 'not_found'
        ? WompiReconciliationService.CREDIT_LEG_NOT_FOUND_MS
        : outcome === 'lookup_failed'
          ? WompiReconciliationService.CREDIT_LEG_UNREACHABLE_MS
          : WompiReconciliationService.MAX_AGE_MS;
    if (age < limit) return false;
    const expired = await this.webhookHandler.expireCreditOnlinePayment(payment);
    if (expired) {
      this.logger.log(
        `Online credit payment ${payment.id} expired (${outcome}); its balance is available again`,
      );
    }
    return expired;
  }

  /**
   * Returns 'transitioned' when the payment moved out of pending; otherwise why
   * it did not (see `ReconcileOutcome`).
   * Throws on transport / decryption errors so the outer loop can count
   * them toward the circuit breaker.
   */
  private async reconcileOne(
    payment: any,
  ): Promise<ReconcileOutcome> {
    const storePaymentMethod = payment.store_payment_method;
    if (!storePaymentMethod?.custom_config) {
      this.logger.debug(
        `Payment ${payment.id}: store_payment_method has no custom_config — skipping`,
      );
      return 'skipped';
    }

    // Decrypt per-tenant Wompi credentials. Same pattern used by
    // WompiWebhookValidatorService — webhook flow has no tenant context
    // either.
    const decrypted = this.paymentEncryption.decryptConfig(
      storePaymentMethod.custom_config as Record<string, any>,
      'wompi',
    );

    if (!decrypted.public_key || !decrypted.private_key) {
      this.logger.debug(
        `Payment ${payment.id}: incomplete Wompi credentials — skipping`,
      );
      return 'skipped';
    }

    const wompiConfig: WompiConfig = {
      public_key: decrypted.public_key,
      private_key: decrypted.private_key,
      events_secret: decrypted.events_secret || '',
      integrity_secret: decrypted.integrity_secret || '',
      environment:
        (decrypted.environment as WompiEnvironment) || WompiEnvironment.SANDBOX,
    };

    const cacheKey = `store-${payment.store_id}`;
    const client = this.wompiClientFactory.getClient(cacheKey, wompiConfig);

    // Lookup priority:
    //  1. gateway_reference  -> /v1/transactions/?reference=<ref>
    //  2. transaction_id     -> /v1/transactions/<id>     (only if it
    //                            looks like a real Wompi id, not the
    //                            legacy `wompi_*` placeholder format)
    let txn: WompiTransactionData | null = null;
    let lookupFailed = false;

    if (payment.gateway_reference) {
      try {
        const response = await client.getTransactionsByReference(
          payment.gateway_reference,
        );
        const txns = response?.data ?? [];
        if (txns.length > 0) {
          txn = txns.reduce((latest: any, candidate: any) => {
            if (!latest) return candidate;
            return new Date(candidate.created_at) > new Date(latest.created_at)
              ? candidate
              : latest;
          }, txns[0]);
        }
      } catch (err) {
        lookupFailed = true;
        this.logger.warn(
          `Reconciliation getTransactionsByReference failed for payment ${payment.id}: ${(err as Error).message}`,
        );
      }
    }

    if (
      !txn &&
      payment.transaction_id &&
      !String(payment.transaction_id).startsWith('wompi_')
    ) {
      try {
        const response = await client.getTransaction(payment.transaction_id);
        if (response?.data) {
          txn = response.data;
        }
      } catch (err) {
        lookupFailed = true;
        this.logger.warn(
          `Reconciliation getTransaction failed for payment ${payment.id}: ${(err as Error).message}`,
        );
      }
    }

    if (!txn) {
      this.logger.debug(
        `Payment ${payment.id}: Wompi has no matching transaction yet`,
      );
      return lookupFailed ? 'lookup_failed' : 'not_found';
    }

    if (txn.status === WompiTransactionStatus.PENDING) {
      this.logger.debug(`Payment ${payment.id}: Wompi still reports PENDING`);
      return 'pending';
    }

    // Reuse the same atomic, idempotent state machine the webhook uses.
    // applyWompiTransaction wraps lookup + CAS update + order transition
    // in a single transaction; running it twice on a final-state txn
    // is a no-op.
    const mappedStatus = await this.webhookHandler.applyWompiTransaction(txn, {
      transaction: txn,
      source: 'wompi-reconciliation-cron',
    });

    if (mappedStatus) {
      this.logger.log(
        `Payment ${payment.id} reconciled: wompi=${txn.status} -> local=${mappedStatus}`,
      );
      return 'transitioned';
    }

    return 'pending';
  }
}
