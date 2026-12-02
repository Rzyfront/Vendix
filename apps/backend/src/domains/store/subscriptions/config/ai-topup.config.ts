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
 * invoice webhook ignores it, so a top-up can never touch an invoice. */
export const AI_TOPUP_REFERENCE_PREFIX = 'vendix_aitopup_';

/** A pending top-up with no gateway transaction found after this long was
 * never charged and is closed as failed. */
export const AI_TOPUP_PENDING_ORPHAN_MS = 60 * 60 * 1000;
