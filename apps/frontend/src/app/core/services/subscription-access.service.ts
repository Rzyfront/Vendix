import { Injectable, Signal, computed, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { SubscriptionFacade } from '../store/subscription';
import { environment } from '../../../environments/environment';

/**
 * Backend error codes that map to a paywall modal variant.
 *
 * Aligned with the `vendix-error-handling` registry and the
 * `vendix-subscription-gate` skill. Add new codes here ONLY when the backend
 * emits a matching `VendixHttpException`.
 */
export type PaywallCode =
  | 'SUBSCRIPTION_002_PENDING'
  | 'SUBSCRIPTION_002_NO_RECORD'
  | 'SUBSCRIPTION_003'
  | 'SUBSCRIPTION_004'
  | 'SUBSCRIPTION_005'
  | 'SUBSCRIPTION_006'
  | 'SUBSCRIPTION_007'
  | 'SUBSCRIPTION_008'
  | 'SUBSCRIPTION_009'
  // Plan retired from the catalog — the renewal could not run because the
  // store's plan was archived. Blocks with the same weight as the code it
  // replaces per state (008/009), but the store owes NOTHING.
  | 'SUBSCRIPTION_011'
  | 'PLAN_001'
  | 'TRIAL_001'
  // P7.1 — a Flows plan limit (requests, HTTP calls or storage of the month).
  | 'WORKFLOW_PLAN_LIMIT_REACHED'
  // Synthetic variants driven by the local subscription state (not by an
  // HTTP error). Used by `openPaywallForState()` so the panel can display
  // the same modal at-rest, before the user has triggered a blocked write.
  | 'STATE_NO_PLAN'
  | 'STATE_PENDING_PAYMENT'
  | 'STATE_GRACE_SOFT'
  | 'STATE_GRACE_HARD'
  | 'STATE_SUSPENDED'
  | 'STATE_BLOCKED'
  | 'STATE_CANCELLED'
  | 'STATE_EXPIRED'
  | 'STATE_PAYMENT_SUCCEEDED'
  // Billing-warning detection — warn-but-NOT-block reads. mora / grace /
  // suspend remain the canonical write-blocking mechanism; these variants
  // are informational and land the user on the PM-edit page so they can
  // tokenise a recurring credential or replace a failed one.
  | 'auto_renew_disabled_no_credential'
  | 'renewal_failed';

/**
 * Mirror of the backend `store_subscriptions.lock_reason` value that means
 * "we could not renew because this store's plan was retired from the catalog".
 *
 * REGLA DE NEGOCIO: a store locked for this reason does NOT owe money. Telling
 * it "suspendida por falta de pago" charges it with a debt it does not have —
 * that generates support tickets and destroys trust. The truthful code wins,
 * so every payment-framed copy must be swapped for the retired-plan copy when
 * this reason is present.
 *
 * Backend source of truth: `LOCK_REASON_PLAN_RETIRED` in
 * `apps/backend/src/domains/store/subscriptions/services/subscription-state.service.ts`.
 */
export const LOCK_REASON_PLAN_RETIRED = 'current_plan_unavailable_at_renewal';

/**
 * States whose payment-framed `STATE_*` variant must be replaced by the
 * truthful `SUBSCRIPTION_011` variant when `lock_reason` says the plan was
 * retired. Mirrors 1:1 the states where the backend `stateToMode()` swaps
 * 007/008/009 for 011 — no more, no less, so the retired-plan case is never
 * more (nor less) restrictive than the code it replaces.
 */
const PLAN_RETIRED_OVERRIDABLE_STATES: ReadonlySet<string> = new Set([
  'grace_soft',
  'grace_hard',
  'suspended',
  'blocked',
]);

/**
 * Machine-readable `lock_reason` tokens that must never be echoed verbatim in
 * user copy. Their meaning is already carried by a dedicated variant, so
 * appending "Motivo: <token>" would only leak an internal identifier.
 */
const MACHINE_LOCK_REASONS: ReadonlySet<string> = new Set([
  LOCK_REASON_PLAN_RETIRED,
]);

/**
 * Subscription states that, when surfaced inside the panel (e.g. on entering
 * `/admin/subscription`), should automatically open an informational paywall
 * modal. Maps 1:1 to a STATE_* variant in the catalog.
 */
export const STATE_PAYWALL_MAP: Record<string, PaywallCode> = {
  no_plan: 'STATE_NO_PLAN',
  pending_payment: 'STATE_PENDING_PAYMENT',
  grace_soft: 'STATE_GRACE_SOFT',
  grace_hard: 'STATE_GRACE_HARD',
  suspended: 'STATE_SUSPENDED',
  blocked: 'STATE_BLOCKED',
  cancelled: 'STATE_CANCELLED',
  canceled: 'STATE_CANCELLED',
  expired: 'STATE_EXPIRED',
};

/**
 * Optional payload that the backend appends to subscription gate exceptions
 * via the `details` field. Used to derive synthetic variant keys (e.g. split
 * `SUBSCRIPTION_002` into PENDING vs NO_RECORD) and to resolve dynamic CTA
 * routes (e.g. resume a pending checkout for a specific plan).
 */
export interface PaywallDetails {
  subscription_state?: string;
  plan_id?: number | null;
  has_record?: boolean;
  /** Optional administrative reason supplied by super-admin lock workflows. */
  lock_reason?: string | null;
  /** Optional ISO date when the grace period ends. */
  grace_period_end?: string | null;
  /** Optional human-readable plan name for inline interpolation. */
  plan_name?: string | null;
  /**
   * F7 — canonical AI feature key that triggered a `SUBSCRIPTION_005/006`
   * paywall (e.g. `streaming_chat`). Sent by the backend when available;
   * otherwise the paywall interceptor infers it from the request URL as a
   * fallback. Drives the "funcionalidad pedida" block and the upgrade
   * suggestion lookup — never hardcoded per plan.
   */
  feature?: string | null;
  /** P7.1 — which Flows limit was hit (`WORKFLOW_PLAN_LIMIT_REACHED`). */
  limit?: 'monthly_instances' | 'monthly_http_calls' | 'storage_bytes' | string;
  /** P7.1 — used / cap in the limit's unit (requests, calls or bytes). */
  used?: number;
  cap?: number | null;
  /** P7.1 — `YYYY-MM` for the monthly limits. */
  period?: string;
}

const GB_BYTES = 1024 ** 3;
const MB_BYTES = 1024 ** 2;

function formatCount(value: number): string {
  return new Intl.NumberFormat('es-CO', { maximumFractionDigits: 1 }).format(value);
}

/** Bytes in GB, or in MB below 1 GB so a small cap never reads "0 GB". */
function formatStorage(bytes: number): string {
  return bytes >= GB_BYTES
    ? `${formatCount(bytes / GB_BYTES)} GB`
    : `${formatCount(bytes / MB_BYTES)} MB`;
}

/**
 * P7.1 — the paywall sentence of a Flows limit, from the refusal `details`
 * ("Llegaste al límite de solicitudes de tu plan (3 de 3 este mes)"). Falls
 * back to a generic sentence when the details are missing, never invents a
 * number.
 */
export function workflowLimitCopy(details?: PaywallDetails): string {
  const used = details?.used;
  const cap = details?.cap;
  const known = typeof used === 'number' && typeof cap === 'number';
  switch (details?.limit) {
    case 'monthly_instances':
      return known
        ? `Llegaste al límite de solicitudes de tu plan (${formatCount(used)} de ${formatCount(cap)} este mes).`
        : 'Llegaste al límite de solicitudes de tu plan este mes.';
    case 'monthly_http_calls':
      return known
        ? `Llegaste al límite de llamadas HTTP de tu plan (${formatCount(used)} de ${formatCount(cap)} este mes).`
        : 'Llegaste al límite de llamadas HTTP de tu plan este mes.';
    case 'storage_bytes':
      return known
        ? `Llegaste al límite de almacenamiento de tu plan (${formatStorage(used)} de ${formatStorage(cap)}).`
        : 'Llegaste al límite de almacenamiento de tu plan.';
    default:
      return 'Llegaste a un límite de Flujos de tu plan.';
  }
}

/**
 * F7 — canonical display labels for AI feature keys. Labels only (no plan
 * data); plans always come from the live backend catalog. Shared by the
 * paywall modal ("funcionalidad pedida") and the usage UI.
 */
export const AI_FEATURE_LABELS: Record<string, string> = {
  text_generation: 'Generación de texto',
  streaming_chat: 'Chat en streaming',
  conversations: 'Conversaciones',
  tool_agents: 'Agentes con herramientas',
  rag_embeddings: 'RAG / Embeddings',
  async_queue: 'Procesamiento asíncrono',
  realtime_voice: 'Voz en tiempo real',
};

/**
 * F7 — one entry of the tenant AI usage snapshot (`GET
 * /store/subscriptions/usage`): units consumed in the current UTC period
 * vs the resolved plan cap (`null` = unlimited).
 */
export interface AiUsageEntry {
  used: number;
  cap: number | null;
  period: 'daily' | 'monthly';
}

/** Grupo de consumo IA que agrega el backend (`consumption[].group`). */
export type AiUsageGroupKey =
  | 'assistant'
  | 'vex'
  | 'text_generation'
  | 'jobs'
  | 'semantic_search'
  | 'voice';

export type AiUsageUnit = 'messages' | 'tokens' | 'jobs' | 'docs' | 'seconds';

/** Consumo real del mes por grupo, con su cuota del plan si aplica. */
export interface AiUsageGroupEntry {
  group: AiUsageGroupKey;
  calls: number;
  tokens: number;
  quota: {
    feature: string;
    used: number;
    cap: number | null;
    period: 'daily' | 'monthly';
    unit: AiUsageUnit;
  } | null;
}

/** `consumption === null` = el backend no pudo leer el consumo. */
export interface AiUsageReport {
  periodStart: string | null;
  consumption: AiUsageGroupEntry[] | null;
  /**
   * N7 — consumo por agente (mensajes, tokens y lectura en voz). Opcional: el
   * backend lo agrega al mismo endpoint; si falta, la UI oculta el bloque.
   */
  agent_usage?: AgentUsageMap;
  /**
   * cuotas-ia-planes (S5) — la bolsa única de IA de la tienda: 5 h, semana y
   * mes. Opcional: si falta (sin suscripción o lectura fallida) no hay medidor.
   */
  ai_pool?: AiPoolStatusView;
  /** La tienda tiene suscripción, pero el servidor no pudo leer su bolsa de IA. */
  ai_pool_unread?: true;
}

/** cuotas-ia-planes — one window of the store's AI pool. */
export interface AiPoolWindowView {
  key: 'window' | 'week' | 'month';
  tokens_used: number;
  tokens_cap: number;
  approx_messages_used: number;
  approx_messages_cap: number;
  percent: number;
  level: 'ok' | 'warning' | 'paused';
  /** ISO date when the window renews; `null` = 5 h window not started. */
  resets_at: string | null;
  /** Minutes left at the recent pace, only when it fills soon (QUI-1473). */
  full_in_minutes?: number | null;
}

/** cuotas-ia-planes — `ai_pool` of `GET /store/subscriptions/usage`. */
export interface AiPoolStatusView {
  tier: 'esencial' | 'potenciada' | 'turbo' | null;
  tier_label: string | null;
  tier_icon: string | null;
  windows: AiPoolWindowView[];
  level: 'ok' | 'warning' | 'paused';
  paused_by: 'window' | 'week' | 'month' | null;
  paused_until: string | null;
  warning: string | null;
  paused_message?: string;
  /** `topup`: the plan is full and the paid top-up keeps the AI on (r2 P2-1). */
  source?: 'plan' | 'topup';
  /** Live top-up balance; > 0 only when `source` is `topup`. */
  topup_tokens?: number;
}

/** QUI-1477 — what one use takes from the store's single AI balance. */
export interface AiPoolRateView {
  kind: 'image' | 'voice' | 'dictation' | 'classification';
  unit: 'image' | 'minute' | 'call';
  tokens: number;
  approx_messages: number;
}

/** Un medidor de consumo de un agente (cupo del plan vs usado). */
export interface AgentUsageMeter {
  /** 'vex.agent' | 'vex.model_tokens' | 'vex.voice_readout' | 'vexi.agent' | ... */
  capability_key: string;
  kind: 'messages' | 'tokens' | 'voice_seconds';
  /** 'Mensajes' | 'Tokens del modelo' | 'Lectura en voz' */
  label: string;
  unit: 'messages' | 'tokens' | 'seconds';
  period: 'daily' | 'monthly';
  used: number;
  /** `null` = sin límite. */
  cap: number | null;
  enabled: boolean;
}

export type AgentUsageMap = Record<
  'vex' | 'vexi',
  { enabled: boolean; meters: AgentUsageMeter[] }
>;

/**
 * F7 — plan summary for the upgrade modal, served by `GET
 * /store/subscriptions/upgrade-suggestion`. Public catalog data only.
 */
export interface UpgradePlanSummary {
  id: number;
  code: string;
  name: string;
  price: number;
  includes: string[];
}

export interface UpgradeSuggestion {
  feature: string;
  currentPlan: UpgradePlanSummary | null;
  suggestedPlan: (UpgradePlanSummary & { cta: string }) | null;
}

/**
 * Visual severity drives gradient, badge color and animation on
 * `<app-ai-paywall-modal>`. Decoupled from the backend code so the same
 * severity can be reused across different `PaywallCode`s.
 */
export type PaywallSeverity = 'critical' | 'warning' | 'info' | 'upsell' | 'success';

/**
 * Functional grouping of the variants — used to decide layout details such
 * as whether the benefits list is shown or what the default icon is.
 */
export type PaywallCategory =
  | 'upgrade'
  | 'feature-locked'
  | 'quota-exhausted'
  | 'payment-due'
  | 'trial-ended';

export interface PaywallVariant {
  /** Modal title shown in the header. */
  title: string;
  /** Default body text used when the backend does not provide a `message`. */
  description: string;
  /** Primary CTA label. */
  ctaLabel: string;
  /** Route the primary CTA should navigate to. */
  ctaRoute: string;
  /**
   * Optional resolver invoked when the CTA route depends on runtime details
   * (e.g. resuming a pending checkout for a specific plan id). When provided,
   * takes precedence over the static `ctaRoute`.
   */
  ctaRouteResolver?: (details: PaywallDetails) => string;
  /** Visual tone of the modal — controls colors, badge, and animations. */
  severity?: PaywallSeverity;
  /** Functional grouping — decides icon fallback and benefits visibility. */
  category?: PaywallCategory;
  /** Lucide icon name shown in the hero zone (overrides category default). */
  iconName?: string;
  /** Short label for the floating badge above the title (e.g. "Pago pendiente"). */
  badgeLabel?: string;
  /** Optional 3-4 short bullets reinforcing the upgrade value proposition. */
  benefits?: string[];
  /** Optional helper line under the description (e.g. "Recomendado: Plan Pro"). */
  recommendedPlanHint?: string;
  /** Override for the secondary CTA label (defaults to "Cerrar"). */
  secondaryCtaLabel?: string;
}

export interface PaywallState {
  code: PaywallCode;
  variant: PaywallVariant;
  message?: string;
  details?: PaywallDetails;
}

/**
 * Variant catalog. The interceptor passes one of these codes; everything else
 * is rendered by `<app-ai-paywall-modal>` from this configuration.
 */
const PAYWALL_VARIANTS: Record<PaywallCode, PaywallVariant> = {
  SUBSCRIPTION_002_PENDING: {
    title: 'Tu suscripción está pendiente de pago',
    description:
      'Iniciaste el checkout pero el pago no se completó. Retoma desde donde lo dejaste para activar tu plan.',
    ctaLabel: 'Retomar pago',
    ctaRoute: '/admin/subscription/plans',
    ctaRouteResolver: (details) =>
      details?.plan_id != null
        ? `/admin/subscription/checkout/${details.plan_id}`
        : '/admin/subscription/plans',
    severity: 'warning',
    category: 'payment-due',
    iconName: 'credit-card',
    badgeLabel: 'Pago pendiente',
    benefits: [
      'Tu carrito de plan sigue guardado',
      'Activación inmediata al confirmar pago',
    ],
    secondaryCtaLabel: 'Recordarme luego',
  },
  SUBSCRIPTION_002_NO_RECORD: {
    title: 'Activa Vendix para empezar',
    description:
      'Para crear productos y operar tu tienda, elige el plan que mejor se ajuste a tu negocio.',
    ctaLabel: 'Ver planes',
    ctaRoute: '/admin/subscription/plans',
    severity: 'upsell',
    category: 'upgrade',
    iconName: 'crown',
    badgeLabel: 'Activa tu plan',
    benefits: [
      'Prueba gratis disponible',
      'Cancela cuando quieras',
    ],
  },
  SUBSCRIPTION_004: {
    title: 'Activa tu suscripción',
    description: 'Tu tienda aún no tiene un plan activo. Elige uno y desbloquea todo el potencial de Vendix.',
    ctaLabel: 'Elegir plan',
    ctaRoute: '/admin/subscription/plans',
    severity: 'upsell',
    category: 'upgrade',
    iconName: 'crown',
    badgeLabel: 'Mejora tu plan',
    benefits: [
      'Inventario, ventas y POS sin límites',
      'IA integrada para automatizar tareas',
      'Soporte prioritario y onboarding guiado',
    ],
  },
  SUBSCRIPTION_005: {
    title: 'Función incluida en planes superiores',
    description: 'Esta función no está disponible en tu plan actual. Mejóralo para acceder a más herramientas.',
    ctaLabel: 'Mejorar plan',
    // F7 — el CTA de upgrade va al picker, donde el modal ya muestra el
    // siguiente plan sugerido con datos vivos del catálogo.
    ctaRoute: '/admin/subscription/picker',
    severity: 'info',
    category: 'feature-locked',
    iconName: 'lock',
    badgeLabel: 'Función bloqueada',
    benefits: [
      'Acceso completo a esta y otras funciones',
      'Más usuarios, almacenes y reportes',
      'Sin sobreprecios sorpresa',
    ],
  },
  SUBSCRIPTION_006: {
    title: 'Cuota de IA agotada',
    description: 'Has alcanzado el límite de IA de tu plan en este periodo. Mejora tu plan para seguir disfrutando.',
    ctaLabel: 'Ampliar mi plan',
    // F7 — mismo destino que 005: el picker con la sugerencia viva.
    ctaRoute: '/admin/subscription/picker',
    severity: 'warning',
    category: 'quota-exhausted',
    iconName: 'zap',
    badgeLabel: 'Cuota agotada',
  },
  SUBSCRIPTION_008: {
    title: 'Suscripción suspendida',
    description: 'Tu suscripción está suspendida por un pago pendiente. Regulariza ahora para retomar tu actividad sin perder datos.',
    ctaLabel: 'Pagar ahora',
    // Canonical recovery path: dunning-board exposes "Pagar ahora" which mints
    // a fresh Wompi widget via retry-payment and auto-registers the PM on
    // approval. The /payment page is only for managing already-saved methods.
    ctaRoute: '/admin/subscription/dunning',
    severity: 'critical',
    category: 'payment-due',
    iconName: 'alert-octagon',
    badgeLabel: 'Pago pendiente',
    secondaryCtaLabel: 'Recordarme luego',
  },
  SUBSCRIPTION_009: {
    title: 'Suscripción bloqueada',
    description: 'Tu suscripción ha sido bloqueada por falta de pago. Realiza el pago pendiente para reactivarla de inmediato.',
    ctaLabel: 'Pagar ahora',
    // Same as SUBSCRIPTION_008 — recover via dunning-board widget flow.
    ctaRoute: '/admin/subscription/dunning',
    severity: 'critical',
    category: 'payment-due',
    iconName: 'pause-circle',
    badgeLabel: 'Acceso bloqueado',
    secondaryCtaLabel: 'Recordarme luego',
  },
  // ── SUBSCRIPTION_011 — plan retired from the catalog (no debt) ────────────
  // Same blocking weight as the 008/009 variants above (severity 'critical'),
  // because the backend keeps mode/severity identical and only swaps the
  // reason. Everything else is deliberately different: the category is
  // 'upgrade' (not 'payment-due'), the CTA goes to the plan catalog instead of
  // the dunning board, and the copy never mentions a debt — this store owes
  // nothing. Accusing it of unpaid balance generates support tickets and
  // destroys trust; the truthful code wins.
  SUBSCRIPTION_011: {
    title: 'Tu plan fue retirado del catálogo',
    description:
      'El plan que usaba tu tienda salió del catálogo, así que no pudimos renovarlo. Elige un plan vigente y tu tienda vuelve a operar de inmediato, con todos tus datos intactos.',
    ctaLabel: 'Elegir un plan vigente',
    ctaRoute: '/admin/subscription/plans',
    severity: 'critical',
    category: 'upgrade',
    iconName: 'archive',
    badgeLabel: 'Plan retirado',
    benefits: [
      'Conservas tu catálogo, ventas e historial',
      'Se activa en cuanto eliges el plan nuevo',
      'Puedes cambiar de plan cuando quieras',
    ],
    secondaryCtaLabel: 'Cerrar',
  },
  TRIAL_001: {
    title: 'Tu trial ha terminado',
    description: 'Esperamos que hayas disfrutado tu periodo de prueba. Elige un plan para seguir creciendo con Vendix.',
    ctaLabel: 'Elegir mi plan',
    ctaRoute: '/admin/subscription/plans',
    severity: 'upsell',
    category: 'trial-ended',
    iconName: 'sparkles',
    badgeLabel: 'Trial finalizado',
    benefits: [
      'Mantén tus datos, configuración y catálogo',
      'Plan flexible: cambia o cancela cuando quieras',
      'Atención humana para acompañarte',
    ],
  },
  WORKFLOW_PLAN_LIMIT_REACHED: {
    title: 'Límite de Flujos alcanzado',
    description: 'Llegaste a un límite de Flujos de tu plan.',
    ctaLabel: 'Mejorar plan',
    ctaRoute: '/admin/subscription/plans',
    severity: 'warning',
    category: 'quota-exhausted',
    iconName: 'zap',
    badgeLabel: 'Límite del plan',
  },
  PLAN_001: {
    title: 'Explora nuestros planes',
    description: 'Revisa el catálogo y elige el plan que mejor se adapte a tu negocio.',
    ctaLabel: 'Ver planes',
    ctaRoute: '/admin/subscription/plans',
    severity: 'upsell',
    category: 'upgrade',
    iconName: 'crown',
    badgeLabel: 'Mejora tu plan',
  },
  // ── SUBSCRIPTION_003 — cancelled / expired (read-only retention) ──────────
  SUBSCRIPTION_003: {
    title: 'Tu suscripción finalizó',
    description:
      'Tu plan ya no está activo. Puedes consultar y exportar tus datos en modo lectura. Para volver a operar, reactiva con un plan nuevo.',
    ctaLabel: 'Reactivar suscripción',
    ctaRoute: '/admin/subscription/plans',
    severity: 'critical',
    category: 'trial-ended',
    iconName: 'alert-octagon',
    badgeLabel: 'Acceso limitado',
    secondaryCtaLabel: 'Continuar en lectura',
  },
  // ── SUBSCRIPTION_007 — past_due / grace banner (informational) ───────────
  SUBSCRIPTION_007: {
    title: 'Pago pendiente',
    description:
      'Tu última factura quedó sin pagar. Regulariza pronto para evitar restricciones de acceso.',
    ctaLabel: 'Pagar ahora',
    ctaRoute: '/admin/subscription/dunning',
    severity: 'warning',
    category: 'payment-due',
    iconName: 'credit-card',
    badgeLabel: 'Pago pendiente',
    secondaryCtaLabel: 'Recordarme luego',
  },
  // ── State-driven variants — opened from `openPaywallForState(state)` ────
  STATE_NO_PLAN: {
    title: 'Selecciona un plan',
    description:
      'Tu organización ya consumió el período de prueba. Para activar esta tienda, elige uno de nuestros planes.',
    ctaLabel: 'Ver planes',
    ctaRoute: '/admin/subscription/picker',
    severity: 'upsell',
    category: 'upgrade',
    iconName: 'sparkles',
    badgeLabel: 'Activa tu tienda',
    benefits: [
      'Inventario, ventas y POS sin límites',
      'IA integrada para automatizar tareas',
      'Cancela cuando quieras',
    ],
    secondaryCtaLabel: 'Cerrar',
  },
  STATE_PENDING_PAYMENT: {
    title: 'Confirmando tu pago',
    description:
      'Estamos esperando la confirmación de tu pago. Si ya pagaste, puede tardar unos segundos. Si no, retoma el cobro.',
    ctaLabel: 'Reintentar pago',
    ctaRoute: '/admin/subscription',
    severity: 'warning',
    category: 'payment-due',
    iconName: 'credit-card',
    badgeLabel: 'Pago en proceso',
    secondaryCtaLabel: 'Cerrar',
  },
  STATE_GRACE_SOFT: {
    title: 'Pago pendiente',
    description:
      'Tu última factura quedó sin pagar. Tienes algunos días para regularizar antes de que se restrinja el acceso a tu tienda.',
    ctaLabel: 'Pagar ahora',
    ctaRoute: '/admin/subscription/dunning',
    severity: 'warning',
    category: 'payment-due',
    iconName: 'alert-triangle',
    badgeLabel: 'Pago pendiente',
    secondaryCtaLabel: 'Recordarme luego',
  },
  STATE_GRACE_HARD: {
    title: 'Acceso restringido',
    description:
      'Tu factura sigue sin pagar y algunas funciones están limitadas. Regulariza pronto para evitar la suspensión completa.',
    ctaLabel: 'Pagar ahora',
    ctaRoute: '/admin/subscription/dunning',
    severity: 'critical',
    category: 'payment-due',
    iconName: 'alert-octagon',
    badgeLabel: 'Acceso limitado',
    secondaryCtaLabel: 'Recordarme luego',
  },
  STATE_SUSPENDED: {
    title: 'Tienda suspendida',
    description:
      'Tu tienda fue suspendida por falta de pago. Para restaurar el acceso, paga la factura pendiente o contacta a soporte.',
    ctaLabel: 'Pagar ahora',
    ctaRoute: '/admin/subscription/dunning',
    severity: 'critical',
    category: 'payment-due',
    iconName: 'pause-circle',
    badgeLabel: 'Suspendida',
    secondaryCtaLabel: 'Recordarme luego',
  },
  STATE_BLOCKED: {
    title: 'Acceso bloqueado',
    description:
      'Tu tienda fue bloqueada manualmente por nuestro equipo. Contacta a soporte para más información y restablecer el acceso.',
    ctaLabel: 'Contactar soporte',
    ctaRoute: '/admin/subscription/dunning',
    severity: 'critical',
    category: 'payment-due',
    iconName: 'shield-alert',
    badgeLabel: 'Bloqueada',
    secondaryCtaLabel: 'Cerrar',
  },
  STATE_CANCELLED: {
    title: 'Suscripción cancelada',
    description:
      'Tu suscripción fue cancelada. Puedes seguir consultando y exportando tus datos en modo lectura. Para volver a operar, reactiva con un plan.',
    ctaLabel: 'Reactivar suscripción',
    ctaRoute: '/admin/subscription/plans',
    severity: 'critical',
    category: 'trial-ended',
    iconName: 'x-circle',
    badgeLabel: 'Cancelada',
    secondaryCtaLabel: 'Continuar en lectura',
  },
  STATE_EXPIRED: {
    title: 'Tu plan expiró',
    description:
      'El período de tu plan terminó sin renovación. Reactiva tu tienda eligiendo un plan para continuar operando.',
    ctaLabel: 'Ver planes',
    ctaRoute: '/admin/subscription/plans',
    severity: 'critical',
    category: 'trial-ended',
    iconName: 'clock',
    badgeLabel: 'Plan expirado',
    secondaryCtaLabel: 'Cerrar',
  },
  // ── Payment confirmation success — celebratory transitional state ─────────
  // Auto-dismiss microinteraction shown briefly when polling detects the
  // subscription has transitioned from `pending_payment` to `active`. Both
  // CTAs are hidden by the modal template (see `showPrimaryCta()` /
  // `showSecondaryCta()`); the host schedules a `closePaywall()` after ~2.5s.
  STATE_PAYMENT_SUCCEEDED: {
    title: '¡Bienvenido a {planName}!',
    description: 'Tu plan está activo. Disfruta todas las funciones.',
    ctaLabel: '',
    ctaRoute: '/admin/subscription',
    severity: 'success',
    category: 'upgrade',
    iconName: 'check-circle',
    badgeLabel: 'Pago confirmado',
    secondaryCtaLabel: '',
  },
  // ── Billing-warning detection — warn-but-not-block reads ──────────────────
  // mora / grace / suspend remain the canonical write-blocking mechanism.
  // These variants are scoped to INFORM the user: the merchant keeps reading
  // while we route them to the PM-edit page where they can tokenise a
  // recurring credential or replace a failed one. `severity: 'warning'` keeps
  // the modal tone consistent with SUBSCRIPTION_007; the write gate never
  // opens these as block paywalls.
  auto_renew_disabled_no_credential: {
    title: 'Tu autopago no se pudo activar',
    description:
      'Agrega un método de pago para reactivar la renovación automática y evitar la interrupción del servicio.',
    ctaLabel: 'Agregar método de pago',
    ctaRoute: '/admin/subscription/payment',
    severity: 'warning',
    category: 'payment-due',
    iconName: 'alert-triangle',
    badgeLabel: 'Auto-pago',
    benefits: [
      'Mantén tu suscripción activa sin renovaciones manuales',
      'El cargo recurrente se reintenta automáticamente al guardar la tarjeta',
      'Evita que la tienda caiga en mora por un cargo perdido',
    ],
    secondaryCtaLabel: 'Más tarde',
  },
  renewal_failed: {
    title: 'Tu renovación automática falló',
    description:
      'El cobro automático no pudo completarse. Actualiza tu método de pago para evitar la interrupción del servicio.',
    ctaLabel: 'Actualizar método de pago',
    ctaRoute: '/admin/subscription/payment',
    severity: 'warning',
    category: 'payment-due',
    iconName: 'alert-octagon',
    badgeLabel: 'Renovación',
    benefits: [
      'Reanuda la renovación automática al confirmar el nuevo método',
      'Conservas los días de plan ya consumidos',
      'Evitas la entrada a mora o suspensión por un cargo fallido',
    ],
    secondaryCtaLabel: 'Más tarde',
  },
};

/**
 * Central service that brokers feature access checks and the paywall modal.
 *
 * - `canUseAI` / `aiBlockReason`: derived signals consumed by `MenuFilterService`
 *   and other UI gating points.
 * - `openPaywall(code, message?, details?)`: idempotent — opening twice while a modal is
 *   already on screen is a no-op (deduped via `isOpen` signal).
 * - `paywallState` / `isPaywallOpen`: read-only signals consumed by the global
 *   `<app-ai-paywall-modal>` mounted in each admin layout.
 */
@Injectable({ providedIn: 'root' })
export class SubscriptionAccessService {
  private facade = inject(SubscriptionFacade);
  private router = inject(Router);
  /**
   * F7 — opcional a propósito: los specs históricos del servicio se
   * instancian sin provider HTTP y solo ejercitan el catálogo de variants.
   * En la app `HttpClient` siempre existe (root). Los métodos F7 degradan
   * a `{}`/`null` cuando no hay cliente en lugar de lanzar.
   */
  private http = inject(HttpClient, { optional: true });

  /** Tracks whether a paywall modal is currently displayed (dedupe). */
  private readonly isOpen = signal(false);
  private readonly state = signal<PaywallState | null>(null);

  /**
   * F7 — sugerencia viva de upgrade para el paywall 005/006 (plan actual +
   * siguiente plan que cubre la feature pedida, desde el catálogo del
   * backend — nunca hardcodeado). Lectura síncrona para el modal; se carga
   * con `loadUpgradeSuggestion()` y se limpia en `closePaywall()`.
   */
  readonly suggestion = signal<UpgradeSuggestion | null>(null);
  readonly suggestionFeature = signal<string | null>(null);
  readonly suggestionLoading = signal(false);

  /** Public read-only view of the current paywall state. */
  readonly paywallState: Signal<PaywallState | null> = this.state.asReadonly();
  readonly isPaywallOpen: Signal<boolean> = this.isOpen.asReadonly();

  canUseAI(featureKey: string): Signal<boolean> {
    return computed(() => {
      const matrix = this.facade.featureMatrix();
      const feature = matrix[featureKey];
      if (!feature?.enabled) return false;
      const status = this.facade.status();
      return ['active', 'trialing'].includes(status);
    });
  }

  aiBlockReason(featureKey: string): Signal<string | null> {
    return computed(() => {
      const matrix = this.facade.featureMatrix();
      const feature = matrix[featureKey];
      if (!feature) return 'Feature not available';
      if (!feature.enabled) return 'Not included in plan';
      return null;
    });
  }

  /**
   * Open the paywall modal for the given backend `error_code`.
   *
   * Deduplicated — if a modal is already open, additional calls are ignored.
   * Unknown codes fall back to a generic plan variant so the user always sees
   * actionable UI.
   *
   * `details` is the optional payload that the backend appends to subscription
   * gate exceptions; it lets the service derive a synthetic variant key for
   * codes that have multiple visual flavors (e.g. `SUBSCRIPTION_002` splits
   * into PENDING vs NO_RECORD based on `subscription_state` / `has_record`).
   */
  openPaywall(code: string, message?: string, details?: PaywallDetails): void {
    if (this.isOpen()) {
      return;
    }

    // Derive a synthetic variant key only for codes that have multiple
    // visual flavors. Today only SUBSCRIPTION_002 splits — other codes pass
    // through untouched.
    let variantKey: string = code;
    if (code === 'SUBSCRIPTION_002') {
      variantKey =
        details?.subscription_state === 'pending_payment'
          ? 'SUBSCRIPTION_002_PENDING'
          : 'SUBSCRIPTION_002_NO_RECORD';
    }

    const knownCode = (PAYWALL_VARIANTS as Record<string, PaywallVariant>)[variantKey]
      ? (variantKey as PaywallCode)
      : 'PLAN_001';
    const baseVariant = PAYWALL_VARIANTS[knownCode];
    const variant =
      knownCode === 'WORKFLOW_PLAN_LIMIT_REACHED'
        ? { ...baseVariant, description: workflowLimitCopy(details) }
        : this.interpolateVariant(baseVariant, details);
    this.state.set({
      code: knownCode,
      variant,
      // The sentence of the limit is built here from the numbers, so the
      // backend message never overrides it.
      message: knownCode === 'WORKFLOW_PLAN_LIMIT_REACHED' ? undefined : message,
      details,
    });
    this.isOpen.set(true);
  }

  /**
   * Open the paywall modal informationally, driven by the local subscription
   * state (e.g. on entering `/admin/subscription` while in `no_plan` /
   * `suspended` / `cancelled`). Bypasses HTTP error codes and uses the
   * `STATE_*` variant catalog.
   *
   * Returns silently when the state has no associated variant (active /
   * trial) — the panel renders normally with no modal on top.
   *
   * Deduped via `isOpen` so multiple effect runs do not stack modals.
   */
  openPaywallForState(state: string | null | undefined, details?: PaywallDetails): void {
    if (!state) return;
    // A retired plan must not be dressed up as a payment problem: the
    // `STATE_SUSPENDED` / `STATE_BLOCKED` / `STATE_GRACE_*` copy all blame an
    // unpaid invoice, and this store owes nothing. Same states the backend
    // remaps, same blocking weight — only the stated reason changes.
    const variantKey =
      this.planRetiredVariantFor(state, details) ?? STATE_PAYWALL_MAP[state];
    if (!variantKey) return;
    if (this.isOpen()) return;

    const baseVariant = PAYWALL_VARIANTS[variantKey];
    const enrichedDetails: PaywallDetails = {
      subscription_state: state,
      ...(details ?? {}),
    };
    this.state.set({
      code: variantKey,
      variant: this.interpolateVariant(baseVariant, enrichedDetails),
      details: enrichedDetails,
    });
    this.isOpen.set(true);
  }

  /**
   * Open the celebratory payment-success microinteraction. Used by the
   * subscription panel right after polling detects a `pending_payment →
   * active` transition. The host is responsible for scheduling the
   * auto-dismiss (typically ~2.5s) — this method only sets the variant.
   *
   * Bypasses the `isOpen` dedupe so the success state can replace any
   * previously open paywall (e.g. the warning shown while waiting).
   */
  openPaywallForPaymentSuccess(planName: string | null | undefined): void {
    const safeName = (planName ?? '').toString().trim() || 'tu plan';
    const baseVariant = PAYWALL_VARIANTS.STATE_PAYMENT_SUCCEEDED;
    const variant: PaywallVariant = {
      ...baseVariant,
      title: baseVariant.title.replace('{planName}', safeName),
    };
    this.state.set({
      code: 'STATE_PAYMENT_SUCCEEDED',
      variant,
      details: { plan_name: safeName },
    });
    this.isOpen.set(true);
  }

  /**
   * Resolve the truthful retired-plan variant for a state-driven paywall, or
   * `null` when the lock has nothing to do with a retired plan (in which case
   * the regular `STATE_PAYWALL_MAP` entry applies untouched).
   */
  private planRetiredVariantFor(
    state: string,
    details?: PaywallDetails,
  ): PaywallCode | null {
    const lock = (details?.lock_reason ?? '').toString().trim();
    if (lock !== LOCK_REASON_PLAN_RETIRED) return null;
    return PLAN_RETIRED_OVERRIDABLE_STATES.has(state)
      ? 'SUBSCRIPTION_011'
      : null;
  }

  /**
   * Inject runtime details (lock_reason, grace_period_end, plan_name) into
   * the variant copy so messages are concrete instead of generic. Returns a
   * new object — never mutates the catalog entry.
   *
   * Free-text lock reasons (super-admin lock workflows) are appended as
   * "Motivo: …". Machine tokens are not: their meaning already lives in a
   * dedicated variant, and echoing the raw identifier would show the merchant
   * an internal string instead of an explanation.
   */
  private interpolateVariant(
    base: PaywallVariant,
    details?: PaywallDetails,
  ): PaywallVariant {
    if (!details) return base;
    const lock = (details.lock_reason ?? '').toString().trim();
    if (!lock || MACHINE_LOCK_REASONS.has(lock)) return base;
    return {
      ...base,
      description: `${base.description} Motivo: ${lock}.`,
    };
  }

  /** Close the paywall without performing the CTA navigation. */
  closePaywall(): void {
    this.isOpen.set(false);
    this.state.set(null);
    // F7 — la sugerencia pertenece al paywall que se cierra; limpiarla evita
    // mostrar el plan de un bloqueo anterior en el siguiente modal.
    this.suggestion.set(null);
    this.suggestionFeature.set(null);
    this.suggestionLoading.set(false);
  }

  /** Trigger the variant CTA — navigate to the plan / payment route, then close. */
  triggerCta(): void {
    const current = this.state();
    if (current) {
      const route = current.variant.ctaRouteResolver
        ? current.variant.ctaRouteResolver(current.details ?? {})
        : current.variant.ctaRoute;
      void this.router.navigateByUrl(route);
    }
    this.closePaywall();
  }

  /**
   * Legacy resolver kept for backwards compatibility. The previous Promise-
   * based flow has been replaced by signal-driven UI; this method now just
   * routes the action to the appropriate finish handler.
   */
  resolvePaywall(action: 'upgrade' | 'pay' | 'dismiss'): void {
    if (action === 'dismiss') {
      this.closePaywall();
      return;
    }
    this.triggerCta();
  }

  /**
   * F7 — uso IA del tenant (`GET /store/subscriptions/usage`): usado/límite
   * por feature del periodo UTC vigente. Lo consume "Mi suscripción → Uso
   * IA" para las barras. Nunca lanza al llamante: ante error retorna `{}`.
   */
  async getAiUsage(): Promise<Record<string, AiUsageEntry>> {
    if (!this.http) return {};
    try {
      const res = await firstValueFrom(
        this.http.get<{ success: boolean; data: { features: Record<string, AiUsageEntry> } }>(
          `${environment.apiUrl}/store/subscriptions/usage`,
        ),
      );
      return res?.data?.features ?? {};
    } catch {
      return {};
    }
  }

  /**
   * Consumo real por grupo de funciones IA del mes (`GET
   * /store/subscriptions/usage`, campos `period_start` y `consumption`).
   * Nunca lanza al llamante: ante error retorna `consumption: null`.
   */
  async getAiUsageReport(): Promise<AiUsageReport> {
    const empty: AiUsageReport = { periodStart: null, consumption: null };
    if (!this.http) return empty;
    try {
      const res = await firstValueFrom(
        this.http.get<{
          success: boolean;
          data: {
            features?: Record<string, unknown> | null;
            period_start?: string | null;
            consumption?: AiUsageGroupEntry[] | null;
            agent_usage?: AgentUsageMap;
            ai_pool?: AiPoolStatusView;
          };
        }>(`${environment.apiUrl}/store/subscriptions/usage`),
      );
      // Sin suscripción llegan vacías las funciones y no viene `agent_usage`.
      const subscribed =
        !!res?.data?.agent_usage || Object.keys(res?.data?.features ?? {}).length > 0;
      return {
        periodStart: res?.data?.period_start ?? null,
        consumption: res?.data?.consumption ?? null,
        ...(res?.data?.agent_usage ? { agent_usage: res.data.agent_usage } : {}),
        ...(res?.data?.ai_pool ? { ai_pool: res.data.ai_pool } : {}),
        ...(subscribed && !res?.data?.ai_pool ? { ai_pool_unread: true as const } : {}),
      };
    } catch {
      return empty;
    }
  }

  /**
   * QUI-1477 — equivalencias vigentes del saldo de IA (`GET
   * /store/subscriptions/usage/ai-rates`). Nunca lanza: sin respuesta, `[]`.
   */
  async getAiPoolRates(): Promise<AiPoolRateView[]> {
    if (!this.http) return [];
    try {
      const res = await firstValueFrom(
        this.http.get<{ data?: AiPoolRateView[] }>(
          `${environment.apiUrl}/store/subscriptions/usage/ai-rates`,
        ),
      );
      return res?.data ?? [];
    } catch {
      return [];
    }
  }

  /**
   * F7 — carga la sugerencia de upgrade para la feature pedida (`GET
   * /store/subscriptions/upgrade-suggestion?feature=`). Fire-and-forget
   * para el interceptor: actualiza `suggestion` cuando responde y nunca
   * lanza (el modal base ya está abierto con el copy del catálogo).
   */
  loadUpgradeSuggestion(feature?: string | null): void {
    const key = (feature ?? '').toString().trim();
    if (!key || !this.http) return;
    this.suggestionFeature.set(key);
    this.suggestionLoading.set(true);
    void firstValueFrom(
      this.http.get<{ success: boolean; data: UpgradeSuggestion }>(
        `${environment.apiUrl}/store/subscriptions/upgrade-suggestion`,
        { params: { feature: key } },
      ),
    )
      .then((res) => {
        // Ignora respuestas tardías de un paywall ya cerrado o reemplazado.
        if (this.suggestionFeature() !== key) return;
        this.suggestion.set(res?.data ?? null);
      })
      .catch(() => {
        if (this.suggestionFeature() !== key) return;
        this.suggestion.set(null);
      })
      .finally(() => {
        if (this.suggestionFeature() === key) {
          this.suggestionLoading.set(false);
        }
      });
  }
}
