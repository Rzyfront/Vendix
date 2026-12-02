/**
 * cuotas-ia-planes S9 (R13, R31, R34) — a free trial has EXACTLY the
 * capabilities of Vendix Impulsa: plan switches, AI caps and every other
 * limit. It REFLECTS Impulsa when the plan in force is resolved (if Impulsa
 * changes, the trial changes with it); no value is ever copied.
 *
 * The trial keeps its own identity (code, name, price, grace days, billing):
 * only the capability reads go to the mirror.
 *
 * Pure data + pure functions: no Nest, no Prisma client.
 */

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
