/**
 * Pure helpers for the "plan chosen before signup" feature (registro con plan).
 * No Angular imports: usable from services, components and specs.
 */

/** Placeholder route of the partner (aliado) panel, built elsewhere. */
export const PARTNER_PANEL_URL = '/aliados';

export type PlanIntentSource = 'pricing' | 'trial';

export type PlanIntentCycle =
  | 'monthly'
  | 'quarterly'
  | 'semiannual'
  | 'annual'
  | 'lifetime';

const VALID_CYCLES: PlanIntentCycle[] = [
  'monthly',
  'quarterly',
  'semiannual',
  'annual',
  'lifetime',
];

/** Minimal plan row needed to resolve an intent (public or store plan). */
export interface IntentPlanRow {
  id: number | string;
  code: string;
  name?: string;
  billing_cycle: string;
  plan_group_code?: string | null;
  plan_type?: string;
  is_promotional?: boolean;
  base_price?: number | string;
}

/** The API plan is paid per connected business and has no free trial (S9). */
export function isApiPlan(plan: { code?: string | null } | null | undefined): boolean {
  return /(^|[-_])api([-_]|$)/i.test(plan?.code ?? '');
}

/** Same sellable filter as the landing page (base, not promotional, price > 0). */
export function isSellablePlan(plan: IntentPlanRow): boolean {
  return (
    (plan.plan_type ?? 'base') === 'base' &&
    !plan.is_promotional &&
    Number(plan.base_price) > 0
  );
}

/** Returns a known billing cycle or null for anything else. */
export function normalizeIntentCycle(value: unknown): PlanIntentCycle | null {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const aliased = raw === 'yearly' ? 'annual' : raw;
  return (VALID_CYCLES as string[]).includes(aliased)
    ? (aliased as PlanIntentCycle)
    : null;
}

/**
 * Resolves the plan row an intent points to. `plan` is a row code or id (the
 * landing sends code+cycle, /pricing sends id only). When the requested cycle
 * differs from the row's, the sibling row of the same `plan_group_code` with
 * that cycle wins; without a sibling the original row is kept.
 */
export function resolveIntendedPlan<T extends IntentPlanRow>(
  plans: T[],
  intent: { plan: string | null; cycle?: string | null },
): T | null {
  if (!intent.plan) return null;
  const key = String(intent.plan);
  const row =
    plans.find((p) => p.code === key) ??
    plans.find((p) => String(p.id) === key) ??
    null;
  if (!row) return null;

  const cycle = normalizeIntentCycle(intent.cycle);
  if (!cycle || normalizeIntentCycle(row.billing_cycle) === cycle) return row;

  if (row.plan_group_code) {
    const sibling = plans.find(
      (p) =>
        p.plan_group_code === row.plan_group_code &&
        normalizeIntentCycle(p.billing_cycle) === cycle,
    );
    if (sibling) return sibling;
  }
  return row;
}

/** True when the intent is `chosen_at + 7 days` or older (S6 TTL). */
export const PLAN_INTENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function isPlanIntentExpired(chosenAt: string, now = Date.now()): boolean {
  const t = Date.parse(chosenAt);
  return !Number.isFinite(t) || now - t >= PLAN_INTENT_TTL_MS;
}
