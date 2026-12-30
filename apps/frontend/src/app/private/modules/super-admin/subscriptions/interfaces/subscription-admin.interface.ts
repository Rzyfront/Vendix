import type { PlanIncludedItem } from '../../../../../shared/utils/plan-features.util';
import type { AIEntitlement } from '../../../../../shared/constants/ai-capabilities';

export type { AIEntitlement } from '../../../../../shared/constants/ai-capabilities';

export type PlanType = 'base' | 'partner_custom' | 'promotional';
export type PlanState = 'draft' | 'active' | 'archived';
export type PlanBillingCycle =
  | 'monthly'
  | 'quarterly'
  | 'semiannual'
  | 'biannual'
  | 'annual'
  | 'lifetime';

/**
 * Must stay in sync with `AIFeatureKey` in
 * `apps/backend/src/domains/store/subscriptions/types/access.types.ts`, which is
 * what the subscription gate actually evaluates. A key the backend gates on but
 * this union omits is a feature no plan can ever grant: the editor cannot write
 * it, and `normalizeAIFeatureFlags` used to drop it on load — so it read as
 * "upgrade your plan" with no way to upgrade into it. That is what happened to
 * `realtime_voice`.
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

/**
 * The runtime mirror of the union. Anything that needs to walk every feature
 * reads this instead of hand-listing keys, so adding the next feature is one
 * edit rather than a hunt through `raw['x'] || raw['y']` chains.
 */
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

export type AIFeatureDegradation = 'warn' | 'block';

export interface AIFeatureConfig {
  enabled: boolean;
  monthly_tokens_cap?: number | null;
  daily_messages_cap?: number | null;
  /**
   * Monthly tool-execution budget for the agent features (`tool_agents`,
   * `vex_agent`). Consumed 1 unit per successful `tool_result` by the agent
   * loop; absent/zero reads as unlimited. Mirrors `FeatureConfig` in
   * `apps/backend/src/domains/store/subscriptions/types/access.types.ts`.
   */
  monthly_tool_calls_cap?: number | null;
  retention_days?: number | null;
  tools_allowed?: string[];
  /**
   * F6 — agentes del catálogo vivo (`ai_agents.key`) que pueden operar bajo
   * esta feature. Viaja anidado en la config (p. ej.
   * `tool_agents.agents_allowed`) para sobrevivir a
   * `normalizeAIFeatureFlags`, que solo preserva keys de objeto y soltaría un
   * arreglo superior en el round-trip load/save. El backend valida cada key
   * contra `ai_agents` y rechaza rotas con 400.
   */
  agents_allowed?: string[];
  indexed_docs_cap?: number | null;
  monthly_jobs_cap?: number | null;
  /**
   * Voice budget in seconds of open session, not sessions. A push-to-talk turn
   * runs 5-20s, so a per-session cap would burn the budget several times faster
   * than the provider actually charges.
   */
  monthly_voice_seconds_cap?: number | null;
  degradation?: AIFeatureDegradation;
  period?: 'daily' | 'monthly';
}

export type AIFeatureFlags = Partial<Record<AIFeatureKey, AIFeatureConfig>>;

/** Opción viva para los pickers del plan (apps por categoría, agentes por key, tools por nombre). */
export interface EngineCatalogOption {
  value: string;
  label: string;
  description?: string;
  inactive?: boolean;
}

/** App viva que resuelve una categoría, con el modelo activo que la atiende. */
export interface EngineAppLineage {
  key: string;
  name: string;
  isActive: boolean;
  /** Etiqueta del modelo que resolverá la feature (`label · model_id` o similar). */
  modelLabel: string | null;
}

/** Linaje visible plan→app→modelo por feature habilitada (F6, plan-detail). */
export interface PlanFeatureLineage {
  feature: AIFeatureKey;
  enabled: boolean;
  capLabel: string;
  apps: EngineAppLineage[];
  agents: { key: string; name: string | null; missing: boolean }[];
  tools: { name: string; missing: boolean }[];
}

export interface SubscriptionPlan {
  // Identity
  id: string;
  code: string;
  name: string;
  description: string;

  // Type / state / billing
  plan_type: PlanType;
  state: PlanState;
  billing_cycle: PlanBillingCycle;

