import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { environment } from '../../../../environments/environment';
import { PricingCardPlan } from '../../../shared/components/pricing-card/pricing-card.component';

/**
 * Public plan shape returned by GET /api/public/plans.
 *
 * The backend whitelists only public-safe fields. `ai_features` is the public
 * subset of `ai_feature_flags` (NEVER includes cost_*, partner_*, internal_*).
 *
 * `PricingCardPlan` is intersected to keep backwards compatibility with
 * the existing card layout while adding the comparison-table fields.
 */
export interface PublicPlan extends PricingCardPlan {
  plan_type?: string;
  is_promotional?: boolean;
  sort_order?: number;
  /**
   * Public AI feature flags map. Keys are AIFeatureKey
   * (text_generation, streaming_chat, conversations, tool_agents,
   * rag_embeddings, async_queue). Values describe enable + caps.
   */
  ai_features?: Record<string, AIFeatureValue | undefined>;
  /**
   * Markdown largo que el super-admin escribe para el plan. Se renderiza en el
   * modal «Ver todo lo que incluye» con `markdownToHtml` como string plano a
   * `[innerHTML]` — nunca con `bypassSecurityTrustHtml`.
   */
  details_md?: string | null;
  /** Código del grupo de planes: los ciclos (mensual/anual…) del mismo plan
   *  comparten grupo y, por tanto, la misma lista de ítems incluidos. */
  plan_group_code?: string | null;
  /** Vendix Factura API (P16 = B): el plan del aliado se muestra aparte, con
   *  su propio botón al onboarding de aliado. */
  is_api_plan?: boolean;
  /** QUI-1297: minutos mensuales de voz incluidos en el plan. */
  voice_monthly_minutes?: number | null;
}

export interface AIFeatureValue {
  enabled?: boolean;
  monthly_tokens_cap?: number | null;
  daily_messages_cap?: number | null;
  retention_days?: number | null;
  tools_allowed?: string[];
  indexed_docs_cap?: number | null;
  monthly_jobs_cap?: number | null;
  monthly_voice_seconds_cap?: number | null;
  degradation?: 'warn' | 'block';
}

export interface PublicPlansResponse {
  success: boolean;
  data: PublicPlan[];
  message?: string;
}

/** Términos del plan (GET /public/plans/:id/terms), para el onboarding del aliado. */
export interface PublicPlanTerms {
  terms_text: string | null;
  terms_version: number;
}

@Injectable({ providedIn: 'root' })
export class PublicPlansService {
  private http = inject(HttpClient);
  private apiUrl = `${environment.apiUrl}/public/plans`;

  list$ = this.http.get<PublicPlansResponse>(this.apiUrl);

  terms$(planId: number | string) {
    return this.http.get<{ success: boolean; data: PublicPlanTerms }>(
      `${this.apiUrl}/${planId}/terms`,
    );
  }
}
