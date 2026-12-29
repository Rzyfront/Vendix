import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../environments/environment';

/** Tokens each use takes from the store's AI balance. */
export interface AiRates {
  image: number;
  voice_minute: number;
  dictation_minute: number;
  classification: number;
}

export interface AiRatesAdminView {
  rates: AiRates;
  defaults: AiRates;
  updated_at: string | null;
}

/** QUI-1477 — `superadmin/subscriptions/ai-rates`. */
@Injectable({ providedIn: 'root' })
export class AiRatesAdminService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/superadmin/subscriptions/ai-rates`;

  get(): Observable<AiRatesAdminView> {
    return this.http.get<{ data: AiRatesAdminView }>(this.url).pipe(map((res) => res.data));
  }

  update(rates: AiRates): Observable<AiRatesAdminView> {
    return this.http
      .patch<{ data: AiRatesAdminView }>(this.url, rates)
      .pipe(map((res) => res.data));
  }
}
