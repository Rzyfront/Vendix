import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../../../../common/redis/redis.module';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { PlatformAlertService } from '../../../../common/platform-alerts/platform-alert.service';
import { AiPoolService } from '../../subscriptions/services/ai-pool.service';
import type { AiPoolWindowKey } from '../../subscriptions/types/ai-pool';
import type { ClassifierUsage } from '../../../../ai-engine/classifier/classifier-client.service';
import {
  IMPORT_CLASSIFIER_APP_KEY,
  IMPORT_CLASSIFIER_ESTIMATE_OVERHEAD_TOKENS,
  IMPORT_CLASSIFIER_GLOBAL_ALERT_RATIO_DEFAULT,
  IMPORT_CLASSIFIER_GLOBAL_MONTHLY_CALLS_DEFAULT,
  IMPORT_CLASSIFIER_QUOTA_METADATA,
} from './import-ai.constants';

/**
 * D1/D3 (plan §8.1–§8.2, u1-02) · The classifier K is charged to the AI pool
 * of the store, like every other AI of the store. The only limit of a store
 * is its pool: there is NO daily cap per store and no plan gate.
 *
 * The classifier calls OpenRouter outside `AIEngineService`, so the engine
 * never charges it; this service is the API the cascade (u2-02, owner of the
 * K charge, once per call) uses:
 *
 * - `check(storeId)` before every call: `AiPoolService.check`. Paused pool →
 *   `allowed: false` and the cascade degrades the table to U («Elige tú»)
 *   without an error. Never throws. The L batches (u4-02/u4-05) use the same
 *   read before each batch.
 * - `charge(storeId, key, usage)` after every call that was sent:
 *   `AiPoolService.consume(storeId, tokens, 'import-run-<id>:k:<rev>:<attempt>:<n>:pool')`.
 *   Every provider call is billed (a retry of the job is a new attempt and a
 *   new entry); a replay of the same id is charged once by the pool. Without
 *   `usage` an estimate (characters / 4 + 50 per request) is charged and
 *   marked `estimated: true`.
 *
 * The monthly platform ceiling of classifier calls (all stores) only ALERTS:
 * it never cuts a call. Its counter lives in Redis under UTC month keys.
 */

export type ImportClassifierQuotaDenial = 'pool_paused' | 'invalid_store';

export interface ImportClassifierQuotaCheck {
  allowed: boolean;
  reason: ImportClassifierQuotaDenial | null;
  /** Who pays when allowed: the plan windows or an active top-up. */
  source: 'plan' | 'topup';
  /** Window that paused the pool (`allowed: false`), else `null`. */
  window: AiPoolWindowKey | null;
  /** When the paused window renews, else `null`. */
  resets_at: string | null;
}

export interface ImportClassifierQuotaLimits {
  /** Classifier calls per UTC month for the whole platform; `null` = no line. */
  monthlyGlobal: number | null;
  alertRatio: number;
}

/** Identity of ONE classifier call inside a run (pool dedup id). */
export interface ImportClassifierCallKey {
  /** `import_runs.public_id`. */
  runPublicId: string;
  /** `import_runs.revision` when the analysis started. */
  revision: number;
  /** Attempt of the analysis job (BullMQ `attemptsMade + 1`). */
  attempt: number;
  /** Ordinal of the call inside that analysis attempt (0, 1, 2…). */
  call: number;
}

export interface ImportClassifierUsageInput {
  /** `ClassifierBatchResult.usage` of the call, when the client returned it. */
  usage?: Pick<ClassifierUsage, 'requests' | 'total_tokens' | 'partial'> | null;
  /** Characters of the payload sent (for the estimate when usage is missing). */
  promptChars: number;
  /** Characters of the answer received, if any. */
  completionChars?: number;
}

export interface ImportClassifierCharge {
  /** Tokens charged to the store pool. */
  tokens: number;
  /** `true` when the provider did not report (all) the usage. */
  estimated: boolean;
}

const MONTH_TTL_SECONDS = 40 * 24 * 60 * 60;
const LIMITS_TTL_MS = 60_000;

/** `YYYY-MM` (UTC). */
export function classifierMonthPeriod(now: Date): string {
  return now.toISOString().slice(0, 7);
}

export function importClassifierGlobalKey(now: Date): string {
  return `import:classifier:global:${classifierMonthPeriod(now)}`;
}

