import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { map, Observable } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import {
  InsightItem,
  InsightItemsFilters,
  InsightsFilters,
  PaymentInsights,
} from '../interfaces/payment-insights.interface';

/** QUI-1463 · lectura del panel «Plata protegida». */
@Injectable({ providedIn: 'root' })
export class PaymentInsightsService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/store/payment-center/insights`;

  overview(filters: InsightsFilters): Observable<PaymentInsights> {
    return this.http
      .get<{ data: PaymentInsights }>(this.base, { params: toParams(filters) })
      .pipe(map((r) => r.data));
  }

  items(filters: InsightItemsFilters): Observable<{ data: InsightItem[]; total: number }> {
    return this.http
      .get<{ data: InsightItem[]; meta?: { total?: number } }>(`${this.base}/items`, { params: toParams(filters) })
      .pipe(map((r) => ({ data: r.data, total: r.meta?.total ?? r.data.length })));
  }

  export(filters: InsightsFilters): Observable<Blob> {
    return this.http.get(`${this.base}/export`, { params: toParams(filters), responseType: 'blob' });
  }
}

function toParams(filters: InsightsFilters | InsightItemsFilters): HttpParams {
  let params = new HttpParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined || value === null || value === '') continue;
    params = params.set(key, Array.isArray(value) ? value.join(',') : String(value));
  }
  return params;
}
