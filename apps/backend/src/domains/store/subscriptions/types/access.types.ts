import type { AiPoolLimits } from './ai-pool';
import { store_subscription_state_enum } from '@prisma/client';

/**
 * T9 — the plan AI capability catalog (Vex, Vexi, platform) lives once in
 * `ai-capabilities.ts`, a byte-identical copy of
 * `libs/shared-types/ai-capabilities.ts`. The legacy `AIFeatureKey` model below
 * keeps deciding the gate until the shadow comparison of T10 reaches zero.
 */
export {
  AI_AGENT_KEYS,
  AI_CAPABILITIES,
  aiCapabilityId,
  findAICapability,
  legacyFlagsToAIEntitlements,
} from './ai-capabilities';
export type {
  AIAgentKey,
  AICapabilityDefinition,
  AIEntitlement,
  AIOnLimit,
} from './ai-capabilities';

/**
 * Canonical AI feature keys consumed by the gate.
 * Keep in sync with `subscription_plans.ai_feature_flags` JSON shape and
 * with `ai_engine_applications.ai_feature_category` column values.
 */
export type AIFeatureKey =
  | 'text_generation'
  | 'streaming_chat'
  | 'conversations'
  | 'tool_agents'
  | 'rag_embeddings'
  | 'async_queue'
  | 'realtime_voice'
  | 'vex_agent';

export const AI_FEATURE_KEYS: readonly AIFeatureKey[] = [
  'text_generation',
  'streaming_chat',
  'conversations',
  'tool_agents',
  'rag_embeddings',
  'async_queue',
  'realtime_voice',
  'vex_agent',
] as const;

export function isAIFeatureKey(value: unknown): value is AIFeatureKey {
  return (
    typeof value === 'string' &&
    (AI_FEATURE_KEYS as readonly string[]).includes(value)
  );
}

export interface FeatureConfig {
  enabled: boolean;
  degradation?: 'warn' | 'block';
  monthly_tokens_cap?: number;
  daily_messages_cap?: number;
  retention_days?: number;
  indexed_docs_cap?: number;
  monthly_jobs_cap?: number;
  /**
   * F3 — presupuesto mensual de ejecuciones de tools del agente
   * (`tool_agents`, `vex_agent`). Se consume 1 unidad por `tool_result`
   * exitoso desde el loop del agente, nunca pre-consumo. Vive en el JSON
   * `ai_feature_flags`, no requiere migración.
   */
  monthly_tool_calls_cap?: number;
  /**
   * Realtime voice budget, metered in seconds of open session rather than
   * sessions. Push-to-talk turns run 5-20s, so a per-session cap would burn
   * the budget several times faster than actual provider cost.
   */
  monthly_voice_seconds_cap?: number;
  period?: 'daily' | 'monthly';
}

export type ResolvedFeatures = Partial<Record<AIFeatureKey, FeatureConfig>>;

export interface ResolvedSubscription {
  found: boolean;
  storeId: number;
  state: store_subscription_state_enum;
  planId: number | null;
  planCode: string;
  /** The plan for which a payment has been confirmed. Source of truth for feature gating. */
  paidPlanId: number | null;
  /** The plan the store has selected but not yet paid (upgrade pending payment). */
  pendingPlanId: number | null;
  partnerOrgId: number | null;
  overlayActive: boolean;
  overlayExpiresAt: Date | null;
  features: ResolvedFeatures;
  gracePeriodSoftDays: number;
  gracePeriodHardDays: number;
  currentPeriodEnd: Date | null;
  /**
   * AI pool limits in force (effective plan, promo overlay = union-of-max).
   * `null` when the store has no effective plan (no AI pool at all).
   */
  aiPool?: AiPoolLimits | null;
  /**
   * Start of the current subscription period (payment date; trial start in a
   * trial). Anchor of the AI pool week and month windows.
   */
  currentPeriodStart?: Date | null;
  /**
   * cuotas-ia-planes S9: plan whose capabilities apply. A trial reflects
   * Vendix Impulsa (R31, R34); any other plan is itself. `null` = no plan.
   */
  capabilityPlanId?: number | null;
  capabilityPlanCode?: string | null;
  /** QUI-1531: better plan given as a reward, while it lasts; `null` = none. */
  rewardPlanId?: number | null;
}

