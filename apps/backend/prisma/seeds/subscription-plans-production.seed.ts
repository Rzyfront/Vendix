import { PrismaClient, Prisma } from '@prisma/client';
import { getPrismaClient } from './shared/client';
import { syncSeedPlanAIEntitlements } from './shared/plan-ai-entitlements';

/**
 * Subscription Plans Production Seed — CANONICAL plans for Vendix SaaS
 *
 * ⚠️  CRITICAL: These are the CANONICAL production plans (starter / pro / enterprise).
 * They are seeded into ALL environments (dev / staging / prod) so plan codes,
 * pricing, and feature_matrix stay aligned across environments — eliminating
 * the historical drift caused by creating plans manually via the super-admin UI.
 *
 * Idempotency: each plan is upserted by its unique `code`. Re-running the seed
 * will UPDATE pricing / description / features / margin / billing on existing
 * rows but will NEVER duplicate. FKs from `store_subscriptions.plan_id` are
 * preserved because the row id never changes.
 *
 * 🚨 Modifying prices here REQUIRES coordination with:
 *   - Marketing (public price changes)
 *   - Finance (review historical invoices already emitted at the old price;
 *     historical invoices are immutable, only NEW billing periods will use the
 *     new `base_price`)
 *   - Partners (max_partner_margin_pct affects rev-share split)
 *
 * Currency: COP (Colombian Pesos), all amounts in cents-free Decimal(12,2).
 *
 * State: all plans are seeded with state='active' and archived_at=null.
 * Use the super-admin UI to archive plans you want to retire — DO NOT delete
 * rows here, archived plans must remain queryable for historical billing.
 *
 * NOT seeded by this file (TODO when models exist):
 *   - subscription_plan_features (currently feature_matrix JSON is the source of truth)
 *   - partner_plan_overrides (created on-demand by partners; not canonical)
 */

export interface SeedSubscriptionPlansProductionResult {
  plansCreated: number;
  plansUpdated: number;
  planCodes: string[];
}

type CanonicalPlan = {
  code: string;
  name: string;
  description: string;
  base_price: number;
  billing_cycle: 'monthly' | 'annual';
  max_partner_margin_pct: number;
  feature_matrix: Prisma.InputJsonValue;
  ai_feature_flags: Prisma.InputJsonValue;
  sort_order: number;
  is_popular: boolean;
  is_ai_plan: boolean;
};

const CANONICAL_PLANS: CanonicalPlan[] = [
  {
    code: 'starter',
    name: 'Starter',
    description:
      'Plan ideal para tiendas pequenas que estan comenzando. Incluye catalogo basico, una tienda y soporte por email.',
    base_price: 49000.0,
    billing_cycle: 'monthly',
    max_partner_margin_pct: 20.0,
    sort_order: 10,
    is_popular: false,
    is_ai_plan: false,
    feature_matrix: {
      pos: true,
      ecommerce: true,
      accounting: true,
      inventory: true,
      stores: { max: 1 },
      users: { max: 3 },
      support: { channel: 'email', sla_hours: 48 },
    },
    ai_feature_flags: {
      text_generation: {
        enabled: false,
        monthly_tokens_cap: 0,
        degradation: 'block',
      },
      streaming_chat: {
        enabled: false,
        daily_messages_cap: 0,
        degradation: 'block',
      },
      conversations: {
        enabled: false,
        retention_days: 0,
        degradation: 'block',
      },
      tool_agents: {
        enabled: false,
        tools_allowed: [],
        degradation: 'block',
      },
      // Indexación con IA disponible en todos los planes (decisión de Rafael,
      // 25-nov-2026): ya no se cobra ni se topa por tienda. Se deja sin tope
      // para que ningún plan quede bloqueado.
      rag_embeddings: {
        enabled: true,
        indexed_docs_cap: null,
        degradation: 'warn',
      },
      async_queue: {
        enabled: false,
        monthly_jobs_cap: 0,
        degradation: 'block',
      },
      realtime_voice: {
        enabled: false,
        monthly_voice_seconds_cap: 0,
        degradation: 'block',
      },
    },
  },
  {
    code: 'pro',
    name: 'Pro',
    description:
      'Plan completo para tiendas en crecimiento. Inventario avanzado, multi-tienda (hasta 3), IA basica y soporte prioritario.',
    base_price: 119000.0,
    billing_cycle: 'monthly',
    max_partner_margin_pct: 25.0,
    sort_order: 20,
    is_popular: true,
    is_ai_plan: false,
    feature_matrix: {
      pos: true,
      ecommerce: true,
      accounting: true,
      inventory: true,
      inventory_advanced: true,
      stores: { max: 3 },
      users: { max: 10 },
      support: { channel: 'priority', sla_hours: 12 },
    },
    ai_feature_flags: {
      text_generation: {
        enabled: true,
        monthly_tokens_cap: 250000,
        degradation: 'warn',
      },
      streaming_chat: {
        enabled: true,
        daily_messages_cap: 200,
        degradation: 'warn',
      },
      conversations: {
        enabled: true,
        retention_days: 90,
        degradation: 'warn',
      },
      tool_agents: {
        enabled: true,
        tools_allowed: ['inventory', 'customers', 'orders'],
        degradation: 'warn',
      },
      // Sin tope: la indexación no se cobra ni se topa por tienda
      // (decisión de Rafael, 25-nov-2026). El tope de 1000 divergía de la
      // migración `20270105130000_enable_rag_embeddings_all_plans`.
      rag_embeddings: {
        enabled: true,
        indexed_docs_cap: null,
        degradation: 'warn',
      },
      async_queue: {
        enabled: true,
        monthly_jobs_cap: 1000,
        degradation: 'warn',
      },
      // 30 min/month. `block` (not `warn`) because realtime audio is the
      // costliest AI surface and must hard-stop at the cap.
      realtime_voice: {
        enabled: true,
        monthly_voice_seconds_cap: 1800,
        degradation: 'block',
      },
    },
  },
  {
    code: 'enterprise',
    name: 'Enterprise',
    description:
      'Plan anual para operaciones consolidadas. Tiendas y usuarios ilimitados, IA ilimitada, integraciones avanzadas y soporte dedicado.',
    base_price: 1290000.0,
    billing_cycle: 'annual',
    max_partner_margin_pct: 30.0,
    sort_order: 30,
    is_popular: false,
    is_ai_plan: false,
    feature_matrix: {
      pos: true,
      ecommerce: true,
      accounting: true,
      inventory: true,
      inventory_advanced: true,
      stores: { max: null },
      users: { max: 50 },
      integrations: { enabled: true },
      support: { channel: 'dedicated', sla_hours: 4 },
    },
    ai_feature_flags: {
      text_generation: {
        enabled: true,
        monthly_tokens_cap: null,
        degradation: 'warn',
      },
      streaming_chat: {
        enabled: true,
        daily_messages_cap: null,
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
        indexed_docs_cap: null,
        degradation: 'warn',
      },
      async_queue: {
        enabled: true,
        monthly_jobs_cap: null,
        degradation: 'warn',
      },
      // Deliberately finite where the rest of the tier is unlimited: realtime
      // audio bills per minute of open session, so an uncapped enterprise seat
      // has no ceiling on provider spend. 10h/month is generous; raise it per
      // contract rather than setting null.
      realtime_voice: {
        enabled: true,
        monthly_voice_seconds_cap: 36000,
        degradation: 'block',
      },
    },
  },
];

