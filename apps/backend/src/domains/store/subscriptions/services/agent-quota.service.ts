import {
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  Optional,
} from '@nestjs/common';
import Redis from 'ioredis';
import { store_subscription_state_enum } from '@prisma/client';
import { REDIS_CLIENT } from '../../../../common/redis/redis.module';
import {
  AI_AGENT_LABELS,
  AIEntitlement,
  legacyFlagsToAIEntitlements,
} from '../types/ai-capabilities';
import { AiPoolService } from './ai-pool.service';
import { SubscriptionResolverService } from './subscription-resolver.service';
import { AIEntitlementsResolverService } from './ai-entitlements-resolver.service';
import { aiEntitlementsMode } from './ai-entitlements-mode';

/** The two agents with voice readout entries (T14 / QUI-1297). */
export const QUOTA_AGENT_KEYS = ['vex', 'vexi'] as const;
export type QuotaAgentKey = (typeof QUOTA_AGENT_KEYS)[number];

export function isQuotaAgentKey(value: unknown): value is QuotaAgentKey {
  return value === 'vex' || value === 'vexi';
}

/** Notice when the store's AI balance cannot pay the voice (QUI-1477). */
export const VOICE_QUOTA_EXHAUSTED_MESSAGE =
  'Tu tienda se quedó sin saldo de IA para la voz';

export function voiceNotInPlanMessage(agent: QuotaAgentKey): string {
  return `Tu plan no incluye la lectura en voz de ${AI_AGENT_LABELS[agent]}.`;
}

/**
 * Whether an agent may read its answer aloud right now. Voice spends the
 * store's single AI balance (QUI-1477); seconds are only a usage figure.
 *
 * - `ok`: speak; `used` in seconds.
 * - `disabled`: the plan does not include this agent's voice.
 * - `exhausted`: the AI balance ran out — Vex and Vexi answer in text
 *   with `VOICE_QUOTA_EXHAUSTED_MESSAGE` and the KDS keeps operating.
 * - `unavailable`: the decision could not be computed (database or Redis
 *   down). Callers fail open, as before T14.
 */
export interface AgentVoiceDecision {
  status: 'ok' | 'disabled' | 'exhausted' | 'unavailable';
  used: number;
}

/** Read-only summary of the voice the store generated this month (QUI-1297). */
export interface StoreVoiceUsage {
  enabled: boolean;
  used_seconds: number;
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
 * Which agents may speak in the store's plan and how much voice was generated
 * this month (Vex, Vexi and the kitchen display). What stops the voice is the
 * store's AI balance (`AiPoolService`), never a cap of minutes (QUI-1477).
 */
@Injectable()
export class AgentQuotaService {
  private readonly logger = new Logger(AgentQuotaService.name);

  constructor(
    private readonly resolver: SubscriptionResolverService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Optional()
    private readonly entitlementsResolver?: AIEntitlementsResolverService,
    @Optional()
    private readonly aiPool?: AiPoolService,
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
        return { status: 'disabled', used };
      }
      const balance = await this.aiPool?.check(storeId);
      if (balance && !balance.allowed) return { status: 'exhausted', used };
      return { status: 'ok', used };
    } catch (err) {
      this.logger.warn(
        `checkAgentVoice failed for store=${storeId} agent=${agent}: ${(err as Error).message}`,
      );
      return { status: 'unavailable', used: 0 };
    }
  }

  /** Adds generated audio (milliseconds) to the store's voice of the month. */
  async consumeAgentVoice(
    storeId: number,
    agent: QuotaAgentKey,
    milliseconds: number,
    requestId: string,
  ): Promise<void> {
    await this.consume(storeId, agent, 'voice_ms', milliseconds, requestId);
  }

  /**
   * Voice the store generated this month, in seconds. `null` without a sub.
   */
  async getStoreVoiceUsage(storeId: number): Promise<StoreVoiceUsage | null> {
    const effective = await this.effectiveRows(storeId);
    if (!effective) return null;

    const voiceRows = effective.filter(
      (r) => r.capability_key === 'voice_readout' && isQuotaAgentKey(r.agent_key),
    );
    const enabled = voiceRows.some((r) => r.enabled && r.cap_value !== 0);
    const used_seconds = await this.readStoreVoiceUsedSeconds(
      storeId,
      this.periodKey('monthly'),
    );
    return { enabled, used_seconds };
  }

  /**
   * Store's shared monthly voice readout usage for the agent settings screens
   * (N7 / QUI-1297). Both agents report the store's total, with no cap of its
   * own (QUI-1477). `null` without subscription.
   */
  async getAgentUsage(storeId: number): Promise<AgentUsage | null> {
    const effective = await this.effectiveRows(storeId);
    if (!effective) return null;

    const usedSeconds = await this.readStoreVoiceUsedSeconds(
      storeId,
      this.periodKey('monthly'),
    );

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
          cap: null,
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

  private async consume(
    storeId: number,
    agent: QuotaAgentKey,
    counter: AgentCounter,
    units: number,
    requestId: string,
  ): Promise<void> {
    if (typeof requestId !== 'string' || requestId.trim().length === 0) {
      throw new InternalServerErrorException(
        'Agent quota consumption requires a non-empty requestId for atomic dedup.',
      );
    }
    if (!Number.isInteger(storeId) || storeId <= 0) return;
    if (!isQuotaAgentKey(agent)) return;
    if (!Number.isFinite(units) || units <= 0) return;

    const periodKey = this.periodKey('monthly');
    const key = agentCounterKey(storeId, agent, counter, periodKey);
    const dedupKey = key.replace('ai:quota:', 'ai:quota:dedup:');
    try {
      await this.redis.eval(
        CONSUME_LUA,
        2,
        key,
        dedupKey,
        requestId,
        Math.floor(units),
        MONTHLY_TTL_SECONDS,
      );
    } catch (err) {
      // Observational counter: a Redis failure must not break the turn.
      this.logger.warn(
        `Agent quota consume failed for store=${storeId} agent=${agent} counter=${counter}: ${(err as Error).message}`,
      );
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
