import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from '../../../../../environments/environment';
import {
  PartnerDocument,
  PartnerDocumentDetail,
  PartnerDocumentFilters,
  PartnerPage,
  PartnerResponse,
} from '../interfaces/partner.interface';

/** «Documentos» of every comercio of the partner (read only, S17). */
@Injectable({ providedIn: 'root' })
export class PartnerDocumentsService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = `${environment.apiUrl}/organization/api-partner/documents`;

  list(filters: PartnerDocumentFilters): Observable<PartnerPage<PartnerDocument>> {
    let params = new HttpParams().set('page', filters.page).set('limit', filters.limit);
    for (const key of ['store_id', 'invoice_type', 'dian_status', 'date_from', 'date_to'] as const) {
      const value = filters[key];
      if (value !== null && value !== undefined && value !== '') params = params.set(key, String(value));
    }
    return this.http.get<PartnerPage<PartnerDocument>>(this.baseUrl, { params });
  }

  get(id: number): Observable<PartnerResponse<PartnerDocumentDetail>> {
    return this.http.get<PartnerResponse<PartnerDocumentDetail>>(`${this.baseUrl}/${id}`);
  }

  /** Signed URL of the PDF (404 while it is not generated). */
  pdfUrl(id: number): Observable<PartnerResponse<{ url: string }>> {
    return this.http.get<PartnerResponse<{ url: string }>>(`${this.baseUrl}/${id}/pdf`);
  }

  xml(id: number): Observable<Blob> {
    return this.http.get(`${this.baseUrl}/${id}/xml`, { responseType: 'blob' });
  }
}
