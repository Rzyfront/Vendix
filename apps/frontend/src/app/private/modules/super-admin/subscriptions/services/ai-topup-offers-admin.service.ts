import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../environments/environment';

/** QUI-1475 — what the super admin can change of an AI top-up size. */
export interface AiTopupOfferTerms {
  tokens: number;
  price: number;
  validity_days: number;
  is_active: boolean;
}

export interface AiTopupOfferAdmin extends AiTopupOfferTerms {
  id: number;
  code: string;
  name: string;
  currency: string;
  version: number;
  updated_at: string;
}

export interface AiTopupOfferChange {
  id: number;
  offer_id: number | null;
  changed_by: string | null;
  changed_at: string | null;
  before: AiTopupOfferTerms | null;
  after: AiTopupOfferTerms | null;
}

export interface AiTopupOffersAdminView {
  offers: AiTopupOfferAdmin[];
  changes: AiTopupOfferChange[];
}

@Injectable({ providedIn: 'root' })
export class AiTopupOffersAdminService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/superadmin/subscriptions/ai-topups/offers`;

  list(): Observable<AiTopupOffersAdminView> {
    return this.http
      .get<{ data: AiTopupOffersAdminView }>(this.base)
      .pipe(map((res) => res.data));
  }

  /** `version` is the one being edited: nobody overwrites someone else's change. */
  update(id: number, terms: AiTopupOfferTerms & { version: number }): Observable<AiTopupOfferAdmin> {
    return this.http
      .patch<{ data: AiTopupOfferAdmin }>(`${this.base}/${id}`, terms)
      .pipe(map((res) => res.data));
  }
}
