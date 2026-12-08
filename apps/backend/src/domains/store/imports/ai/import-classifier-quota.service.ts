import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../../../../common/redis/redis.module';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { PlatformAlertService } from '../../../../common/platform-alerts/platform-alert.service';
import { IMPORT_CLASSIFIER_DAILY_CALLS_PER_STORE_DEFAULT } from '../contracts/import-decisions';
import {
  IMPORT_CLASSIFIER_APP_KEY,
  IMPORT_CLASSIFIER_GLOBAL_ALERT_RATIO_DEFAULT,
  IMPORT_CLASSIFIER_GLOBAL_MONTHLY_CALLS_DEFAULT,
  IMPORT_CLASSIFIER_QUOTA_METADATA,
} from './import-ai.constants';

/**
 * Q1 = B · Caps of the importer classifier (K level), paid by Vendix and
 * never charged to the plan: a daily cap per store and a monthly platform
 * ceiling that alerts when it gets close. Pattern `vendix-redis-quota`:
 * UTC period keys, read-only check before the call, idempotent consumption
 * (Lua + request-id dedup) only after a successful call.
 *
 * At either cap `check()` answers `allowed: false` and the caller degrades to
 * U (the user decides) without an error: the import is never blocked.
 */

export type ImportClassifierQuotaDenial =
  | 'store_daily_cap'
  | 'global_monthly_cap'
  | 'quota_unavailable';

export interface ImportClassifierQuotaCounter {
  used: number;
  /** `null` = unlimited. */
  cap: number | null;
}

export interface ImportClassifierQuotaCheck {
  allowed: boolean;
  reason: ImportClassifierQuotaDenial | null;
  store: ImportClassifierQuotaCounter;
  global: ImportClassifierQuotaCounter;
}

export interface ImportClassifierQuotaLimits {
  dailyPerStore: number | null;
  monthlyGlobal: number | null;
  alertRatio: number;
}

export interface ImportClassifierRecordOptions {
  /** Positive integer; fractional values are floored. Default 1. */
  units?: number;
  now?: Date;
}

const DAY_TTL_SECONDS = 48 * 60 * 60;
const MONTH_TTL_SECONDS = 40 * 24 * 60 * 60;
const LIMITS_TTL_MS = 60_000;

/** `YYYY-MM-DD` (UTC). */
export function classifierDayPeriod(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** `YYYY-MM` (UTC). */
export function classifierMonthPeriod(now: Date): string {
  return now.toISOString().slice(0, 7);
}

export function importClassifierStoreKey(storeId: number, now: Date): string {
  return `import:classifier:${storeId}:${classifierDayPeriod(now)}`;
}

export function importClassifierGlobalKey(now: Date): string {
  return `import:classifier:global:${classifierMonthPeriod(now)}`;
}

export function importClassifierDedupKey(storeId: number, now: Date): string {
  return `import:classifier:dedup:${storeId}:${classifierDayPeriod(now)}`;
}

/** A cap from metadata: integer > 0, `null` / `<= 0` = unlimited, else default. */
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
    dailyPerStore: capFrom(
      meta[keys.dailyPerStore],
      IMPORT_CLASSIFIER_DAILY_CALLS_PER_STORE_DEFAULT,
    ),
    monthlyGlobal: capFrom(
      meta[keys.monthlyGlobal],
      IMPORT_CLASSIFIER_GLOBAL_MONTHLY_CALLS_DEFAULT,
    ),
    alertRatio: ratioFrom(meta[keys.alertRatio]),
  };
}

/**
 * KEYS: store counter, global counter, dedup set.
 * ARGV: request id, units, day TTL, month TTL.
 * Returns `{store, global}` after the increment, or `{-1, -1}` on a replay.
 */
const CONSUME_SCRIPT = `
if redis.call('SISMEMBER', KEYS[3], ARGV[1]) == 1 then return {-1, -1} end
redis.call('SADD', KEYS[3], ARGV[1])
redis.call('EXPIRE', KEYS[3], ARGV[3])
local s = redis.call('INCRBY', KEYS[1], ARGV[2])
redis.call('EXPIRE', KEYS[1], ARGV[3])
local g = redis.call('INCRBY', KEYS[2], ARGV[2])
redis.call('EXPIRE', KEYS[2], ARGV[4])
return {s, g}
`;

