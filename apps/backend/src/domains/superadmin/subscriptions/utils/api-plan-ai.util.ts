import { AI_ENGINE_PLAN_DEFAULTS } from '../../../store/subscriptions/services/ai-engine-plan-defaults';

/**
 * PR A planes (decision 3A) — an API plan sells API access only: it carries no
 * AI. The quota resolver already caps AI at zero for it; this rule keeps the
 * plan itself from advertising or storing AI, so the catalog never shows it.
 */
export const API_PLAN_AI_MESSAGE =
  'Un plan de API no puede incluir IA: desactiva el plan de IA, las capacidades de IA y las funciones de IA antes de guardarlo';

export interface ApiPlanAIInput {
  is_ai_plan?: boolean | null;
  ai_entitlements?: ReadonlyArray<{ enabled?: boolean }> | null;
  ai_feature_flags?: Record<string, unknown> | null;
}

/**
 * Names of the AI inputs that are ON in `input`: `is_ai_plan`, any enabled
 * `ai_entitlements` row, and any `ai_feature_flags` category with
 * `enabled: true`. Engine configuration keys (AI_ENGINE_PLAN_DEFAULTS, e.g.
 * `async_queue`) are infrastructure every plan is born with, not AI sold to
 * the buyer, so they never count. Empty array = no AI.
 */
export function activeAIInputs(input: ApiPlanAIInput): string[] {
  const active: string[] = [];
  if (input.is_ai_plan === true) active.push('is_ai_plan');
  if (input.ai_entitlements?.some((row) => row?.enabled === true)) {
    active.push('ai_entitlements');
  }
  const flags = input.ai_feature_flags;
  if (flags && typeof flags === 'object' && !Array.isArray(flags)) {
    const engineKeys = new Set(Object.keys(AI_ENGINE_PLAN_DEFAULTS));
    const enabledFlags = Object.entries(flags).filter(
      ([key, value]) =>
        !engineKeys.has(key) &&
        value !== null &&
        typeof value === 'object' &&
        (value as { enabled?: unknown }).enabled === true,
    );
    if (enabledFlags.length > 0) active.push('ai_feature_flags');
  }
  return active;
}
