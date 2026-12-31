import {
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../../../../common/redis/redis.module';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { SubscriptionResolverService } from './subscription-resolver.service';
import { AiTopupService } from './ai-topup.service';
import { AiPoolRatesService } from './ai-pool-rates.service';
import { NotificationFlowPolicyService } from '../../notifications/flows/notification-flow-policy.service';
import {
  AI_POOL_DEFAULT_TIER,
  AI_POOL_PACE_BUCKETS,
  AI_POOL_PACE_BUCKET_MS,
  AI_POOL_TIER_MONTHLY_TOKENS,
  AI_POOL_WINDOW_MS,
  AiPoolLimits,
  AiPoolPeriods,
  AiPoolStatus,
  AiPoolUsage,
  AiPoolWindowStatus,
  aiPoolBlockingWindow,
  aiPoolImageShortMessage,
  aiPoolMayFinishMessage,
  aiPoolPausedMessage,
  aiPoolPeriods,
  aiPoolPlanLeft,
  aiPoolShortWindow,
  aiPoolWarningMessage,
  aiPoolWarningWindow,
  deriveAiPoolLimits,
  evaluateAiPool,
} from '../types/ai-pool';
import {
  AI_POOL_DEFAULT_RATES,
  AiPoolRates,
  AiPoolUse,
  aiPoolUseTokens,
} from '../types/ai-pool-rates';
import {
  AI_POOL_USE_KINDS,
  AiPoolUseDetail,
  aiPoolDay,
  aiPoolWho,
  isMeasuredAiPoolKind,
} from '../types/ai-pool-detail';
import { aiPoolTurnContext } from './ai-pool-turn.context';

/** Extra life of a period counter after its window ends (cleanup only). */
const PERIOD_GRACE_SECONDS = 7 * 24 * 60 * 60;

/** Share of the monthly plan pool that raises the first balance notice (80 %). */
const BALANCE_NOTICE_WARNING_RATIO = 0.8;
/** Balance notices this process already saw claimed, kept in memory. */
const ANNOUNCED_NOTICES_MAX = 1000;
/** How long a store's balance notice read as off is not read again (the flow snapshot lives 60 s). */
const BALANCE_FLOW_OFF_MEMO_MS = 60 * 1000;

/**
 * Atomic dedup + increment of the three windows.
 *
 * KEYS[1] month counter, KEYS[2] week counter, KEYS[3] 5-hour hash,
 * KEYS[4] dedup set, KEYS[5] 5-minute pace bucket (QUI-1473),
 * KEYS[6] breakdown of the month (QUI-1477): what the month counter was spent
 * on, by kind, day and person. Same script, so it always adds up to it.
 * ARGV[1] dedup id, ARGV[2] tokens, ARGV[3] now (ms),
 * ARGV[4] month expire-at (s), ARGV[5] week expire-at (s), ARGV[6] window ms,
 * ARGV[7] dedup expire-at (s), ARGV[8] pace bucket life (ms),
 * ARGV[9] kind, ARGV[10] quantity ('' = count ARGV[11] once), ARGV[11] message
 * id, ARGV[12] day, ARGV[13] person, ARGV[14] '1' when the day counts messages,
 * ARGV[15] mark of the same id paid by a top-up ('' = this charge is the rest
 * of that top-up)
 *
 * The 5-hour hash opens on the first use after the previous one expired: it
 * records `start` and expires exactly five hours later, on every replica.
 */
const CONSUME_LUA = `
  if redis.call('SISMEMBER', KEYS[4], ARGV[1]) == 1 then return 0 end
  if ARGV[15] ~= '' and redis.call('SISMEMBER', KEYS[4], ARGV[15]) == 1 then return 0 end
  redis.call('SADD', KEYS[4], ARGV[1])
  redis.call('EXPIREAT', KEYS[4], ARGV[7])
  local t = tonumber(ARGV[2])
  redis.call('INCRBY', KEYS[1], t)
  redis.call('EXPIREAT', KEYS[1], ARGV[4])
  redis.call('INCRBY', KEYS[2], t)
  redis.call('EXPIREAT', KEYS[2], ARGV[5])
  if redis.call('EXISTS', KEYS[3]) == 0 then
    redis.call('HSET', KEYS[3], 'start', ARGV[3])
    redis.call('PEXPIREAT', KEYS[3], tonumber(ARGV[3]) + tonumber(ARGV[6]))
  end
  redis.call('HINCRBY', KEYS[3], 'tokens', t)
  redis.call('INCRBY', KEYS[5], t)
  redis.call('PEXPIRE', KEYS[5], ARGV[8])
  redis.call('HSETNX', KEYS[6], 'since', ARGV[3])
  redis.call('HINCRBY', KEYS[6], 't:' .. ARGV[9], t)
  redis.call('HINCRBY', KEYS[6], 'd:' .. ARGV[12], t)
  redis.call('HINCRBY', KEYS[6], 'u:' .. ARGV[13], t)
  if ARGV[10] ~= '' then
    redis.call('HINCRBY', KEYS[6], 'q:' .. ARGV[9], ARGV[10])
  elseif redis.call('SADD', KEYS[4], 'n:' .. ARGV[9] .. ':' .. ARGV[11]) == 1 then
    redis.call('HINCRBY', KEYS[6], 'q:' .. ARGV[9], 1)
    if ARGV[14] == '1' then
      redis.call('HINCRBY', KEYS[6], 'm:' .. ARGV[12], 1)
    end
  end
  redis.call('EXPIREAT', KEYS[6], ARGV[4])
  return 1
`;

/**
 * Dedup of a top-up charge: 1 the first time an id is seen, 0 after. ARGV[3]
 * is the same id paid by the plan: a retry that arrives when the plan is
 * already full never charges the top-up too (QUI-1477).
 */
const TOPUP_DEDUP_LUA = `
  if redis.call('SISMEMBER', KEYS[1], ARGV[1]) == 1 then return 0 end
  if redis.call('SISMEMBER', KEYS[1], ARGV[3]) == 1 then return 0 end
  redis.call('SADD', KEYS[1], ARGV[1])
  redis.call('EXPIREAT', KEYS[1], ARGV[2])
  return 1
`;

/** Mark of a charge paid by a top-up, next to the plan ones. */
function topupDedupId(dedupId: string): string {
  return `topup:${dedupId}`;
}

/** Where the tokens of an allowed request are charged (R23). */
export type AiPoolSource = 'plan' | 'topup';

export interface AiPoolDecision {
  allowed: boolean;
  /** `topup` when the plan is full and the paid top-up pays (T7). */
  source: AiPoolSource;
  status: AiPoolStatus | null;
  /** Window that stops the request (only when `allowed` is false). */
  blockedBy: AiPoolWindowStatus | null;
  message: string | null;
  /** Early notice (80 %, or sooner by pace) of a window (R8), when any. */
  warning: string | null;
  /** Live top-up balance, only when `source` is `topup` (review r2 P2-1). */
  topupTokens?: number;
  /** A window is full and this is the message in progress ending (QUI-1473). */
  finishing?: boolean;
}

/** `finishing`: goes on with a message the pool already let in (QUI-1473). */
export interface AiPoolCheckOptions {
  finishing?: boolean;
  /**
   * Images about to be created (QUI-1477): what they spend has to fit in what
   * is left. A message in progress gets no margin for them.
   */
  images?: number;
  /**
   * Seconds of voice already generated that have not sounded yet (QUI-1541):
   * they are charged when they do, but they already count as spent here.
   */
  unheardSeconds?: number;
}

/** The month of the pool with its breakdown, read in one go (QUI-1477). */
export interface AiPoolMonth {
  status: AiPoolStatus;
  tokens: number;
  startsAt: Date;
  /** Raw breakdown hash; empty when nothing was spent since it exists. */
  detail: Record<string, string>;
}

/** Notice of the pool for the person who just got an answer (QUI-1473). */
export interface AiPoolNotice {
  /** Same window, renewal and level = same notice: shown once. */
  key: string;
  message: string;
}

/**
 * The single AI token pool of a store: every AI use of the store (Vex and
 * Vexi in every channel, workflows, AI tools, editors) checks and adds here
 * (odd/tasks/cuotas-ia-planes.md, S1–S3, R19, R22).
 *
 * - `check` is read-only and runs BEFORE any provider call.
 * - `consume` runs AFTER the work, with the real tokens, deduplicated by a
 *   stable id (the same request retried never counts twice).
 * - `assertAvailable` = `check` + the customer-facing 429 (`AI_POOL_001`).
 *
 * Windows: month and week from the store's payment date
 * (`current_period_start`; trial start in a trial), 5 h from the first use.
 *
 * Paid top-up (T7, `AiTopupService`, R18, R23, R28): when a plan window is
 * full and the store has an unexpired top-up with balance, the request goes
 * on and its tokens are charged ONLY to the top-up (`source: 'topup'`): the
 * top-up has no window caps, the plan stays paused until its window renews
 * and then the plan pays again while the top-up stays for its own expiry.
 * The top-up draw is atomic (`FOR UPDATE`, never negative) and only counts
 * paid, unexpired rows. Tokens the top-up cannot cover (it ran out during
 * the call) are added to the plan counters, which are already full, so the
 * next request is paused for real. An image that starts with room in the plan
 * but does not fit is split: the plan fills up and the top-up pays the rest.
 *
 * Soft cap (review r1 P2-1, accepted): `check` reads and `consume` adds
 * after the call; there is no reservation. N requests that pass the gate at
 * the same time can all finish, so the overdraft is bounded by the tokens
 * of the calls in flight. The counters themselves are atomic and
 * deduplicated, and the next request after the overdraft is paused.
 *
 * Message in progress (QUI-1473): inside `runAsAiPoolTurn`, once a check let
 * the message in, a window that fills later does not cut it until some window
 * goes past its cap by `aiPoolOverrunTokens`. A new message always waits.
 *
 * One balance for everything (QUI-1477): images, voice, dictation and
 * classifications go through `consumeUse`, which turns them into tokens.
 *
 * Store id always comes from the server context of the caller (JWT store or
 * the resolved ecommerce domain), never from a request body.
 *
 * Fail-open: when Redis, the subscription resolver or the top-up balance
 * cannot be read the request goes on; the subscription state gate
 * (`canUseAIFeature`) still decides whether the AI is on at all.
 */
@Injectable()
export class AiPoolService {
  private readonly logger = new Logger(AiPoolService.name);
  /**
   * Balance-notice marks this process already found claimed (key → expiry
   * ms): above 80 % every consume would otherwise read the flow and try the
   * Redis SET NX again for a notice that already went out this month.
   */
  private readonly announcedNotices = new Map<string, number>();
  /**
   * Stores whose balance notice was read off (store → expiry ms): above 80 %
   * with the notice off (its default), every consume would otherwise read
   * the flow again.
   */
  private readonly balanceFlowOff = new Map<number, number>();

  constructor(
    private readonly resolver: SubscriptionResolverService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly events: EventEmitter2,
    @Optional() private readonly topups?: AiTopupService,
    @Optional() private readonly flowPolicy?: NotificationFlowPolicyService,
    @Optional() private readonly ratesService?: AiPoolRatesService,
  ) {}

  /** Equivalences in force (QUI-1477). */
  async rates(): Promise<AiPoolRates> {
    return this.ratesService?.get() ?? { ...AI_POOL_DEFAULT_RATES };
  }

  /** Limits + window anchor in force for the store. */
  private async contextFor(
    storeId: number,
  ): Promise<{ limits: AiPoolLimits; anchor: Date | null } | null> {
    const resolved = await this.resolver.resolveSubscription(storeId);
    if (!resolved.found) return null;
    return {
      limits:
        resolved.aiPool ??
        deriveAiPoolLimits(
          AI_POOL_DEFAULT_TIER,
          AI_POOL_TIER_MONTHLY_TOKENS[AI_POOL_DEFAULT_TIER],
        ),
      anchor: resolved.currentPeriodStart ?? null,
    };
  }

  /**
   * Usage of the three windows + level, for the meters. Read-only. `pending`:
   * tokens already committed that are not charged yet.
   */
  async getStatus(
    storeId: number,
    now: Date = new Date(),
    pending = 0,
  ): Promise<AiPoolStatus | null> {
    if (!Number.isInteger(storeId) || storeId <= 0) return null;
    const ctx = await this.contextFor(storeId);
    if (!ctx) return null;
    const periods = aiPoolPeriods(ctx.anchor, now);
    const usage = await this.readUsage(storeId, periods, now);
    if (pending > 0) {
      usage.window = {
        ...usage.window,
        tokens: usage.window.tokens + pending,
      };
      usage.week += pending;
      usage.month += pending;
    }
    return evaluateAiPool(ctx.limits, usage, periods);
  }

  /** The month in force: windows, tokens and what they were spent on. */
  async readMonth(
    storeId: number,
    now: Date = new Date(),
  ): Promise<AiPoolMonth | null> {
    if (!Number.isInteger(storeId) || storeId <= 0) return null;
    const ctx = await this.contextFor(storeId);
    if (!ctx) return null;
    const periods = aiPoolPeriods(ctx.anchor, now);
    const keys = this.keys(storeId, periods);
    const [usage, rows] = await Promise.all([
      this.readUsage(storeId, periods, now),
      // Counter and breakdown in one transaction: they always match.
      this.redis.multi().get(keys.month).hgetall(keys.detail).exec(),
    ]);
    if (!rows || rows.some(([error]) => error)) {
      throw new Error('AI pool month could not be read');
    }
    const tokens = Math.max(0, parseInt(String(rows[0][1] ?? '0'), 10) || 0);
    return {
      status: evaluateAiPool(ctx.limits, { ...usage, month: tokens }, periods),
      tokens,
      startsAt: periods.monthStartsAt,
      detail: (rows[1][1] ?? {}) as Record<string, string>,
    };
  }

  async check(
    storeId: number,
    now: Date = new Date(),
    options: AiPoolCheckOptions = {},
  ): Promise<AiPoolDecision> {
    const open: AiPoolDecision = {
      allowed: true,
      source: 'plan',
      status: null,
      blockedBy: null,
      message: null,
      warning: null,
    };
    if (!Number.isInteger(storeId) || storeId <= 0) return open;
    const turn = aiPoolTurnContext.getStore();
    const admit = () => {
      if (turn?.open) turn.admittedStoreId = storeId;
    };
    try {
      const pending = options.unheardSeconds
        ? aiPoolUseTokens(await this.rates(), 'voice', options.unheardSeconds)
        : 0;
      const status = await this.getStatus(storeId, now, pending);
      if (!status) return open;
      const needed = options.images
        ? aiPoolUseTokens(await this.rates(), 'image', options.images)
        : 0;
      const fullWindow = aiPoolBlockingWindow(status);
      const blockedBy =
        fullWindow ?? (needed > 0 ? aiPoolShortWindow(status, needed) : null);
      if (!blockedBy) {
        admit();
        return { ...open, status, warning: this.warningOf(status, now) };
      }
      // A plan without AI (cap 0, API plan R33) never spends a top-up.
      if (blockedBy.tokens_cap > 0) {
        const topup = await this.topupBalance(storeId, now);
        // The part of the pending voice the plan cannot pay is the top-up's.
        const owed = Math.min(
          pending,
          Math.max(
            0,
            ...status.windows.map((w) => w.tokens_used - w.tokens_cap),
          ),
        );
        if (
          topup.tokens > owed &&
          aiPoolPlanLeft(status) + topup.tokens >= needed
        ) {
          admit();
          return { ...open, source: 'topup', status, topupTokens: topup.tokens };
        }
      }
      const finishing =
        needed === 0 &&
        (options.finishing === true ||
          (turn?.open === true && turn.admittedStoreId === storeId));
      if (finishing && aiPoolMayFinishMessage(status)) {
        return { ...open, status, finishing: true };
      }
      return {
        allowed: false,
        source: 'plan',
        status,
        blockedBy,
        message: fullWindow
          ? aiPoolPausedMessage(blockedBy, now)
          : aiPoolImageShortMessage(blockedBy, needed, now),
        warning: null,
      };
    } catch (err) {
      this.logger.warn(
        `AI pool check failed (fail-open) store=${storeId}: ${(err as Error).message}`,
      );
      admit();
      return open;
    }
  }

  /**
   * What to tell the person when their answer ends: the early notice, or that
   * a window filled and when the AI is back (QUI-1473). `null` = nothing (room
   * left, a top-up pays, a plan without AI, or the pool cannot be read).
   */
  async noticeAfterMessage(
    storeId: number,
    now: Date = new Date(),
  ): Promise<AiPoolNotice | null> {
    const decision = await this.check(storeId, now);
    if (!decision.status || decision.source === 'topup') return null;
    const window = decision.blockedBy ?? aiPoolWarningWindow(decision.status);
    const message = decision.message ?? decision.warning;
    if (!window || !message || window.tokens_cap <= 0) return null;
    return {
      key: `${storeId}:${window.key}:${window.resets_at ?? ''}:${window.level}`,
      message,
    };
  }

  /** Throws `AI_POOL_001` (429) with the customer-facing message (R9). */
  async assertAvailable(
    storeId: number | null | undefined,
    options: AiPoolCheckOptions = {},
  ): Promise<void> {
    if (!storeId) return;
    const decision = await this.check(storeId, new Date(), options);
    if (decision.allowed) return;
    this.logger.warn(
      JSON.stringify({
        event: 'AI_POOL_PAUSED',
        storeId,
        window: decision.blockedBy?.key,
        resets_at: decision.blockedBy?.resets_at,
      }),
    );
    throw new VendixHttpException(
      ErrorCodes.AI_POOL_001,
      decision.message ?? undefined,
      {
        window: decision.blockedBy?.key ?? null,
        resets_at: decision.blockedBy?.resets_at ?? null,
        tokens_used: decision.blockedBy?.tokens_used ?? null,
        tokens_cap: decision.blockedBy?.tokens_cap ?? null,
      },
    );
  }

  /**
   * Charges a delivered use that is not measured in tokens (images, seconds of
   * voice or dictation, classifications) with the equivalence in force right
   * now. Returns the tokens it took. Same rules as `consume` (QUI-1477).
   */
  async consumeUse(
    storeId: number | null | undefined,
    use: AiPoolUse,
    amount: number,
    dedupId: string,
    detail: Partial<AiPoolUseDetail> = {},
    now: Date = new Date(),
  ): Promise<number> {
    const tokens = aiPoolUseTokens(await this.rates(), use, amount);
    const kind = detail.kind ?? AI_POOL_USE_KINDS[use];
    await this.consume(storeId, tokens, dedupId, now, {
      ...detail,
      kind,
      ...(use === 'image' ? { quantity: amount } : {}),
      ...(use === 'voice' || use === 'dictation'
        ? { quantity: Math.round(amount * 1000) }
        : {}),
    });
    return tokens;
  }

  /**
   * Adds the tokens a finished provider call spent. While a plan window is
   * full and a top-up pays, they go to the top-up only (R23). Never throws
   * for Redis errors (the work already happened); a missing id is a bug.
   */
  async consume(
    storeId: number | null | undefined,
    tokens: number,
    dedupId: string,
    now: Date = new Date(),
    detail: AiPoolUseDetail = { kind: 'other' },
  ): Promise<void> {
    if (typeof dedupId !== 'string' || dedupId.trim().length === 0) {
      throw new InternalServerErrorException(
        'AI pool consumption requires a non-empty dedup id.',
      );
    }
    if (!storeId || !Number.isInteger(storeId) || storeId <= 0) return;
    let amount =
      Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : 0;
    if (amount === 0) return;

    try {
      const ctx = await this.contextFor(storeId);
      if (!ctx) return;
      const periods = aiPoolPeriods(ctx.anchor, now);
      const status = evaluateAiPool(
        ctx.limits,
        await this.readUsage(storeId, periods, now),
        periods,
      );
      const blocking = aiPoolBlockingWindow(status);
      // An image is checked against plan + top-up, so it is paid that way:
      // the plan gives what it has left and the top-up the rest.
      const planPays =
        !blocking && detail.kind === 'image'
          ? Math.min(amount, aiPoolPlanLeft(status))
          : 0;
      const topupPays = blocking || planPays > 0 ? amount - planPays : 0;
      let topupMark = topupDedupId(dedupId);
      // A plan without AI (cap 0, R33) never spends a top-up.
      if (topupPays > 0 && (!blocking || blocking.tokens_cap > 0)) {
        // The request was let through by the top-up (or raced the pause):
        // the plan windows stay as they are until they renew.
        const topup = await this.chargeTopup(
          storeId,
          topupPays,
          dedupId,
          periods,
          now,
        );
        if (topup === 'already_charged') return;
        if (topup !== 'no_balance') {
          amount = planPays + topup.unconsumed;
          topupMark = '';
        }
        if (amount === 0) return;
      }
      const keys = this.keys(storeId, periods);
      const applied = await this.redis.eval(
        CONSUME_LUA,
        6,
        keys.month,
        keys.week,
        keys.window,
        keys.dedup,
        this.paceKey(storeId, this.paceBucket(now)),
        keys.detail,
        dedupId,
        amount,
        now.getTime(),
        Math.ceil(periods.monthEndsAt.getTime() / 1000) + PERIOD_GRACE_SECONDS,
        Math.ceil(periods.weekEndsAt.getTime() / 1000) + PERIOD_GRACE_SECONDS,
        AI_POOL_WINDOW_MS,
        Math.ceil(periods.monthEndsAt.getTime() / 1000) + PERIOD_GRACE_SECONDS,
        (AI_POOL_PACE_BUCKETS + 1) * AI_POOL_PACE_BUCKET_MS,
        detail.kind,
        isMeasuredAiPoolKind(detail.kind)
          ? Math.max(0, Math.round(detail.quantity ?? 0))
          : '',
        detail.messageId?.trim() || dedupId,
        aiPoolDay(now),
        aiPoolWho(detail.kind, detail.userId),
        detail.kind === 'chat' || detail.kind === 'storefront' ? '1' : '0',
        topupMark,
      );
      if (Number(applied) === 1) {
        const month = status.windows.find((w) => w.key === 'month');
        if (month) {
          void this.announceBalanceThreshold(
            storeId,
            month,
            amount,
            periods.monthEndsAt,
            now,
          );
        }
      }
    } catch (err) {
      this.logger.warn(
        `AI pool consume failed store=${storeId} id=${dedupId}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Staff notice when the plan's monthly pool crosses 80 % or 100 %: one
   * `ai_pool.threshold_reached` per store, threshold and month (Redis SET NX).
   * Fire-and-forget: it never slows or breaks `consume`.
   */
  private alreadyAnnounced(key: string, now: Date): boolean {
    const expires = this.announcedNotices.get(key);
    if (expires === undefined) return false;
    if (expires > now.getTime()) return true;
    this.announcedNotices.delete(key);
    return false;
  }

  private rememberAnnounced(key: string, expires: number): void {
    if (this.announcedNotices.size >= ANNOUNCED_NOTICES_MAX) this.announcedNotices.clear();
    this.announcedNotices.set(key, expires);
  }

  /** The store's `ai_balance_low` flow is on; an «off» answer is remembered for a minute. */
  private async balanceNoticeOn(storeId: number, now: Date): Promise<boolean> {
    const offUntil = this.balanceFlowOff.get(storeId);
    if (offUntil !== undefined && offUntil > now.getTime()) return false;
    const on = (await this.flowPolicy!.resolveFlow(storeId, 'ai_balance_low')).enabled;
    if (on) {
      this.balanceFlowOff.delete(storeId);
    } else {
      if (this.balanceFlowOff.size >= ANNOUNCED_NOTICES_MAX) this.balanceFlowOff.clear();
      this.balanceFlowOff.set(storeId, now.getTime() + BALANCE_FLOW_OFF_MEMO_MS);
    }
    return on;
  }

  private async announceBalanceThreshold(
    storeId: number,
    month: AiPoolWindowStatus,
    added: number,
    monthEndsAt: Date,
    now: Date,
  ): Promise<void> {
    try {
      if (month.tokens_cap <= 0) return;
      const used = month.tokens_used + added;
      const ratio = used / month.tokens_cap;
      const threshold =
        ratio >= 1 ? 100 : ratio >= BALANCE_NOTICE_WARNING_RATIO ? 80 : 0;
      if (threshold === 0) return;
      const key = `ai:pool:alert:${storeId}:month:${monthEndsAt.getTime()}:${threshold}`;
      if (this.alreadyAnnounced(key, now)) return;
      // While the store keeps the notice off the mark is not spent, so a
      // store that turns it on later this month still gets it, once.
      if (this.flowPolicy && !(await this.balanceNoticeOn(storeId, now))) return;
      const ttl =
        Math.max(Math.ceil((monthEndsAt.getTime() - now.getTime()) / 1000), 0) +
        PERIOD_GRACE_SECONDS;
      const claimed = await this.redis.set(key, '1', 'EX', ttl, 'NX');
      // Claimed now or by another process: either way this month's notice is out.
      this.rememberAnnounced(key, now.getTime() + ttl * 1000);
      if (claimed !== 'OK') return;
      this.events.emit('ai_pool.threshold_reached', {
        store_id: storeId,
        threshold,
        window: 'month',
        tokens_used: used,
        tokens_cap: month.tokens_cap,
        resets_at: monthEndsAt.toISOString(),
      });
    } catch (err) {
      this.logger.warn(
        `AI pool balance notice failed store=${storeId}: ${(err as Error).message}`,
      );
    }
  }

  /** Tokens left in the store's paid, unexpired top-ups (0 when none). */
  private async topupBalance(
    storeId: number,
    now: Date,
  ): Promise<{ tokens: number }> {
    if (!this.topups) return { tokens: 0 };
    const balance = await this.topups.getActiveBalance(storeId, now);
    return { tokens: Math.max(0, balance.tokens) };
  }

  /**
   * Charges a finished call to the top-ups while the plan is full (R23).
   * `unconsumed` = tokens the top-up did not cover, which go to the plan
   * counters; `no_balance` = no top-up to charge; `already_charged` = this
   * dedup id was paid before, by the top-up or by the plan.
   */
  private async chargeTopup(
    storeId: number,
    amount: number,
    dedupId: string,
    periods: AiPoolPeriods,
    now: Date,
  ): Promise<{ unconsumed: number } | 'no_balance' | 'already_charged'> {
    if (!this.topups) return 'no_balance';
    if ((await this.topupBalance(storeId, now)).tokens <= 0) return 'no_balance';
    const fresh = await this.redis.eval(
      TOPUP_DEDUP_LUA,
      1,
      this.keys(storeId, periods).dedup,
      topupDedupId(dedupId),
      Math.ceil(periods.monthEndsAt.getTime() / 1000) + PERIOD_GRACE_SECONDS,
      dedupId,
    );
    if (Number(fresh) !== 1) return 'already_charged';
    const res = await this.topups.consume(storeId, amount, now);
    if (res.unconsumed > 0) {
      this.logger.warn(
        JSON.stringify({
          event: 'AI_POOL_TOPUP_EXHAUSTED',
          storeId,
          consumed: res.consumed,
          unconsumed: res.unconsumed,
        }),
      );
    }
    return { unconsumed: res.unconsumed };
  }

  private warningOf(status: AiPoolStatus, now: Date): string | null {
    const window = aiPoolWarningWindow(status);
    return window ? aiPoolWarningMessage(window, now) : null;
  }

  private paceBucket(now: Date): number {
    return Math.floor(now.getTime() / AI_POOL_PACE_BUCKET_MS);
  }

  private paceKey(storeId: number, bucket: number): string {
    return `ai:pool:${storeId}:p:${bucket}`;
  }

  /** Counter keys are named by the start of their period (payment date). */
  private keys(storeId: number, periods: AiPoolPeriods) {
    const m = periods.monthStartsAt.getTime();
    return {
      month: `ai:pool:${storeId}:m:${m}`,
      week: `ai:pool:${storeId}:w:${periods.weekStartsAt.getTime()}`,
      window: `ai:pool:${storeId}:s`,
      dedup: `ai:pool:dedup:${storeId}:${m}`,
      detail: `ai:pool:${storeId}:d:${m}`,
    };
  }

  private async readUsage(
    storeId: number,
    periods: AiPoolPeriods,
    now: Date,
  ): Promise<AiPoolUsage> {
    const keys = this.keys(storeId, periods);
    const oldest = this.paceBucket(now) - (AI_POOL_PACE_BUCKETS - 1);
    const paceKeys = Array.from({ length: AI_POOL_PACE_BUCKETS }, (_, i) =>
      this.paceKey(storeId, oldest + i),
    );
    const [month, week, window, recent] = await Promise.all([
      this.redis.get(keys.month),
      this.redis.get(keys.week),
      this.redis.hmget(keys.window, 'tokens', 'start'),
      this.redis.mget(paceKeys),
    ]);
    const num = (raw: string | null | undefined): number => {
      const v = raw ? parseInt(raw, 10) : 0;
      return Number.isFinite(v) && v > 0 ? v : 0;
    };
    const start = num(window[1]);
    // The key expires by itself; this guards a read in the same millisecond.
    const open = start > 0 && start + AI_POOL_WINDOW_MS > now.getTime();
    return {
      month: num(month),
      week: num(week),
      window: open
        ? { tokens: num(window[0]), startedAt: new Date(start) }
        : { tokens: 0, startedAt: null },
      pace: {
        tokensPerMinute:
          recent.reduce((sum, raw) => sum + num(raw), 0) /
          ((now.getTime() - oldest * AI_POOL_PACE_BUCKET_MS) / 60_000),
        at: now,
      },
    };
  }
}