function isStoreId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function countOf(raw: string | null | undefined): number {
  const n = Number(raw ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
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
   * Read-only pre-check before a classifier call. Never throws and never
   * increments. Fails closed (`quota_unavailable`): without Redis the caller
   * degrades to U instead of spending without a cap.
   */
  async check(
    storeId: number,
    now = new Date(),
  ): Promise<ImportClassifierQuotaCheck> {
    const limits = await this.limits();
    const empty: ImportClassifierQuotaCheck = {
      allowed: false,
      reason: 'quota_unavailable',
      store: { used: 0, cap: limits.dailyPerStore },
      global: { used: 0, cap: limits.monthlyGlobal },
    };
    if (!isStoreId(storeId)) return empty;

    let storeUsed: number;
    let globalUsed: number;
    try {
      const [storeRaw, globalRaw] = await this.redis.mget(
        importClassifierStoreKey(storeId, now),
        importClassifierGlobalKey(now),
      );
      storeUsed = countOf(storeRaw);
      globalUsed = countOf(globalRaw);
    } catch (err) {
      this.logger.warn(
        `IMPORT_CLASSIFIER_QUOTA_UNAVAILABLE store=${storeId}: ${(err as Error)?.message}`,
      );
      return empty;
    }

    const store = { used: storeUsed, cap: limits.dailyPerStore };
    const global = { used: globalUsed, cap: limits.monthlyGlobal };
    const reason: ImportClassifierQuotaDenial | null =
      global.cap !== null && global.used >= global.cap
        ? 'global_monthly_cap'
        : store.cap !== null && store.used >= store.cap
          ? 'store_daily_cap'
          : null;
    return { allowed: reason === null, reason, store, global };
  }

  /**
   * Counts a SUCCESSFUL classifier call against both counters, once per
   * `requestId` (a replay of the same id counts nothing). Redis failures are
   * logged and swallowed: the call already happened. A missing `requestId`
   * is a programming error and throws.
   */
  async recordSuccess(
    storeId: number,
    requestId: string,
    options: ImportClassifierRecordOptions = {},
  ): Promise<void> {
    if (typeof requestId !== 'string' || requestId.trim() === '') {
      throw new Error(
        'ImportClassifierQuotaService.recordSuccess requires a requestId',
      );
    }
    if (!isStoreId(storeId)) {
      this.logger.warn(
        `IMPORT_CLASSIFIER_QUOTA_BAD_STORE store=${String(storeId)}`,
      );
      return;
    }
    const units = Math.floor(options.units ?? 1);
    if (!Number.isFinite(units) || units < 1) return;
    const now = options.now ?? new Date();

    let result: unknown;
    try {
      result = await this.redis.eval(
        CONSUME_SCRIPT,
        3,
        importClassifierStoreKey(storeId, now),
        importClassifierGlobalKey(now),
        importClassifierDedupKey(storeId, now),
        requestId,
        String(units),
        String(DAY_TTL_SECONDS),
        String(MONTH_TTL_SECONDS),
      );
    } catch (err) {
      this.logger.warn(
        `IMPORT_CLASSIFIER_QUOTA_CONSUME_FAILED store=${storeId}: ${(err as Error)?.message}`,
      );
      return;
    }
    if (!Array.isArray(result) || result.length < 2) return;
    const storeAfter = Number(result[0]);
    const globalAfter = Number(result[1]);
    if (storeAfter < 0 || globalAfter < 0) return; // replayed request id

    const limits = await this.limits();
    this.observeCrossings(storeId, now, units, storeAfter, globalAfter, limits);
  }

  /** Logs / alerts exactly once per period: when a counter crosses a line. */
  private observeCrossings(
    storeId: number,
    now: Date,
    units: number,
    storeAfter: number,
    globalAfter: number,
    limits: ImportClassifierQuotaLimits,
  ): void {
    const crossed = (after: number, line: number) =>
      after >= line && after - units < line;

    if (
      limits.dailyPerStore !== null &&
      crossed(storeAfter, limits.dailyPerStore)
    ) {
      this.logger.log(
        `IMPORT_CLASSIFIER_STORE_DAILY_CAP_REACHED store=${storeId} used=${storeAfter} cap=${limits.dailyPerStore}`,
      );
    }

    const cap = limits.monthlyGlobal;
    if (cap === null) return;
    const month = classifierMonthPeriod(now);
    if (crossed(globalAfter, cap)) {
      this.raise(
        'critical',
        'IMPORT_CLASSIFIER_GLOBAL_CEILING_REACHED',
        month,
        globalAfter,
        cap,
        'El clasificador del importador llegó al techo mensual de la plataforma',
        'Las importaciones siguen funcionando, pero sin clasificador: cada tienda decide a mano hasta el próximo mes o hasta subir el techo.',
      );
    } else if (crossed(globalAfter, Math.ceil(cap * limits.alertRatio))) {
      this.raise(
        'warning',
        'IMPORT_CLASSIFIER_GLOBAL_CEILING_NEAR',
        month,
        globalAfter,
        cap,
        'El clasificador del importador se acerca al techo mensual de la plataforma',
        'Al llegar al techo, las importaciones seguirán sin clasificador (decisión manual).',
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