/** One marker per charged call: the platform counter counts it once. */
export function importClassifierSeenKey(dedupId: string): string {
  return `import:classifier:seen:${dedupId}`;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Pool dedup id of one classifier call:
 * `import-run-<public_id>:k:<revision>:<attempt>:<n>:pool` (plan §8.2).
 * Throws on a malformed key: charging without a stable id is a bug.
 */
export function importClassifierPoolDedupId(key: ImportClassifierCallKey): string {
  const id = typeof key?.runPublicId === 'string' ? key.runPublicId.trim() : '';
  if (
    !id ||
    /[\s:]/.test(id) ||
    !isNonNegativeInt(key.revision) ||
    !isNonNegativeInt(key.attempt) ||
    !isNonNegativeInt(key.call)
  ) {
    throw new Error('ImportClassifierQuotaService: invalid classifier call key');
  }
  return `import-run-${id}:k:${key.revision}:${key.attempt}:${key.call}:pool`;
}

/**
 * Tokens of one classifier call. Real usage when the provider reported the
 * total of every request; otherwise the estimate (`⌈chars / 4⌉ + 50` per
 * request), never below the partial total that was reported.
 */
export function importClassifierTokens(
  input: ImportClassifierUsageInput,
): ImportClassifierCharge {
  const usage = input.usage ?? null;
  const total =
    typeof usage?.total_tokens === 'number' && Number.isFinite(usage.total_tokens)
      ? Math.max(0, Math.floor(usage.total_tokens))
      : 0;
  if (usage && total > 0 && !usage.partial) {
    return { tokens: total, estimated: false };
  }
  const chars =
    Math.max(0, Math.floor(Number(input.promptChars) || 0)) +
    Math.max(0, Math.floor(Number(input.completionChars) || 0));
  const requests = Math.max(1, Math.floor(Number(usage?.requests) || 0));
  const perRequest =
    Math.ceil(chars / 4) + IMPORT_CLASSIFIER_ESTIMATE_OVERHEAD_TOKENS;
  return { tokens: Math.max(total, perRequest * requests), estimated: true };
}

/** A cap from metadata: integer > 0, `null` / `<= 0` = no line, else default. */
function capFrom(value: unknown, fallback: number): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return value <= 0 ? null : Math.floor(value);
}

function ratioFrom(value: unknown): number {
  return typeof value === 'number' && value > 0 && value < 1
    ? value
    : IMPORT_CLASSIFIER_GLOBAL_ALERT_RATIO_DEFAULT;
}

/** Limits from the `import_classifier` metadata, defaults where invalid. */
export function importClassifierLimitsFrom(
  metadata: unknown,
): ImportClassifierQuotaLimits {
  const meta =
    metadata && typeof metadata === 'object' && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>)
      : {};
  const keys = IMPORT_CLASSIFIER_QUOTA_METADATA;
  return {
    monthlyGlobal: capFrom(
      meta[keys.monthlyGlobal],
      IMPORT_CLASSIFIER_GLOBAL_MONTHLY_CALLS_DEFAULT,
    ),
    alertRatio: ratioFrom(meta[keys.alertRatio]),
  };
}

/**
 * KEYS: global month counter, seen marker of the call.
 * ARGV: month TTL.
 * Returns the counter after the increment, or -1 on a replayed call.
 */
const COUNT_SCRIPT = `
if redis.call('SET', KEYS[2], '1', 'NX', 'EX', ARGV[1]) then
  local g = redis.call('INCR', KEYS[1])
  redis.call('EXPIRE', KEYS[1], ARGV[1])
  return g
end
return -1
`;

function isStoreId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