  // Money (Decimal coerced to number; null allowed for optional)
  base_price: number;
  currency: string;
  setup_fee: number | null;
  is_free: boolean;

  // Grace + dunning
  grace_period_soft_days: number;
  grace_period_hard_days: number;
  suspension_day: number;
  cancellation_day: number;

  // Feature matrices
  // Lectura: forma canonica de arreglo + forma de objeto legada (compat).
  feature_matrix: PlanIncludedItem[] | Record<string, unknown>;
  ai_feature_flags: AIFeatureFlags;
  /**
   * T9 — one row per AI capability of the plan (catalog in
   * `shared/constants/ai-capabilities.ts`). `cap_value` null = no limit.
   */
  ai_entitlements?: AIEntitlement[];
  /** P7.1 — Flujos limits (`null` = platform defaults; a `null` key = unlimited). */
  workflow_limits?: WorkflowLimitsValue | null;

  // Partner
  resellable: boolean;
  max_partner_margin_pct: number | null;

  // Promotional
  is_promotional: boolean;
  redemption_code: string | null;
  promo_rules: Record<string, unknown> | null;
  promo_priority: number;

  // Display
  is_popular: boolean;
  is_ai_plan: boolean;
  sort_order: number;
  is_default: boolean;

  /**
   * QUI-680b: emission of electronic documents and electronic payroll.
   * `true` included, `false` not included (emission blocked), `null` not
   * defined (never restricts).
   */
  electronic_emission_enabled: boolean | null;
  /**
   * QUI-1092: Vex integrated in the design editors (apps, pages and the
   * workflow editor). The AI workflow switch is the `feature_matrix` item
   * `flujos-automatizados-impulsados-con-ia`, not a field; «Diseñar con Vex»
   * in workflows needs both (QUI-1094).
   */
  vex_editor_enabled: boolean;
  /** QUI-1092: automatic journal entries of the business flows. */
  auto_accounting_enabled: boolean;
  /** QUI-1522: automatic validation of payments with AI; off by default. */
  auto_payment_validation_enabled: boolean;

  /**
   * QUI-1093: how many store-administration sessions (one per device) of a
   * store may be open at the same time. `null` = unlimited.
   */
  max_concurrent_sessions: number | null;

  /**
   * cuotas-ia-planes: AI tier badge and tokens per billing month. Week (35 %)
   * and 5 h (10 %) are derived by the backend, rounded down.
   */
  ai_tier: 'esencial' | 'potenciada' | 'turbo';
  ai_monthly_tokens: number;
  /** Tax percentage on the plan price (0-100). 0 = exempt. */
  tax_rate_pct: number;
  /** Terms and conditions accepted at checkout. `null` = no terms. */
  terms_text: string | null;
  /** Bumps by one every time `terms_text` changes (server-side). */
  terms_version: number;
  /** API plan: no AI (zero AI tokens; saving it with AI on is rejected). */
  is_api_plan: boolean;

  // Hierarchy / metadata (read-only)
  parent_plan_id: number | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;

  // Multi-cycle pricing + rich details (server-authoritative)
  details_md?: string;
  plan_group_code?: string;
  // All pricing rows of the plan group, returned by GET plans/:id
  pricings?: PlanPricing[];

  // Derived helpers (kept for legacy consumers like plan-card / plans table)
  slug: string;            // alias of code
  is_active: boolean;      // state === 'active'
  is_public: boolean;      // alias of resellable
  pricing: PlanPricing[];  // derived from base_price + billing_cycle + currency
  grace_threshold_days: number; // alias of grace_period_soft_days
}

export interface PlanPricing {
  id: string;
  billing_cycle: Extract<PlanBillingCycle, 'monthly' | 'quarterly' | 'semiannual' | 'annual'>;
  price: number;
  currency_code: string;
  is_default: boolean;
}

export interface PartnerOrganization {
  id: string;
  name: string;
  slug: string;
  email: string;
  is_partner: boolean;
  partner_margin_percent: number;
  partner_margin_cap: number | null;
  partner_override_pricing: Record<string, number>;
  total_referred_stores: number;
  total_earnings: number;
  pending_payout: number;
  state: string;
  created_at: string;
}

