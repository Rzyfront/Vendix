import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../environments/environment';
import type {
  FiscalOnboardingPage,
  FiscalOnboardingPlan,
  FiscalOnboardingQuery,
  FiscalOnboardingRow,
  FiscalOnboardingSummary,
} from './fiscal-onboarding.interface';

interface FiscalOnboardingResponse {
  success: boolean;
  data: FiscalOnboardingRow[];
  meta?: {
    total?: number;
    page?: number;
    limit?: number;
    totalPages?: number;
    summary?: FiscalOnboardingSummary;
    plans?: FiscalOnboardingPlan[];
  };
}

/**
 * QUI-1082 — onboarding fiscal de todos los tenants (cola de plataforma).
 * Solo lectura; el backend lo restringe a súper admin.
 */
@Injectable({ providedIn: 'root' })
export class FiscalOnboardingService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/superadmin/fiscal-onboarding`;

  list(query: FiscalOnboardingQuery): Observable<FiscalOnboardingPage> {
    let params = new HttpParams();
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue;
      params = params.set(key, String(value));
    }
    return this.http
      .get<FiscalOnboardingResponse>(this.base, { params })
      .pipe(
        map((res) => {
          const meta = res?.meta ?? {};
          const limit = meta.limit ?? query.limit ?? 20;
          const total = meta.total ?? 0;
          return {
            data: res?.success ? (res.data ?? []) : [],
            total,
            page: meta.page ?? query.page ?? 1,
            limit,
            totalPages: meta.totalPages ?? Math.max(1, Math.ceil(total / limit)),
            summary: meta.summary ?? null,
            plans: meta.plans ?? [],
          };
        }),
      );
  }
}
