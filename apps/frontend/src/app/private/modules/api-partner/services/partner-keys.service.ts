import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from '../../../../../environments/environment';
import {
  CreatePartnerKeyPayload,
  PartnerApiKey,
  PartnerApiKeyCreated,
  PartnerResponse,
} from '../interfaces/partner.interface';

/** Fiscal scopes of every partner key (Flujos scopes are rejected by B1). */
export const PARTNER_KEY_SCOPES = ['fiscal:documents:read', 'fiscal:documents:write'];

/** «Llaves» of one comercio (B1: `organization/stores/:storeId/api-keys`). */
@Injectable({ providedIn: 'root' })
export class PartnerKeysService {
  private readonly http = inject(HttpClient);

  private url(storeId: number): string {
    return `${environment.apiUrl}/organization/stores/${storeId}/api-keys`;
  }

  list(storeId: number): Observable<PartnerResponse<PartnerApiKey[]>> {
    return this.http.get<PartnerResponse<PartnerApiKey[]>>(this.url(storeId));
  }

  /** The `secret` of the response is shown once and cannot be recovered. */
  create(storeId: number, payload: CreatePartnerKeyPayload): Observable<PartnerResponse<PartnerApiKeyCreated>> {
    return this.http.post<PartnerResponse<PartnerApiKeyCreated>>(this.url(storeId), payload);
  }

  revoke(storeId: number, id: number): Observable<PartnerResponse<PartnerApiKey>> {
    return this.http.delete<PartnerResponse<PartnerApiKey>>(`${this.url(storeId)}/${id}`);
  }
}