@Injectable()
export class ImportClassifierQuotaService {
  private readonly logger = new Logger(ImportClassifierQuotaService.name);
  private limitsCache: {
    value: ImportClassifierQuotaLimits;
    expiresAt: number;
  } | null = null;

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly prisma: GlobalPrismaService,
    private readonly pool: AiPoolService,
    @Optional() private readonly alerts?: PlatformAlertService,
  ) {}

  /** Limits in force (row metadata, cached 60 s). Never throws. */
  async limits(): Promise<ImportClassifierQuotaLimits> {
    const now = Date.now();
    if (this.limitsCache && this.limitsCache.expiresAt > now) {
      return this.limitsCache.value;
    }
    let value: ImportClassifierQuotaLimits;
    try {
      const app = await this.prisma.ai_engine_applications.findUnique({
        where: { key: IMPORT_CLASSIFIER_APP_KEY },
        select: { metadata: true },
      });
      value = importClassifierLimitsFrom(app?.metadata);
    } catch (err) {
      this.logger.warn(
        `IMPORT_CLASSIFIER_LIMITS_UNREADABLE: ${(err as Error)?.message}`,
      );
      value = importClassifierLimitsFrom(null);
    }
    this.limitsCache = { value, expiresAt: now + LIMITS_TTL_MS };
    return value;
  }

  /**
   * Read-only pre-check before an AI call of the importer: the store pool.
   * Never throws and never consumes. Fail-open like the pool itself (and the
   * engine): an unreadable pool lets the call go.
   */
  async check(storeId: number, now = new Date()): Promise<ImportClassifierQuotaCheck> {
    if (!isStoreId(storeId)) {
      return {
        allowed: false,
        reason: 'invalid_store',
        source: 'plan',
        window: null,
        resets_at: null,
      };
    }
    try {
      const decision = await this.pool.check(storeId, now);
      if (decision.allowed) {
        return {
          allowed: true,
          reason: null,
          source: decision.source,
          window: null,
          resets_at: null,
        };
      }
      return {
        allowed: false,
        reason: 'pool_paused',
        source: 'plan',
        window: decision.blockedBy?.key ?? null,
        resets_at: decision.blockedBy?.resets_at ?? null,
      };
    } catch (err) {
      this.logger.warn(
        `IMPORT_AI_POOL_CHECK_FAILED (fail-open) store=${storeId}: ${(err as Error)?.message}`,
      );
      return { allowed: true, reason: null, source: 'plan', window: null, resets_at: null };
    }
  }

  /**
   * Charges ONE classifier call that was sent to the provider (answered or
   * not: the provider bills it) to the store pool. Idempotent per call key:
   * the pool dedups the id, so replaying the same call charges nothing more;
   * a new attempt of the job is a new key and is charged. Also counts the
   * call against the monthly platform line (alert only). Pool or Redis
   * failures are logged by the pool and swallowed: the call already happened.
   */
  async charge(
    storeId: number,
    key: ImportClassifierCallKey,
    input: ImportClassifierUsageInput,
    now = new Date(),
  ): Promise<ImportClassifierCharge> {
    const dedupId = importClassifierPoolDedupId(key);
    const charge = importClassifierTokens(input);
    if (!isStoreId(storeId)) {
      this.logger.warn(`IMPORT_CLASSIFIER_CHARGE_BAD_STORE store=${String(storeId)}`);
      return { tokens: 0, estimated: charge.estimated };
    }
    try {
      await this.pool.consume(storeId, charge.tokens, dedupId, now);
    } catch (err) {
      this.logger.warn(
        `IMPORT_CLASSIFIER_POOL_CONSUME_FAILED store=${storeId}: ${(err as Error)?.message}`,
      );
    }
    if (charge.estimated) {
      this.logger.log(
        `IMPORT_CLASSIFIER_USAGE_ESTIMATED store=${storeId} tokens=${charge.tokens}`,
      );
    }
    await this.countPlatformCall(dedupId, now);
    return charge;
  }

  /** Monthly platform line: counts once per call, alerts on crossing. Never throws. */
  private async countPlatformCall(dedupId: string, now: Date): Promise<void> {
    let after: number;
    try {
      const result = await this.redis.eval(
        COUNT_SCRIPT,
        2,
        importClassifierGlobalKey(now),
        importClassifierSeenKey(dedupId),
        String(MONTH_TTL_SECONDS),
      );
      after = Number(result);
    } catch (err) {
      this.logger.warn(
        `IMPORT_CLASSIFIER_GLOBAL_COUNT_FAILED: ${(err as Error)?.message}`,
      );
      return;
    }
    if (!Number.isFinite(after) || after < 0) return; // replayed call
    this.observeCrossings(now, after, await this.limits());
  }

  /** Logs / alerts exactly once per month: when the counter crosses a line. */
  private observeCrossings(
    now: Date,
    after: number,
    limits: ImportClassifierQuotaLimits,
  ): void {
    const crossed = (line: number) => after >= line && after - 1 < line;
    const cap = limits.monthlyGlobal;
    if (cap === null) return;
    const month = classifierMonthPeriod(now);
    if (crossed(cap)) {
      this.raise(
        'critical',
        'IMPORT_CLASSIFIER_GLOBAL_CEILING_REACHED',
        month,
        after,
        cap,
        'El clasificador del importador llegó al techo mensual de la plataforma',
        'Las importaciones siguen usando el clasificador (no se corta): cada llamada se cobra al saldo de IA de la tienda. Revisa el gasto de la cuenta de la plataforma o sube el techo.',
      );
    } else if (crossed(Math.ceil(cap * limits.alertRatio))) {
      this.raise(
        'warning',
        'IMPORT_CLASSIFIER_GLOBAL_CEILING_NEAR',
        month,
        after,
        cap,
        'El clasificador del importador se acerca al techo mensual de la plataforma',
        'Es solo un aviso: al llegar al techo el clasificador sigue funcionando.',
      );
    }
  }

  private raise(
    severity: 'warning' | 'critical',
    errorType: string,
    month: string,
    used: number,
    cap: number,
    title: string,
    message: string,
  ): void {
    const line = `${errorType} month=${month} used=${used} cap=${cap}`;
    if (severity === 'critical') this.logger.error(line);
    else this.logger.warn(line);
    try {
      this.alerts?.capture({
        source: 'ai_cost',
        process: `aplicación ${IMPORT_CLASSIFIER_APP_KEY}`,
        errorType,
        severity,
        title,
        message,
        details: { month, used, cap },
        groupKey: ['ai_cost', errorType, month].join('|'),
      });
    } catch {
      // capture() never throws; defensive only.
    }
  }
}