export async function seedSubscriptionPlansProduction(
  prisma?: PrismaClient,
): Promise<SeedSubscriptionPlansProductionResult> {
  const client = prisma || getPrismaClient();
  console.log(
    '  Seeding canonical SaaS subscription plans (starter / pro / enterprise)...',
  );

  let plansCreated = 0;
  let plansUpdated = 0;
  const planCodes: string[] = [];

  for (const plan of CANONICAL_PLANS) {
    const existing = await client.subscription_plans.findUnique({
      where: { code: plan.code },
    });

    const writeData = {
      name: plan.name,
      description: plan.description,
      plan_type: 'base' as const,
      state: 'active' as const,
      billing_cycle: plan.billing_cycle,
      base_price: plan.base_price,
      currency: 'COP',
      feature_matrix: plan.feature_matrix,
      ai_feature_flags: plan.ai_feature_flags,
      max_partner_margin_pct: plan.max_partner_margin_pct,
      resellable: true,
      is_free: false,
      is_promotional: false,
      promo_priority: 0,
      is_popular: plan.is_popular,
      is_ai_plan: plan.is_ai_plan,
      sort_order: plan.sort_order,
      is_default: false,
      // Canonical base plans MUST never carry a redemption_code. The CHECK
      // constraint `subscription_plans_redemption_code_only_promo` requires
      // redemption_code IS NULL OR plan_type='promotional' OR is_promotional=true.
      // Force NULL on every write so legacy rows that were once promotional are
      // normalized back to canonical state on re-seed.
      redemption_code: null,
    };

    if (existing) {
      const saved = await client.subscription_plans.update({
        where: { code: plan.code },
        data: {
          ...writeData,
          // Only un-archive if currently archived; do NOT touch archived_at
          // when it is already null to keep the timestamp invariant.
          ...(existing.archived_at ? { archived_at: null } : {}),
          updated_at: new Date(),
        },
      });
      await syncSeedPlanAIEntitlements(client, saved.id, plan.ai_feature_flags);
      plansUpdated++;
      console.log(
        `    Updated: ${plan.code} (${plan.name}, ${plan.billing_cycle}, ${plan.base_price} COP)`,
      );
    } else {
      const saved = await client.subscription_plans.create({
        data: {
          code: plan.code,
          ...writeData,
          // QUI-1092: legacy canonical plans keep automatic accounting (the
          // column default is false for new plans). Create only.
          auto_accounting_enabled: true,
        },
      });
      await syncSeedPlanAIEntitlements(client, saved.id, plan.ai_feature_flags);
      plansCreated++;
      console.log(
        `    Created: ${plan.code} (${plan.name}, ${plan.billing_cycle}, ${plan.base_price} COP)`,
      );
    }
    planCodes.push(plan.code);
  }

  console.log(
    `  Canonical plans: ${plansCreated} created, ${plansUpdated} updated (total ${CANONICAL_PLANS.length}).`,
  );

  return {
    plansCreated,
    plansUpdated,
    planCodes,
  };
}
