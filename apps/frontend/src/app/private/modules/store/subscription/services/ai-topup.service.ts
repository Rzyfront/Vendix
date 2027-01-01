import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import type { WompiWidgetConfig } from '../../../../../core/services/wompi-checkout.service';
import { ApiResponse } from '../interfaces/store-subscription.interface';
import type { BillingProfile } from './store-subscription.service';

/**
 * Cuotas de IA T7 / QUI-1475 — paid AI token top-ups.
 * Mirrors `apps/backend/src/domains/store/subscriptions/services/ai-topup.service.ts`.
 */

/** A plan whose cycle costs a bit more and gives more tokens than the top-up. */
export interface AiTopupBetterPlan {
  plan_code: string;
  plan_name: string;
  billing_cycle: string;
  /** Paid the day of the change; a new cycle starts that day. */
  today_price: number;
  /** From the next cycle on, on top of today's plan. */
  extra_price: number;
  extra_tokens: number;
  /** Kept today against the top-up; 0 when changing costs the same or more. */
  price_saved: number;
  tokens_gained: number;
}

export interface AiTopupOffer {
  code: string;
  name: string;
  tokens: number;
  price: number;
  currency: string;
  validity_days: number;
  version: number;
  better_plan: AiTopupBetterPlan | null;
}

/** `checkout`: Wompi's window (PSE, Nequi...). */
export type AiTopupPaymentMethod = 'card' | 'checkout';
/** QUI-1531 — given by Vendix as a reward: nothing was charged. */
export const AI_TOPUP_REWARD_METHOD = 'reward';

/** `reversed`: paid, then voided/refunded/charged back (tokens no longer count). */
export type AiTopupState = 'pending' | 'paid' | 'failed' | 'reversed';

/** QUI-1502 — Vendix's invoice of a top-up. `in_process`: still being issued. */
export interface AiTopupInvoice {
  status: 'in_process' | 'issued' | 'credited';
  number: string | null;
  credit_note_number: string | null;
}

export type AiTopupDocument = 'invoice' | 'credit_note';

export interface AiTopup {
  id: number;
  state: AiTopupState;
  tokens_purchased: number;
  tokens_used: number;
  tokens_remaining: number;
  amount: number;
  currency: string;
  purchased_at: string | null;
  expires_at: string | null;
  created_at: string;
  failure_reason: string | null;
  validity_days: number;
  payment_method: AiTopupPaymentMethod | typeof AI_TOPUP_REWARD_METHOD;
  gateway_payment_method: string | null;
  expired: boolean;
  /** Window payment not finished yet: nothing was charged. */
  awaiting_payment: boolean;
  /** Wompi could not be asked: it may already be paid. */
  payment_unverified: boolean;
  idempotency_key: string;
  /** Wompi's window, only while the payment is left to finish. */
  checkout?: WompiWidgetConfig;
  /** Only in the history; `null` when Vendix does not invoice it. */
  invoice?: AiTopupInvoice | null;
}

export interface AiTopupBalance {
  tokens: number;
  next_expires_at: string | null;
}

export interface AiTopupSummary {
  offers: AiTopupOffer[];
  saved_card: { brand: string | null; last4: string | null } | null;
  balance: AiTopupBalance;
  topups: AiTopup[];
  /** Vendix invoices top-ups and this store's billing data is incomplete. */
  billing_data_required?: boolean;
}

export interface AiTopupHistoryPage {
  data: AiTopup[];
  meta: { total: number };
}

/** Backend error when the subscription has no chargeable saved card. */
export const AI_TOPUP_NO_CARD_ERROR = 'AI_TOPUP_001';
/** The billing data is missing or wrong: nothing was charged. */
export const AI_TOPUP_BILLING_DATA_ERRORS: readonly string[] = [
  'SUBSCRIPTION_FISCAL_001',
  'SUBSCRIPTION_FISCAL_002',
];
const UNANSWERED_KEY = 'vendix.ai-topup.unanswered';
const UNANSWERED_ID_KEY = 'vendix.ai-topup.unanswered-id';

/** The size was turned off or changed after the screen loaded. */
export const AI_TOPUP_OFFER_CHANGED_ERRORS: readonly string[] = ['AI_TOPUP_005', 'AI_TOPUP_006'];
/** `failure_reason` when Wompi says the saved card is gone or revoked. */
export const AI_TOPUP_CARD_REVOKED_REASON = 'payment_source_revoked';
/** Closed without a rejection: left by the person, or paid for another amount. */
export const AI_TOPUP_NOT_REJECTED_REASONS: readonly string[] = ['abandoned', 'amount_mismatch'];
/** Closed because nobody ever paid it: the bank did not reject anything. */
export const AI_TOPUP_NEVER_PAID_REASON = 'no_gateway_transaction';
/** Closed because the bank never answered; a late approval still adds the tokens. */
export const AI_TOPUP_BANK_TIMEOUT_REASON = 'bank_timeout';

/** Approximate tokens per message shown to the customer (R26: 50 M ≈ 250). */
export const AI_TOKENS_PER_MESSAGE = 200_000;

@Injectable({ providedIn: 'root' })
export class AiTopupService {
  private http = inject(HttpClient);
  private readonly baseUrl = `${environment.apiUrl}/store/subscriptions/ai-topups`;