export interface PromotionalPlan {
  id: string;
  name: string;
  code: string;
  discount_percent: number;
  discount_amount: number | null;
  max_uses: number | null;
  used_count: number;
  valid_from: string;
  valid_until: string | null;
  applicable_plan_ids: string[];
  is_active: boolean;
  created_at: string;
}

export interface StoreSubscriptionQuery {
  page?: number;
  limit?: number;
  search?: string;
  state?: string;
  status?: string;
  plan_id?: number | string;
  billing_cycle?: string;
}

export interface StoreVoiceUsage {
  enabled: boolean;
  used_seconds: number;
}

export interface StoreSubscription {
  id: string;
  store_id: string;
  store_name: string;
  organization_name: string;
  plan_name: string;
  plan_id?: string;
  billing_cycle: string;
  price: number;
  currency_code: string;
  state?: string;
  status: 'active' | 'grace' | 'suspended' | 'cancelled' | 'trial' | 'pending_payment';
  current_period_start: string;
  current_period_end: string;
  grace_period_end: string | null;
  auto_renew: boolean;
  partner_id: string | null;
  partner_margin_amount: number;
  created_at: string;
  /** QUI-1297: consumo mensual compartido de voz de la tienda (en segundos). */
  voice_usage?: StoreVoiceUsage | null;
  raw?: any;
}

export interface SubscriptionPaymentRow {
  id: number;
  invoice_id: number;
  amount: number | string;
  currency: string;
  state: 'pending' | 'succeeded' | 'failed' | 'refunded' | 'partial_refund';
  /** wompi | manual | zero (written by backend subscription payment services) */
  payment_method: string | null;
  /** Gateway transaction id / bank reference; null while the payment is pending */
  gateway_reference: string | null;
  metadata?: Record<string, any> | null;
  paid_at: string | null;
  created_at: string;
  invoice?: {
    id: number;
    invoice_number: string;
    total: number | string;
    state: string;
    due_at?: string | null;
    store_subscription?: {
      id: number;
      store_id: number;
      plan?: {
        id: number;
        name: string;
        code: string;
        billing_cycle: string;
      } | null;
      store?: {
        id: number;
        name: string;
        organization_id: number;
        organizations?: { id: number; name: string } | null;
      } | null;
    } | null;
  };
}

export interface SubscriptionPaymentQuery {
  page?: number;
  limit?: number;
  search?: string;
  state?: string;
  provider?: string;
  from?: string;
  to?: string;
}

export interface DunningStatsResponse {
  grace_soft: number;
  grace_hard: number;
  suspended: number;
  blocked: number;
  pending_payment: number;
  total: number;
  total_overdue: number;
}

export interface DunningSubscription {
  id: string;
  store_id: string;
  store_name: string;
  organization_name: string;
  plan_name: string;
  price: number;
  currency_code: string;
  status: 'grace' | 'suspended';
  current_period_end: string;
  grace_period_end: string | null;
  days_overdue: number;
  payment_attempts: number;
  last_payment_attempt: string | null;
}

export interface PartnerPayout {
  id: string;
  partner_id: string;
  partner_name: string;
  period_start: string;
  period_end: string;
  total_amount: number;
  currency_code: string;
  store_count: number;
  status: 'pending' | 'approved' | 'rejected' | 'paid';
  approved_at: string | null;
  paid_at: string | null;
  created_at: string;
}

export interface SubscriptionEvent {
  id: string;
  subscription_id: string;
  event_type: string;
  description: string;
  metadata: Record<string, unknown>;
  created_at: string;
  user_id: string | null;
  user_name: string | null;
}

export interface SubscriptionStats {
  totalPlans: number;
  activePlans: number;
  totalSubscriptions: number;
  activeSubscriptions: number;
  graceSubscriptions: number;
  suspendedSubscriptions: number;
  totalPartners: number;
  totalMonthlyRevenue: number;
  currencyCode: string;
}

