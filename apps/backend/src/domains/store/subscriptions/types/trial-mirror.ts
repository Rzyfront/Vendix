/**
 * cuotas-ia-planes S9 (R13, R31, R34) — a free trial REFLECTS Vendix Impulsa
 * for its AI capabilities only: AI flags (Vex, Vexi), AI pool caps and the AI
 * plan switches. If Impulsa changes, the trial changes with it; no value is
 * ever copied.
 *
 * Everything else (electronic emission, automatic accounting, concurrent
 * sessions, workflow limits, identity, billing) stays the trial plan's own:
 * the mirror must never take away a function a trial store already uses
 * (release #1519 P0-1; Rafael: nothing may block anyone's current operation).
 *
 * Pure data + pure functions: no Nest, no Prisma client.
 */

/** Plan switches a trial takes from Vendix Impulsa (AI only). */
export const TRIAL_MIRROR_AI_SWITCH_KEYS = [
  'ai_workflow_nodes_enabled',
  'vex_editor_enabled',
] as const;

/** Code prefix of the plan every trial reflects (all its billing cycles). */
export const TRIAL_MIRROR_PLAN_PREFIX = 'vendix-impulsa';

/**
 * Trial plans: the default trial grant (`trial-default`, `is_default`) and
 * its extensions (`TRIALEXTEND`, any `trial*` code), whatever the store state.
 */
export function isTrialPlan(
  plan: { code?: string | null; is_default?: boolean | null } | null | undefined,
): boolean {
  if (!plan) return false;
  if (plan.is_default === true) return true;
  return typeof plan.code === 'string' && /^trial/i.test(plan.code.trim());
}

/** Prisma `where` of the mirror candidates (active Impulsa rows). */
export const TRIAL_MIRROR_WHERE = {
  code: { startsWith: TRIAL_MIRROR_PLAN_PREFIX },
  state: 'active' as const,
};

/** Prisma `orderBy` of the mirror candidates (stable). */
export const TRIAL_MIRROR_ORDER_BY = [
  { sort_order: 'asc' as const },
  { id: 'asc' as const },
];

/**
 * The Impulsa row a trial reflects among the candidates: the monthly cycle
 * first (the base offer), otherwise the first in order. `null` = no Impulsa
 * plan active; the caller keeps the trial plan as it is (never restricts more).
 */
export function pickTrialMirror<T extends { billing_cycle?: string | null }>(
  rows: readonly T[] | null | undefined,
): T | null {
  if (!rows || rows.length === 0) return null;
  return rows.find((r) => r.billing_cycle === 'monthly') ?? rows[0];
}
