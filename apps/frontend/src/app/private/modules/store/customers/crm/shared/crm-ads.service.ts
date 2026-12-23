import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, map } from 'rxjs';
import { environment } from '../../../../../../../environments/environment';
import {
  CrmAd,
  CrmAdCampaign,
  CrmAdsReport,
  CrmAdsReportQuery,
  SaveCrmAdCampaign,
  UpdateCrmAd,
} from './crm-ads.interface';

interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
}

/** Meta-ads attribution API of the CRM (report, ad catalog, campaign labels). */
@Injectable({ providedIn: 'root' })
export class CrmAdsService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/store/customers/crm/ads`;

  report(query: CrmAdsReportQuery): Observable<CrmAdsReport> {
    let params = new HttpParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') {
        params = params.set(key, String(value));
      }
    }
    return this.http
      .get<ApiResponse<CrmAdsReport>>(`${this.base}/report`, { params })
      .pipe(map((r) => r.data));
  }

  ads(): Observable<CrmAd[]> {
    return this.http.get<ApiResponse<CrmAd[]>>(this.base).pipe(map((r) => r.data));
  }

  updateAd(id: number, body: UpdateCrmAd): Observable<CrmAd> {
    return this.http.patch<ApiResponse<CrmAd>>(`${this.base}/${id}`, body).pipe(map((r) => r.data));
  }

  campaigns(): Observable<CrmAdCampaign[]> {
    return this.http.get<ApiResponse<CrmAdCampaign[]>>(`${this.base}/campaigns`).pipe(map((r) => r.data));
  }

  createCampaign(body: SaveCrmAdCampaign & { name: string }): Observable<CrmAdCampaign> {
    return this.http
      .post<ApiResponse<CrmAdCampaign>>(`${this.base}/campaigns`, body)
      .pipe(map((r) => r.data));
  }

  updateCampaign(id: number, body: SaveCrmAdCampaign): Observable<CrmAdCampaign> {
    return this.http
      .patch<ApiResponse<CrmAdCampaign>>(`${this.base}/campaigns/${id}`, body)
      .pipe(map((r) => r.data));
  }

  deleteCampaign(id: number): Observable<void> {
    return this.http.delete<ApiResponse<unknown>>(`${this.base}/campaigns/${id}`).pipe(map(() => undefined));
  }
}