export interface PlanFormData {
  // Identity
  code: string;
  name: string;
  description: string;
  // Type / state / billing
  plan_type: PlanType;
  state: PlanState;
  billing_cycle: PlanBillingCycle;
  // Money
  base_price: number;
  currency: string;
  setup_fee: number | null;
  is_free: boolean;
  // Grace + dunning
  grace_period_soft_days: number;
  grace_period_hard_days: number;
  suspension_day: number;
  cancellation_day: number;
  // Partner
  resellable: boolean;
  max_partner_margin_pct: number | null;
  // Promotional
  is_promotional: boolean;
  redemption_code?: string | null;
  promo_priority: number;
  // Display
  is_popular: boolean;
  is_ai_plan: boolean;
  sort_order: number;
  is_default: boolean;
  // Feature matrices
  ai_feature_flags: AIFeatureFlags;
  // Escritura: siempre arreglo (el backend rechaza el objeto con 400).
  feature_matrix?: PlanIncludedItem[];
  // Pricing array (derived from base_price + billing_cycle + currency, kept for child cmp)
  pricing: PlanPricing[];
}

export interface CreatePlanDto {
  // Identity
  code: string;
  name: string;
  description?: string;
  // Type / state / billing
  plan_type: PlanType;
  state: PlanState;
  billing_cycle: PlanBillingCycle;
  // Money
  base_price: number;
  currency: string;
  setup_fee?: number | null;
  is_free?: boolean;
  // Grace + dunning
  grace_period_soft_days?: number;
  grace_period_hard_days?: number;
  suspension_day?: number;
  cancellation_day?: number;
  // Partner
  resellable?: boolean;
  max_partner_margin_pct?: number | null;
  // Promotional
  is_promotional?: boolean;
  redemption_code?: string | null;
  promo_priority?: number;
  // Display
  is_popular?: boolean;
  is_ai_plan?: boolean;
  sort_order?: number;
  is_default?: boolean;
  /** QUI-680b: tri-state; `null` = not defined (never restricts). */
  electronic_emission_enabled?: boolean | null;
  /** QUI-1092: plan switches; omitted = untouched. */
  vex_editor_enabled?: boolean;
  auto_accounting_enabled?: boolean;
  auto_payment_validation_enabled?: boolean;
  /** QUI-1093: `null` = unlimited concurrent sessions. */
  max_concurrent_sessions?: number | null;
  /** cuotas-ia-planes: AI tier and tokens per month; omitted = untouched. */
  ai_tier?: 'esencial' | 'potenciada' | 'turbo';
  ai_monthly_tokens?: number;
  /** Tax percentage (0-100); omitted = untouched (0 on create). */
  tax_rate_pct?: number;
  /** Terms text; `null`/blank = no terms. A change bumps the version. */
  terms_text?: string | null;
  /** API plan flag. */
  is_api_plan?: boolean;
  // Feature matrices
  ai_feature_flags?: AIFeatureFlags;
  /** T9 — full set of AI capability rows; omitted = untouched. */
  ai_entitlements?: AIEntitlement[];
  /** P7.1 — `null` clears the limits (defaults apply). */
  workflow_limits?: WorkflowLimitsValue | null;
  // Escritura: siempre arreglo (el backend rechaza el objeto con 400).
  feature_matrix?: PlanIncludedItem[];
}

export interface UpdatePlanDto extends Partial<CreatePlanDto> {}

export interface UpdatePartnerDto {
  is_partner?: boolean;
  partner_margin_percent?: number;
  partner_margin_cap?: number | null;
  partner_override_pricing?: Record<string, number>;
}

export interface CreatePromotionalDto {
  name: string;
  code: string;
  discount_percent: number;
  discount_amount: number | null;
  max_uses: number | null;
  valid_from: string;
  valid_until: string | null;
  applicable_plan_ids: string[];
}

export interface UpdatePromotionalDto extends Partial<CreatePromotionalDto> {}

export interface PayoutApprovalDto {
  status: 'approved' | 'rejected';
  notes?: string;
}

export type SubscriptionStatus = 'active' | 'grace' | 'suspended' | 'cancelled' | 'trial';
export type BillingCycle = PlanBillingCycle;

// ─── Dunning manual transition preview (S4.1) ───

export type DunningPreviewTargetState =
  | 'draft'
  | 'pending_payment'
  | 'trial'
  | 'active'
  | 'grace_soft'
  | 'grace_hard'
  | 'suspended'
  | 'blocked'
  | 'cancelled'
  | 'expired';

export interface DunningPreviewEmail {
  key: string;
  to: string;
  subject: string;
}

export interface DunningPreviewInvoice {
  id: number;
  invoice_number: string;
  state: string;
  total: number;
}