  /** Sizes on sale, live balance and live/in-flight top-ups (confirms pending ones). */
  getSummary(): Observable<ApiResponse<AiTopupSummary>> {
    return this.http.get<ApiResponse<AiTopupSummary>>(this.baseUrl);
  }

  getHistory(page: number, limit: number): Observable<AiTopupHistoryPage> {
    return this.http.get<AiTopupHistoryPage>(`${this.baseUrl}/history`, {
      params: { page, limit },
    });
  }

  /**
   * Buys one size with the saved card, or gets Wompi's window to pay it. Reuse
   * the same `idempotencyKey` on retries of the same intent: the backend never
   * charges twice for one key. The price is the server's; `version` only tells
   * which one the person saw.
   */
  purchase(
    idempotencyKey: string,
    offer: Pick<AiTopupOffer, 'code' | 'version'>,
    paymentMethod: AiTopupPaymentMethod,
    billingProfile?: BillingProfile,
  ): Observable<ApiResponse<AiTopup>> {
    return this.http.post<ApiResponse<AiTopup>>(this.baseUrl, {
      idempotency_key: idempotencyKey,
      offer_code: offer.code,
      offer_version: offer.version,
      payment_method: paymentMethod,
      return_url: this.returnUrl(),
      ...(billingProfile ? { billing_profile: billingProfile } : {}),
    });
  }

  /** PDF of the invoice of a top-up, or of the credit note of a returned one. */
  downloadDocument(id: number, document: AiTopupDocument): Observable<Blob> {
    return this.http.get(`${this.baseUrl}/${id}/invoice/pdf`, {
      params: { document },
      responseType: 'blob',
    });
  }

  /** Re-checks a top-up with the payment gateway. */
  confirm(id: number): Observable<ApiResponse<AiTopup>> {
    return this.http.post<ApiResponse<AiTopup>>(`${this.baseUrl}/${id}/confirm`, {
      return_url: this.returnUrl(),
    });
  }

  /**
   * Leaves an unfinished PSE/Nequi payment to start another one. If the bank is
   * already working on it, it stays pending: only one top-up is paid at a time.
   */
  abandon(id: number): Observable<ApiResponse<AiTopup>> {
    return this.http.post<ApiResponse<AiTopup>>(`${this.baseUrl}/${id}/abandon`, {});
  }

  /**
   * The key of a purchase whose end the person has not seen: its answer never
   * arrived (network down, page left) or the bank had not confirmed it yet.
   * Kept for the tab, so opening again shows how it ended before offering
   * another one.
   */
  unanswered(): string | null {
    try {
      return sessionStorage.getItem(UNANSWERED_KEY);
    } catch {
      return null;
    }
  }

  /** Its id, once the server gave it one: a rejected purchase is asked by id. */
  unansweredId(): number | null {
    try {
      return Number(sessionStorage.getItem(UNANSWERED_ID_KEY)) || null;
    } catch {
      return null;
    }
  }

  setUnanswered(key: string | null, id: number | null = null): void {
    try {
      if (key) sessionStorage.setItem(UNANSWERED_KEY, key);
      else sessionStorage.removeItem(UNANSWERED_KEY);
      if (key && id) sessionStorage.setItem(UNANSWERED_ID_KEY, String(id));
      else sessionStorage.removeItem(UNANSWERED_ID_KEY);
    } catch {
      // Storage off: the purchase works the same.
    }
  }

  /** Where the bank sends the person back; the server adds `?recarga=<id>`. */
  private returnUrl(): string {
    return `${window.location.origin}/admin/subscription`;
  }
}

/** One key per purchase intent (a size and a way to pay). */
export function newAiTopupIdempotencyKey(): string {
  const random =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().replace(/-/g, '')
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  return `aitopup_${random}`;
}

/** "100 M" style label for token amounts. */
export function formatAiTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1).replace('.', ',')} M`;
  }
  return new Intl.NumberFormat('es-CO').format(tokens);
}

/** "~500 mensajes" approximation (R26). */
export function approxAiMessages(tokens: number): string {
  const messages = Math.floor(tokens / AI_TOKENS_PER_MESSAGE);
  return `~${new Intl.NumberFormat('es-CO').format(messages)} mensajes`;
}

const GATEWAY_METHOD_LABELS: Record<string, string> = {
  CARD: 'Tarjeta',
  PSE: 'PSE',
  NEQUI: 'Nequi',
  DAVIPLATA: 'Daviplata',
  BANCOLOMBIA_TRANSFER: 'Bancolombia',
  BANCOLOMBIA_QR: 'QR Bancolombia',
  BANCOLOMBIA_COLLECT: 'Corresponsal Bancolombia',
};

/** How a top-up was paid, for the history. */
export function aiTopupMethodLabel(
  topup: Pick<AiTopup, 'payment_method' | 'gateway_payment_method'>,
): string {
  if (topup.payment_method === 'card') return 'Tarjeta guardada';
  if (topup.payment_method === AI_TOPUP_REWARD_METHOD) return 'Recompensa de Vendix';
  return GATEWAY_METHOD_LABELS[topup.gateway_payment_method ?? ''] ?? 'PSE, Nequi u otro medio';
}
