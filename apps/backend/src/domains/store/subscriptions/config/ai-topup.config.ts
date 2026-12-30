/**
 * Cuotas de IA T7 / QUI-1475 — rules of the paid AI top-ups.
 *
 * Sizes, prices and validity live in `ai_topup_offers` (edited by the super
 * admin, read by `AiTopupOffersService`), never here and never in the client.
 */

/** How a top-up is paid: the saved card or Wompi's window (PSE, Nequi...). */
export const AI_TOPUP_PAYMENT_METHODS = ['card', 'checkout'] as const;
export type AiTopupPaymentMethod = (typeof AI_TOPUP_PAYMENT_METHODS)[number];

/** QUI-1531 — given by Vendix as a reward: nothing was charged, no invoice. */
export const AI_TOPUP_REWARD_METHOD = 'reward';

/** Limits of what the super admin may save (`tokens` is a 32-bit column). */
export const AI_TOPUP_OFFER_LIMITS = Object.freeze({
  min_tokens: 1_000_000,
  max_tokens: 2_000_000_000,
  min_price: 1_500,
  max_price: 10_000_000,
  max_validity_days: 365,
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
 * A closed window payment (rejected, abandoned, expired) can still be approved
 * by the bank: the cron keeps asking for it this long. The webhook and the
 * panel have no limit. It is also the most a payment the bank never settles
 * keeps the store from paying another top-up.
 */
export const AI_TOPUP_LATE_APPROVAL_MS = 3 * 24 * 60 * 60 * 1000;

/** Closed window payments re-checked per cron tick, least recent first. */
export const AI_TOPUP_LATE_APPROVAL_BATCH = 20;

/** Closed window payments of the store asked for before selling another one. */
export const AI_TOPUP_LATE_CHECK_BEFORE_SALE = 10;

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

/** A lookup at Wompi slower than this counts as «could not be asked» (QUI-1475). */
export const AI_TOPUP_LOOKUP_TIMEOUT_MS = 10_000;

// ── QUI-1502: electronic invoice of each top-up ───────────────────────

/** `platform_settings` row with the switch. Without it, nothing is invoiced. */
export const AI_TOPUP_INVOICING_SETTINGS_KEY = 'ai_topup_invoicing';

/**
 * How VAT is declared inside the published price: not taxed (like the plans),
 * or 19 % already included. The super admin picks it; nothing is assumed.
 */
export const AI_TOPUP_VAT_TREATMENTS = ['excluded', 'included_19'] as const;
export type AiTopupVatTreatment = (typeof AI_TOPUP_VAT_TREATMENTS)[number];

/** A top-up was credited or returned and its invoice row has work to do. */
export const AI_TOPUP_INVOICE_DUE_EVENT = 'ai_topup.invoice_due';
