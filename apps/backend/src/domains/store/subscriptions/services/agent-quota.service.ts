import {
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import Redis from 'ioredis';
import { store_subscription_state_enum } from '@prisma/client';
import { REDIS_CLIENT } from '../../../../common/redis/redis.module';
import { NotificationFlowPolicyService } from '../../notifications/flows/notification-flow-policy.service';
import {
  AI_AGENT_LABELS,
  AIEntitlement,
  legacyFlagsToAIEntitlements,
} from '../types/ai-capabilities';
import { minCapValue } from './ai-entitlements.logic';
import { SubscriptionResolverService } from './subscription-resolver.service';
import { AIEntitlementsResolverService } from './ai-entitlements-resolver.service';
import { aiEntitlementsMode } from './ai-entitlements-mode';

/** The two agents with voice readout entries (T14 / QUI-1297). */
export const QUOTA_AGENT_KEYS = ['vex', 'vexi'] as const;
export type QuotaAgentKey = (typeof QUOTA_AGENT_KEYS)[number];

export function isQuotaAgentKey(value: unknown): value is QuotaAgentKey {
  return value === 'vex' || value === 'vexi';
}

/** Exact notice when the store's monthly voice readout runs out (§3.7 / QUI-1297). */
export const VOICE_QUOTA_EXHAUSTED_MESSAGE =
  'Se acabó la lectura en voz de este mes';

export function voiceNotInPlanMessage(agent: QuotaAgentKey): string {
  return `Tu plan no incluye la lectura en voz de ${AI_AGENT_LABELS[agent]}.`;
}

export const VOICE_WARNING_THRESHOLD_RATIO = 0.8;

/**
 * Whether an agent may read its answer aloud right now against the store's
 * SINGLE shared monthly voice pool (Vex + Vexi + KDS).
 *
 * - `ok`: speak; `used`/`cap` in seconds (`cap: null` = no limit).
 * - `disabled`: the plan does not include this agent's voice.
 * - `exhausted`: the monthly seconds ran out — Vex and Vexi answer in text
 *   with `VOICE_QUOTA_EXHAUSTED_MESSAGE` and the KDS keeps operating.
 * - `unavailable`: the decision could not be computed (database or Redis
 *   down). Callers fail open, as before T14.
 */
export interface AgentVoiceDecision {
  status: 'ok' | 'disabled' | 'exhausted' | 'unavailable';
  cap: number | null;
  used: number;
}

/** Read-only summary of the store's single monthly voice pool (QUI-1297). */
export interface StoreVoiceUsage {
  enabled: boolean;
  used_seconds: number;
  cap_seconds: number | null;
  remaining_seconds: number | null;
}

export type AgentUsageMeterKind = 'messages' | 'tokens' | 'voice_seconds';

export interface AgentUsageMeter {
  capability_key: string;
  kind: AgentUsageMeterKind;
  label: string;
  unit: 'messages' | 'tokens' | 'seconds';
  period: 'daily' | 'monthly';
  used: number;
  /** `null` = no limit. */
  cap: number | null;
  enabled: boolean;
}

export interface AgentUsageView {
  enabled: boolean;
  meters: AgentUsageMeter[];
}

export type AgentUsage = Record<QuotaAgentKey, AgentUsageView>;

type AgentCounter = 'voice_ms';

function agentCounterKey(
  storeId: number,
  agent: QuotaAgentKey,
  counter: AgentCounter,
  periodKey: string,
): string {
  return `ai:quota:${storeId}:agent:${agent}:${counter}:${periodKey}`;
}

function voiceAlertKey(storeId: number, periodKey: string): string {
  return `ai:quota:voice:alert:${storeId}:${periodKey}:80`;
}

function msToSeconds(ms: number): number {
  return Math.floor(ms / 1000);
}

/** Same Lua as `SubscriptionAccessService.consumeQuotaLua`: dedup + INCRBY. */
const CONSUME_LUA = `
  if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 1 then return 0 end
  redis.call('SADD', KEYS[2], ARGV[1])
  redis.call('EXPIRE', KEYS[2], ARGV[3])
  local v = redis.call('INCRBY', KEYS[1], ARGV[2])
  redis.call('EXPIRE', KEYS[1], ARGV[3])
  return v
`;

const MONTHLY_TTL_SECONDS = 40 * 24 * 60 * 60;
const ANNOUNCED_NOTICES_MAX = 500;
const FLOW_OFF_MEMO_MS = 60_000;
/** Flow of the 80 % voice warning (QUI-1297), on without any store override. */
export const VOICE_WARNING_FLOW_KEY = 'ai_voice_quota_low';

export interface EffectiveAIEntitlements {
  found: boolean;
  hasPlan: boolean;
  rows: AIEntitlement[];
  /**
   * Subscription state of the record, when there is one: the gate blocks by
   * state before it looks at the rows (`subscriptionStateToGateMode`).
   */
  state?: store_subscription_state_enum;
}

/**
 * Rows the gate decides with. `enforce`: the table rows only, and none when
 * they could not be read (fail-closed). `shadow`: the legacy JSON translated by
 * the catalog, except the voice row, which is AND-ed with the per-agent row
 * (it can only restrict) and always takes the table cap, NULL included.
 */
function combineEffectiveRows(
  legacyFeatures: unknown,
  tableRows: AIEntitlement[] | null,
): AIEntitlement[] {
  if (aiEntitlementsMode() === 'enforce') return tableRows ?? [];
  const legacyRows = legacyFlagsToAIEntitlements(legacyFeatures);
  if (!tableRows) return legacyRows;
  return legacyRows.map((row) => {
    if (row.capability_key !== 'voice_readout') return row;
    const perAgent = tableRows.find(
      (n) =>
        n.agent_key === row.agent_key && n.capability_key === row.capability_key,
    );
    if (!perAgent) return row;
    return {
      ...row,
      enabled: row.enabled && perAgent.enabled,
      cap_value: perAgent.cap_value,
    };
  });
}

/**
 * Single shared voice cap of the store across `vex` and `vexi` (QUI-1297).
 * Both rows normally hold the exact same cap; if they ever diverge, the
 * stricter non-null cap of enabled rows wins so a store cannot double-spend.
 */
function resolveSharedVoiceCap(
  rows: readonly AIEntitlement[],
  preferredRow?: AIEntitlement,
): number | null {
  const voiceRows = rows.filter(
    (r) =>
      r.capability_key === 'voice_readout' &&
      isQuotaAgentKey(r.agent_key) &&
      r.enabled &&
      r.cap_value !== 0,
  );
  let shared: number | null = null;
  for (const r of voiceRows) {
    shared = minCapValue(shared, r.cap_value);
  }
  return shared ?? preferredRow?.cap_value ?? null;
}

/**
 * T14 / QUI-1297 — monthly AI voice quota, shared as ONE pool per store across
 * Vex, Vexi and the kitchen display (KDS).
 *
 * Reads the sum of both existing Redis counters (`vex` + `vexi`) so nothing
 * already consumed in the current month is lost, compares against one shared
 * monthly cap, and emits `agent_voice.threshold_reached` once per month when
 * the store reaches 80 % of its cap.
 */
@Injectable()
export class AgentQuotaService {
  private readonly logger = new Logger(AgentQuotaService.name);
  private readonly announcedNotices = new Map<string, number>();
  private readonly flowOffMemo = new Map<number, number>();

  constructor(
    private readonly resolver: SubscriptionResolverService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Optional()
    private readonly entitlementsResolver?: AIEntitlementsResolverService,
    @Optional()
    private readonly events?: EventEmitter2,
    @Optional()
    private readonly flowPolicy?: NotificationFlowPolicyService,
  ) {}

  async checkAgentVoice(
    storeId: number,
    agent: QuotaAgentKey,
  ): Promise<AgentVoiceDecision> {
    try {
      const effective = await this.effectiveRows(storeId);
      const row = effective?.find(
        (r) => r.agent_key === agent && r.capability_key === 'voice_readout',
      );
      const used = await this.readStoreVoiceUsedSeconds(
        storeId,
        this.periodKey('monthly'),
      );
      // A cap of 0 is "nothing" in the plan, not a month already spent.
      if (!row || !row.enabled || row.cap_value === 0) {
        return { status: 'disabled', cap: row?.cap_value ?? null, used };
      }
      const cap = resolveSharedVoiceCap(effective ?? [], row);
      if (cap !== null && used >= cap) {
        return { status: 'exhausted', cap, used };
      }
      return { status: 'ok', cap, used };
    } catch (err) {
      this.logger.warn(
        `checkAgentVoice failed for store=${storeId} agent=${agent}: ${(err as Error).message}`,
      );
      return { status: 'unavailable', cap: null, used: 0 };
    }
  }

  /** Adds generated audio (milliseconds) to the store's monthly voice pool. */
  async consumeAgentVoice(
    storeId: number,
    agent: QuotaAgentKey,
    milliseconds: number,
    requestId: string,
  ): Promise<void> {
    const incremented = await this.consume(
      storeId,
      agent,
      'voice_ms',
      milliseconds,
      requestId,
    );
    if (incremented && this.events) {
      void this.maybeAnnounceVoiceWarning(storeId, this.periodKey('monthly'));
    }
  }

  /**
   * Read-only summary of the store's single monthly voice pool (used, cap,
   * remaining, all in seconds; UI formats in minutes). `null` without a sub.
   */
  async getStoreVoiceUsage(storeId: number): Promise<StoreVoiceUsage | null> {
    const effective = await this.effectiveRows(storeId);
    if (!effective) return null;

    const voiceRows = effective.filter(
      (r) => r.capability_key === 'voice_readout' && isQuotaAgentKey(r.agent_key),
    );
    const enabled = voiceRows.some((r) => r.enabled && r.cap_value !== 0);
    const cap_seconds = enabled ? resolveSharedVoiceCap(effective) : 0;
    const used_seconds = await this.readStoreVoiceUsedSeconds(
      storeId,
      this.periodKey('monthly'),
    );
    const remaining_seconds =
      cap_seconds === null ? null : Math.max(0, cap_seconds - used_seconds);

    return {
      enabled,
      used_seconds,
      cap_seconds: enabled ? cap_seconds : 0,
      remaining_seconds,
    };
  }

  /**
   * Store's shared monthly voice readout usage for the agent settings screens
   * (N7 / QUI-1297). Both agents report the single store pool so the owner
   * sees one truthful total and remaining balance. `null` without subscription.
   */
  async getAgentUsage(storeId: number): Promise<AgentUsage | null> {
    const effective = await this.effectiveRows(storeId);
    if (!effective) return null;

    const usedSeconds = await this.readStoreVoiceUsedSeconds(
      storeId,
      this.periodKey('monthly'),
    );
    const sharedCap = resolveSharedVoiceCap(effective);

    const usage = {} as AgentUsage;
    for (const agent of QUOTA_AGENT_KEYS) {
      const voiceRow = effective.find(
        (r) => r.agent_key === agent && r.capability_key === 'voice_readout',
      );
      const voiceEnabled = voiceRow?.enabled === true && voiceRow.cap_value !== 0;
      const meters: AgentUsageMeter[] = [
        {
          capability_key: `${agent}.voice_readout`,
          kind: 'voice_seconds',
          label: 'Lectura en voz',
          unit: 'seconds',
          period: 'monthly',
          used: usedSeconds,
          cap: voiceEnabled ? sharedCap : (voiceRow?.cap_value ?? null),
          enabled: voiceEnabled,
        },
      ];
      const agentRow = effective.find(
        (r) => r.agent_key === agent && r.capability_key === 'agent',
      );
      usage[agent] = { enabled: agentRow?.enabled === true, meters };
    }
    return usage;
  }

  /**
   * T19 — the entitlement rows the gate decides with right now, so "why is it
   * off" never contradicts what actually happens (see class doc).
   */
  async resolveEffectiveEntitlements(
    storeId: number,
  ): Promise<EffectiveAIEntitlements> {
    const resolved = await this.resolver.resolveSubscription(storeId);
    if (!resolved.found) return { found: false, hasPlan: false, rows: [] };

    let table: { found: boolean; planId: number | null; rows: AIEntitlement[] } | null =
      null;
    if (this.entitlementsResolver) {
      try {
        table = await this.entitlementsResolver.resolveForStore(storeId);
      } catch (err) {
        this.logger.warn(
          `AI entitlements read failed for store=${storeId}: ${(err as Error).message}`,
        );
      }
    }
    const rows = combineEffectiveRows(
      resolved.features ?? {},
      table?.found ? table.rows : null,
    );
    const hasPlan =
      aiEntitlementsMode() === 'enforce'
        ? table?.found === true && table.planId !== null
        : true;
    return { found: true, hasPlan, rows, state: resolved.state };
  }

  /** The rows the gate decides with; `null` without a subscription record. */
  private async effectiveRows(
    storeId: number,
  ): Promise<AIEntitlement[] | null> {
    const effective = await this.resolveEffectiveEntitlements(storeId);
    return effective.found ? effective.rows : null;
  }

  /**
   * Sums BOTH existing Redis voice keys (`vex` + `vexi`) for the current UTC
   * month so nothing consumed before or across agents is ever dropped.
   */
  private async readStoreVoiceUsedSeconds(
    storeId: number,
    periodKey: string,
  ): Promise<number> {
    const [vexMs, vexiMs] = await Promise.all([
      this.readCounter(agentCounterKey(storeId, 'vex', 'voice_ms', periodKey)),
      this.readCounter(agentCounterKey(storeId, 'vexi', 'voice_ms', periodKey)),
    ]);
    return msToSeconds(vexMs + vexiMs);
  }

  /**
   * Emits `agent_voice.threshold_reached` ONCE per store and calendar month
   * when shared voice consumption reaches 80 % of the monthly cap (QUI-1297).
   * Fire-and-forget: never throws or slows playback.
   */
  private async maybeAnnounceVoiceWarning(
    storeId: number,
    periodKey: string,
  ): Promise<void> {
    try {
      const key = voiceAlertKey(storeId, periodKey);
      const nowMs = Date.now();
      const memoExpiry = this.announcedNotices.get(key);
      if (memoExpiry !== undefined && memoExpiry > nowMs) return;

      const effective = await this.effectiveRows(storeId);
      if (!effective) return;
      const cap = resolveSharedVoiceCap(effective);
      if (cap === null || cap <= 0) return;

      const used = await this.readStoreVoiceUsedSeconds(storeId, periodKey);
      if (used / cap < VOICE_WARNING_THRESHOLD_RATIO) return;

      if (this.flowPolicy && !(await this.voiceWarningFlowEnabled(storeId, nowMs))) {
        return;
      }

      const claimed = await this.redis.set(
        key,
        '1',
        'EX',
        MONTHLY_TTL_SECONDS,
        'NX',
      );
      if (this.announcedNotices.size >= ANNOUNCED_NOTICES_MAX) {
        this.announcedNotices.clear();
      }
      this.announcedNotices.set(key, nowMs + MONTHLY_TTL_SECONDS * 1000);
      if (claimed !== 'OK') return;

      this.events?.emit('agent_voice.threshold_reached', {
        store_id: storeId,
        threshold: 80 as const,
        used_seconds: used,
        cap_seconds: cap,
        period: periodKey,
      });
    } catch (err) {
      this.logger.warn(
        `Voice threshold alert failed store=${storeId}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * The voice warning has its own flow (`ai_voice_quota_low`), on by default:
   * the AI balance flow starts off and would leave the owner without notice.
   */
  private async voiceWarningFlowEnabled(
    storeId: number,
    nowMs: number,
  ): Promise<boolean> {
    const offUntil = this.flowOffMemo.get(storeId);
    if (offUntil !== undefined && offUntil > nowMs) return false;
    const on = (
      await this.flowPolicy!.resolveFlow(storeId, VOICE_WARNING_FLOW_KEY)
    ).enabled;
    if (on) {
      this.flowOffMemo.delete(storeId);
    } else {
      if (this.flowOffMemo.size >= ANNOUNCED_NOTICES_MAX) {
        this.flowOffMemo.clear();
      }
      this.flowOffMemo.set(storeId, nowMs + FLOW_OFF_MEMO_MS);
    }
    return on;
  }

  private async consume(
    storeId: number,
    agent: QuotaAgentKey,
    counter: AgentCounter,
    units: number,
    requestId: string,
  ): Promise<boolean> {
    if (typeof requestId !== 'string' || requestId.trim().length === 0) {
      throw new InternalServerErrorException(
        'Agent quota consumption requires a non-empty requestId for atomic dedup.',
      );
    }
    if (!Number.isInteger(storeId) || storeId <= 0) return false;
    if (!isQuotaAgentKey(agent)) return false;
    if (!Number.isFinite(units) || units <= 0) return false;

    const periodKey = this.periodKey('monthly');
    const key = agentCounterKey(storeId, agent, counter, periodKey);
    const dedupKey = key.replace('ai:quota:', 'ai:quota:dedup:');
    try {
      const result = await this.redis.eval(
        CONSUME_LUA,
        2,
        key,
        dedupKey,
        requestId,
        Math.floor(units),
        MONTHLY_TTL_SECONDS,
      );
      return Number(result) > 0;
    } catch (err) {
      // Observational counter: a Redis failure must not break the turn.
      this.logger.warn(
        `Agent quota consume failed for store=${storeId} agent=${agent} counter=${counter}: ${(err as Error).message}`,
      );
      return false;
    }
  }

  private async readCounter(key: string): Promise<number> {
    try {
      const raw = await this.redis.get(key);
      const value = raw ? parseInt(raw, 10) : 0;
      return Number.isFinite(value) && value > 0 ? value : 0;
    } catch {
      return 0;
    }
  }

  /** UTC period key, identical to the gate's (`YYYYMM` / `YYYYMMDD`). */
  private periodKey(period: 'daily' | 'monthly'): string {
    const now = new Date();
    const y = now.getUTCFullYear();
    const m = String(now.getUTCMonth() + 1).padStart(2, '0');
    if (period === 'monthly') return `${y}${m}`;
    return `${y}${m}${String(now.getUTCDate()).padStart(2, '0')}`;
  }
}
