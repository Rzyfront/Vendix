/**
 * Pure helpers for the "plan chosen before signup" feature (registro con plan).
 * No Angular imports: usable from services, components and specs.
 */
import { environment } from '../../../environments/environment';

/** Shown when the partner (aliado) panel does not exist yet. */
export const PARTNER_PANEL_SOON_NOTICE = 'Tu panel de aliado estará disponible pronto';

/**
 * Partner panel URL from `environment.partnerPanelUrl` (a route like
 * `/partner` or an absolute URL). Null when not configured: there is no panel
 * yet, so the onboarding shows {@link PARTNER_PANEL_SOON_NOTICE} instead.
 */
export function resolvePartnerPanelUrl(
  value: string | null | undefined = environment.partnerPanelUrl,
): string | null {
  const url = typeof value === 'string' ? value.trim() : '';
  return url ? url : null;
}

/**
 * De dónde llegó la visita: `pricing` (eligió un plan), `trial` (botón de prueba
 * gratis, `?intent=trial`, J13) o `direct` (registro directo sin plan ni intent, J12).
 */
export type PlanIntentSource = 'pricing' | 'trial' | 'direct';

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

/**
 * The API plan is paid per connected business and has no free trial (S9).
 * The plan's own `is_api_plan` flag decides when the backend sends it; until
 * the public plans expose it, the plan code (`vendix-api`, `api_partner`) is
 * the fallback.
 */
export function isApiPlan(
  plan: { code?: string | null; is_api_plan?: boolean | null } | null | undefined,
): boolean {
  if (typeof plan?.is_api_plan === 'boolean') return plan.is_api_plan;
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
