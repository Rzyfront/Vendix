import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from '../../../../../environments/environment';
import type { MerchantOffboarding, PartnerResponse } from '../interfaces/partner.interface';

/** «Dar de baja» a comercio and the ZIP of its documents (C6, P30 = A). */
@Injectable({ providedIn: 'root' })
export class PartnerOffboardingService {
  private readonly http = inject(HttpClient);

  private url(storeId: number): string {
    return `${environment.apiUrl}/organization/api-partner/merchants/${storeId}`;
  }

  status(storeId: number): Observable<PartnerResponse<MerchantOffboarding>> {
    return this.http.get<PartnerResponse<MerchantOffboarding>>(`${this.url(storeId)}/offboarding`);
  }

  /** Does not renew, revokes the keys, keeps the documents. */
  offboard(storeId: number): Observable<PartnerResponse<MerchantOffboarding>> {
    return this.http.post<PartnerResponse<MerchantOffboarding>>(`${this.url(storeId)}/offboard`, {});
  }

  documentsZip(storeId: number): Observable<Blob> {
    return this.http.get(`${this.url(storeId)}/documents.zip`, { responseType: 'blob' });
  }
}
