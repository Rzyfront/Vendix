import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import { ApiResponse } from '../interfaces/store-subscription.interface';

/**
 * Cuotas de IA T7 — paid AI token top-up (R10, R18, R23, R28).
 * Mirrors `apps/backend/src/domains/store/subscriptions/services/ai-topup.service.ts`.
 */
export interface AiTopupOffer {
  tokens: number;
  price: number;
  currency: string;
  validity_days: number;
}

/** `reversed`: paid, then voided/refunded/charged back (tokens no longer count). */
export type AiTopupState = 'pending' | 'paid' | 'failed' | 'reversed';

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
}

export interface AiTopupBalance {
  tokens: number;
  next_expires_at: string | null;
}

export interface AiTopupSummary {
  offer: AiTopupOffer;
  balance: AiTopupBalance;
  topups: AiTopup[];
}

/** Backend error when the subscription has no chargeable saved card. */
export const AI_TOPUP_NO_CARD_ERROR = 'AI_TOPUP_001';
/** `failure_reason` when Wompi says the saved card is gone or revoked. */
export const AI_TOPUP_CARD_REVOKED_REASON = 'payment_source_revoked';

/** Approximate tokens per message shown to the customer (R26: 50 M ≈ 250). */
export const AI_TOKENS_PER_MESSAGE = 200_000;

@Injectable({ providedIn: 'root' })
export class AiTopupService {
  private http = inject(HttpClient);
  private readonly baseUrl = `${environment.apiUrl}/store/subscriptions/ai-topups`;

  /** Offer, live balance and live/in-flight top-ups (confirms pending ones). */
  getSummary(): Observable<ApiResponse<AiTopupSummary>> {
    return this.http.get<ApiResponse<AiTopupSummary>>(this.baseUrl);
  }

  /**
   * Buys one top-up with the subscription's saved card. Reuse the same
   * `idempotencyKey` on retries of the same intent: the backend never charges
   * twice for one key.
   */
  purchase(idempotencyKey: string): Observable<ApiResponse<AiTopup>> {
    return this.http.post<ApiResponse<AiTopup>>(this.baseUrl, {
      idempotency_key: idempotencyKey,
    });
  }

  /** Re-checks a pending top-up with the payment gateway. */
  confirm(id: number): Observable<ApiResponse<AiTopup>> {
    return this.http.post<ApiResponse<AiTopup>>(`${this.baseUrl}/${id}/confirm`, {});
  }
}

/** One key per purchase intent (opening the modal). */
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