export interface DunningPreviewCommission {
  id: number;
  partner_org_id: number;
  amount: number;
  state: string;
}

export interface DunningPreviewSideEffects {
  emails_to_send: DunningPreviewEmail[];
  features_lost: string[];
  features_gained: string[];
  invoices_affected: DunningPreviewInvoice[];
  commissions_affected: DunningPreviewCommission[];
}

export interface DunningPreviewResponse {
  legal: boolean;
  current_state: DunningPreviewTargetState;
  target_state: DunningPreviewTargetState;
  side_effects: DunningPreviewSideEffects;
  warnings: string[];
}

// ─── Activar plan por consignación directa ───

export type ActivatePlanPaymentMethod =
  | 'consignacion'
  | 'transferencia'
  | 'efectivo'
  | 'otro';

export interface ActivateStorePlanDto {
  plan_id: number;
  amount?: string;
  payment_method?: ActivatePlanPaymentMethod;
  reference?: string;
  /** YYYY-MM-DD */
  paid_at?: string;
  notes?: string;
  /** YYYY-MM-DD */
  starts_at?: string;
  accept_partial_payment?: boolean;
}

export interface ActivateStorePlanResult {
  store_id: number;
  subscription_id: number;
  plan_id: number;
  plan_name: string;
  state: string;
  invoice_id: number | null;
  invoice_number: string | null;
  payment_id: number | null;
  amount_paid: string | null;
  period_start?: string;
  period_end?: string;
  invoice_total?: string | null;
}

export type ActivatePlanCycleState = 'active' | 'draft';

export interface ActivatePlanCycleOption {
  plan_id: number;
  code: string;
  billing_cycle: string;
  state: ActivatePlanCycleState;
  base_price: string;
  effective_price: string;
  margin_amount: string;
  fixed_surcharge: string;
  currency: string;
  is_free_effective: boolean;
  is_current: boolean;
}

export interface ActivatePlanGroupOption {
  group_code: string;
  name: string;
  description: string | null;
  plan_type: string;
  is_popular: boolean;
  sort_order: number;
  feature_matrix: any;
  ai_feature_flags: any;
  grace_period_soft_days: number | null;
  grace_period_hard_days: number | null;
  cycles: ActivatePlanCycleOption[];
}

export interface ActivatePlanCurrentSubscription {
  subscription_id: number;
  state: string;
  plan_id: number | null;
  plan_name: string | null;
  billing_cycle: string | null;
  current_period_start: string | null;
  current_period_end: string | null;
  pending_credit: string;
  open_invoices: { id: number; invoice_number: string; total: string }[];
  promotional_overlay: { plan_id: number; plan_name: string } | null;
  partner_override: {
    organization_id: number;
    margin_pct: string;
    fixed_surcharge: string | null;
  } | null;
}

export interface ActivatePlanOptions {
  store: { id: number; name: string };
  current: ActivatePlanCurrentSubscription | null;
  groups: ActivatePlanGroupOption[];
}

export type ActivatePlanWarningCode =
  | 'VOID_OPEN_INVOICES'
  | 'UNUSED_PERIOD_LOST'
  | 'PROMO_OVERLAY_KEPT'
  | 'TRIAL_CONVERSION'
  | 'SAME_PLAN_RENEWAL'
  | 'PARTNER_PRICING'
  | 'UNDERPAYMENT';

export interface ActivatePlanWarning {
  code: ActivatePlanWarningCode;
  message: string;
  data?: Record<string, any> | null;
}

export interface ActivatePlanPreviewRequest {
  plan_id: number;
  starts_at?: string;
  amount?: string;
}

export interface ActivatePlanPreview {
  plan_id: number;
  billing_cycle: string;
  is_free: boolean;
  period_start: string;
  period_end: string;
  effective_price: string;
  pending_credit_applied: string;
  invoice_total: string;
  amount_received: string;
  excess_to_credit: string;
  shortfall: string;
  change_kind: 'initial' | 'trial_conversion' | 'resubscribe';
  warnings: ActivatePlanWarning[];
}

/** P7.1 — `workflow_limits` of a plan; a missing key keeps the platform default, `null` is unlimited. */
export type WorkflowLimitsValue = Partial<
  Record<'monthly_instances' | 'monthly_http_calls' | 'storage_bytes', number | null>
>;
