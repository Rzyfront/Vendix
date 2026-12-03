import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from '../../../../../environments/environment';
import {
  CreateMerchantPayload,
  CreatedMerchant,
  MerchantDetail,
  MerchantListItem,
  PartnerPage,
  PartnerResponse,
} from '../interfaces/partner.interface';

/** «Comercios» of the partner (A4 endpoints; 403 if the org is not a partner). */
@Injectable({ providedIn: 'root' })
export class PartnerMerchantsService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = `${environment.apiUrl}/organization/api-partner/merchants`;

  list(query: { q?: string; page: number; limit: number }): Observable<PartnerPage<MerchantListItem>> {
    let params = new HttpParams()
      .set('page', String(query.page))
      .set('limit', String(query.limit));
    const q = query.q?.trim();
    if (q) params = params.set('q', q);
    return this.http.get<PartnerPage<MerchantListItem>>(this.baseUrl, { params });
  }

  get(id: number): Observable<PartnerResponse<MerchantDetail>> {
    return this.http.get<PartnerResponse<MerchantDetail>>(`${this.baseUrl}/${id}`);
  }

  create(payload: CreateMerchantPayload): Observable<PartnerResponse<CreatedMerchant>> {
    return this.http.post<PartnerResponse<CreatedMerchant>>(this.baseUrl, payload);
  }
}
