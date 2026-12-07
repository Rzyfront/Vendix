import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams, HttpResponse } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import {
  SettlementDifferencesQuery,
  SettlementDifferencesReport,
} from '../interfaces/settlement-differences.interface';

/** QUI-1126 · Read-only settlement differences report (super admin only). */
@Injectable({ providedIn: 'root' })
export class PayrollSettlementAuditApiService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = `${environment.apiUrl}/superadmin/payroll/settlement-differences`;

  getDifferences(
    query: SettlementDifferencesQuery,
  ): Observable<{ success: boolean; data: SettlementDifferencesReport }> {
    return this.http.get<{ success: boolean; data: SettlementDifferencesReport }>(
      this.baseUrl,
      { params: this.toParams(query) },
    );
  }

  exportFile(
    query: SettlementDifferencesQuery,
    format: 'xlsx' | 'pdf',
  ): Observable<HttpResponse<Blob>> {
    const path = format === 'pdf' ? 'export-pdf' : 'export';
    return this.http.get(`${this.baseUrl}/${path}`, {
      params: this.toParams(query),
      responseType: 'blob',
      observe: 'response',
    });
  }

  private toParams(query: SettlementDifferencesQuery): HttpParams {
    let params = new HttpParams();
    if (query.date_from) params = params.set('date_from', query.date_from);
    if (query.date_to) params = params.set('date_to', query.date_to);
    if (query.include_pending) params = params.set('include_pending', 'true');
    return params;
  }
}