export interface AccessCheckResult {
  allowed: boolean;
  mode: 'allow' | 'warn' | 'block';
  severity: 'info' | 'warning' | 'critical' | 'blocker';
  reason?: string;
  subscription_state: store_subscription_state_enum;
  /** Resolved subscription plan id, or null when no record exists. */
  plan_id: number | null;
  /** Whether a `store_subscriptions` row exists for this store. */
  has_record: boolean;
  remaining?: {
    tokens?: number;
    messages?: number;
    jobs?: number;
    voice_seconds?: number;
    tool_calls?: number;
  };
}

/**
 * Map AI feature keys to their quota cap field + period.
 */
export const FEATURE_QUOTA_CONFIG: Record<
  AIFeatureKey,
  { capField: keyof FeatureConfig; period: 'daily' | 'monthly' } | null
> = {
  text_generation: { capField: 'monthly_tokens_cap', period: 'monthly' },
  // cuotas-ia-planes (R22): the assistant's messages per day are no longer
  // capped. Every token of the store goes to ONE pool with 5 h, week and
  // month windows (`AiPoolService`), checked by the AI engine.
  streaming_chat: null,
  conversations: null, // not quota-gated per call (retention_days is housekeeping)
  // N4 — el plan no restringe herramientas (las limita el rol): solo
  // `monthly_tool_calls_cap` limita las ejecuciones del periodo. Sin cap declarado el contador sigue escribiéndose pero el
  // gate nunca bloquea por cuota (cap ausente = ilimitado).
  tool_agents: { capField: 'monthly_tool_calls_cap', period: 'monthly' },
  // Embeddings no se cobran ni se topan por tienda (decisión del dueño,
  // 2026-11-24): son enriquecimiento de la plataforma. Sin cap, ningún gate
  // puede bloquear la indexación de una tienda.
  rag_embeddings: null,
  // QUI-1477: scanners, images and voice spend the store's single AI balance
  // (`AiPoolService`). `monthly_jobs_cap` and `monthly_voice_seconds_cap` stay
  // in old plans as data and stop nobody; only a voice cap of 0 still means
  // "voice not included" (`AgentQuotaService`, `ai-entitlements-enforce.ts`).
  async_queue: null,
  realtime_voice: null,
  // Vex bills like an agent, not like a chat: a turn runs dozens of tool
  // executions against a ~265-tool catalog, so its quota is the monthly tool
  // budget (`monthly_tool_calls_cap`, consumed 1 unit per successful
  // `tool_result`), never the per-message counter. Mirrors `tool_agents`.
  vex_agent: { capField: 'monthly_tool_calls_cap', period: 'monthly' },
};

/**
 * R3-A — contadores adicionales de una feature con más de un tope. `vex_agent`
 * factura sus tool-calls con `monthly_tool_calls_cap` (ver arriba), pero su
 * plan también declara `daily_messages_cap` y `monthly_tokens_cap`: sin
 * este mapa esos topes se guardaban y nadie los aplicaba.
 *
 * Llave Redis: `ai:quota:{storeId}:{feature}:{counter}:{period}` (+ set de
 * dedup homólogo). Periodos UTC: `YYYYMMDD` diario, `YYYYMM` mensual.
 */
export type AIExtraQuotaCounter = 'daily_messages' | 'monthly_tokens';

export const FEATURE_EXTRA_QUOTA_CONFIG: Partial<
  Record<
    AIFeatureKey,
    Partial<
      Record<
        AIExtraQuotaCounter,
        { capField: keyof FeatureConfig; period: 'daily' | 'monthly' }
      >
    >
  >
> = {
  vex_agent: {
    daily_messages: { capField: 'daily_messages_cap', period: 'daily' },
    monthly_tokens: { capField: 'monthly_tokens_cap', period: 'monthly' },
  },
};

/** Estado de un contador adicional frente a su cap (solo lectura). */
export interface ExtraQuotaStatus {
  exceeded: boolean;
  /** `null` = sin cap declarado (ilimitado). */
  cap: number | null;
  used: number;
  degradation: 'warn' | 'block';
}
