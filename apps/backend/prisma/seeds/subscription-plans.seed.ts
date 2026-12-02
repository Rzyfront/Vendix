import { PrismaClient } from '@prisma/client';
import { getPrismaClient } from './shared/client';
import { syncSeedPlanAIEntitlements } from './shared/plan-ai-entitlements';

export interface SeedSubscriptionPlansResult {
  plansCreated: number;
  plansSkipped: number;
  defaultPlanCode: string;
}

/**
 * Subscription Plans Seed — single canonical trial plan
 *
 * Creates (or upserts) the only plan the platform ships with: `trial-default`.
 * Used by SubscriptionTrialService via `is_default=true AND state='active'`.
 *
 * Full AI feature flags by default. The intent is to ship a permissive trial
 * out of the box; cost containment / tier differentiation is configured later
 * by editing the plan in the super-admin UI (or by adding additional plans).
 *
 * is_default=true cooperates with the partial UNIQUE INDEX
 * (subscription_plans_unique_default_active) which guarantees only ONE
 * active, non-archived default at any time.
 *
  * No dependencies on other seeds. Trial duration comes from
  * platform_settings.default_trial_days; this plan only owns access/features.
 */
export async function seedSubscriptionPlans(
  prisma?: PrismaClient,
): Promise<SeedSubscriptionPlansResult> {
  const client = prisma || getPrismaClient();
  console.log('  Seeding subscription plans (default trial plan)...');

  const TRIAL_DEFAULT_CODE = 'trial-default';

  const featureMatrix = {
    pos: true,
    ecommerce: true,
    accounting: true,
    inventory: true,
  };

  // Full AI access. Generous caps so the platform ships usable out of the box.
  const aiFeatureFlags = {
    text_generation: {
      enabled: true,
      monthly_tokens_cap: 1000000,
      degradation: 'warn',
    },
    streaming_chat: {
      enabled: true,
      daily_messages_cap: 1000,
      degradation: 'warn',
    },
    conversations: {
      enabled: true,
      retention_days: 365,
      degradation: 'warn',
    },
    tool_agents: {
      enabled: true,
      tools_allowed: ['*'],
      degradation: 'warn',
    },
    rag_embeddings: {
      enabled: true,
      indexed_docs_cap: 5000,
      degradation: 'warn',
    },
    async_queue: {
      enabled: true,
      monthly_jobs_cap: 5000,
      degradation: 'warn',
    },
    // 2h/month of open realtime session. Metered in seconds because
    // push-to-talk turns are short; `degradation: 'block'` because audio
    // is orders of magnitude costlier than text and must hard-stop.
    realtime_voice: {
      enabled: true,
      monthly_voice_seconds_cap: 7200,
      degradation: 'block',
    },
    // Vex agent turn budget. Trial-only: the canonical production plans in
    // subscription-plans-production.seed.ts intentionally omit vex_agent —
    // it is enabled per plan from the super-admin UI (commercial decision).
    vex_agent: {
      enabled: true,
      monthly_tool_calls_cap: 2000,
      monthly_tokens_cap: 2000000,
      daily_messages_cap: 200,
      degradation: 'block',
    },
  };

  const planData = {
    code: TRIAL_DEFAULT_CODE,
    name: 'Trial Inicial',
    description:
      'Plan trial por defecto. Acceso completo a todas las funciones de IA durante el periodo de prueba global. Editable desde el panel super-admin.',
    plan_type: 'base' as const,
    state: 'active' as const,
    billing_cycle: 'monthly' as const,
    base_price: 0,
    currency: 'COP',
    grace_period_soft_days: 3,
    grace_period_hard_days: 7,
    suspension_day: 14,
    cancellation_day: 30,
    feature_matrix: featureMatrix,
    ai_feature_flags: aiFeatureFlags,
    resellable: false,
    is_free: true,
    is_promotional: false,
    promo_priority: 0,
    is_default: true,
    // Canonical trial plan MUST never carry a redemption_code. The CHECK
    // constraint `subscription_plans_redemption_code_only_promo` requires
    // redemption_code IS NULL OR plan_type='promotional' OR is_promotional=true.
    // Force NULL on every write so legacy rows are normalized on re-seed.
    redemption_code: null as string | null,
  };

  let plansCreated = 0;
  let plansSkipped = 0;

  // Only create the trial plan when missing. Existing plans keep their user
  // config, with ONE exception: the `vex_agent` flag is merged in (other flags
  // untouched) so databases seeded before Vex existed — or with the old 'warn'
  // degradation — actually receive it. Dev seed only.
  // Demote of other defaults only runs when we're about to insert a new trial,
  // to preserve the partial unique index invariant (at most one active default).
  await client.$transaction(async (tx) => {
    const existing = await tx.subscription_plans.findUnique({
      where: { code: TRIAL_DEFAULT_CODE },
    });

    if (existing) {
      const currentFlags =
        existing.ai_feature_flags &&
        typeof existing.ai_feature_flags === 'object' &&
        !Array.isArray(existing.ai_feature_flags)
          ? (existing.ai_feature_flags as Record<string, unknown>)
          : {};
      const mergedFlags = {
        ...currentFlags,
        vex_agent: aiFeatureFlags.vex_agent,
      };
      await tx.subscription_plans.update({
        where: { code: TRIAL_DEFAULT_CODE },
        data: { ai_feature_flags: mergedFlags },
      });
      // T11 — rewrite only the rows of the merged vex_agent flag; the rest
      // are created when missing and otherwise keep the superadmin config.
      await syncSeedPlanAIEntitlements(tx, existing.id, mergedFlags, [
        'vex_agent',
      ]);
      plansSkipped++;
      console.log(
        `    Preserved user config, merged vex_agent flag: ${TRIAL_DEFAULT_CODE}`,
      );
      return;
    }

    const demoted = await tx.subscription_plans.updateMany({
      where: {
        is_default: true,
        state: 'active',
        archived_at: null,
        code: { not: TRIAL_DEFAULT_CODE },
      },
      data: { is_default: false },
    });
    if (demoted.count > 0) {
      console.log(
        `    Demoted ${demoted.count} existing default plan(s) (not '${TRIAL_DEFAULT_CODE}')`,
      );
    }

    const created = await tx.subscription_plans.create({
      // QUI-1092: the trial keeps automatic accounting (the column default is
      // false for new plans). Create only: a re-seed never overwrites it.
      data: { ...planData, auto_accounting_enabled: true },
    });
    await syncSeedPlanAIEntitlements(tx, created.id, aiFeatureFlags);
    plansCreated++;
    console.log(`    Created: ${TRIAL_DEFAULT_CODE} (is_default=true)`);
  });

  return {
    plansCreated,
    plansSkipped,
    defaultPlanCode: TRIAL_DEFAULT_CODE,
  };
}
