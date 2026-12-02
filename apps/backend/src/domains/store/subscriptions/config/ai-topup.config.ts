/**
 * Cuotas de IA T7 — single source of truth for the paid AI top-up offer.
 *
 * R10/R18: 100.000.000 tokens for $25.000 COP, charged with the same payment
 * method as the store's subscription. R28: each top-up expires 30 days after
 * its own purchase. Change these values here only; backend and the panel
 * (via `GET store/subscriptions/ai-topups`) read them from this object.
 */
export interface AiTopupOffer {
  /** Tokens credited per top-up. */
  tokens: number;
  /** Price in `currency` (COP, whole pesos). */
  price: number;
  currency: string;
  /** Days each top-up lives after its own confirmed purchase. */
  validity_days: number;
}

export const AI_TOPUP_OFFER: Readonly<AiTopupOffer> = Object.freeze({
  tokens: 100_000_000,
  price: 25_000,
  currency: 'COP',
  validity_days: 30,
});

/** Wompi reference prefix. Not SaaS-invoice shaped on purpose: the platform
 * webhook routes it to `AiTopupService` BEFORE the SaaS validator, so a
 * top-up can never touch an invoice. */
export const AI_TOPUP_REFERENCE_PREFIX = 'vendix_aitopup_';

/** A pending top-up with no gateway transaction found after this long was
 * never charged and is closed as failed. */
export const AI_TOPUP_PENDING_ORPHAN_MS = 60 * 60 * 1000;

/** The cron only reconciles pending rows older than this, so it never races
 * a purchase whose charge request is still in flight. */
export const AI_TOPUP_RECONCILE_MIN_AGE_MS = 2 * 60 * 1000;

/** Pending rows reconciled per cron tick (one gateway lookup each). */
export const AI_TOPUP_RECONCILE_BATCH = 50;

/**
 * Subscription states that may buy a top-up: the ones whose AI access is not
 * blocked by `SubscriptionAccessService` (active, trial, the grace states and
 * the transient pending_payment). Suspended, blocked, cancelled, expired,
 * draft and no_plan stores could not use the tokens they would be paying for.
 */
export const AI_TOPUP_ALLOWED_SUBSCRIPTION_STATES: ReadonlySet<string> =
  new Set(['trial', 'active', 'grace_soft', 'grace_hard', 'pending_payment']);

/** Why a credited top-up stopped counting (P2-2). */
export const AI_TOPUP_REVERSAL_REASONS = [
  'voided',
  'refunded',
  'chargeback',
] as const;
export type AiTopupReversalReason = (typeof AI_TOPUP_REVERSAL_REASONS)[number];
