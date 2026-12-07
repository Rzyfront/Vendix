import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, map } from 'rxjs';
import { environment } from '../../../../../../../environments/environment';
import {
  SaveWaTemplate,
  WaTemplateMediaUpload,
  WaTemplateListQuery,
  WaTemplateRow,
  WaTemplateSyncResult,
} from './whatsapp-templates.interface';

interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
}

/** HTTP client of the store's WhatsApp message templates (QUI-1132). */
@Injectable({ providedIn: 'root' })
export class WhatsappTemplatesService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/store/customers/crm/whatsapp-templates`;

  list(query: WaTemplateListQuery = {}): Observable<WaTemplateRow[]> {
    let params = new HttpParams();
    for (const [key, value] of Object.entries(query)) {
      if (value) params = params.set(key, String(value));
    }
    return this.http
      .get<ApiResponse<WaTemplateRow[]>>(this.url, { params })
      .pipe(map((r) => r.data));
  }

  get(id: number): Observable<WaTemplateRow> {
    return this.http.get<ApiResponse<WaTemplateRow>>(`${this.url}/${id}`).pipe(map((r) => r.data));
  }

  create(payload: SaveWaTemplate): Observable<WaTemplateRow> {
    return this.http.post<ApiResponse<WaTemplateRow>>(this.url, payload).pipe(map((r) => r.data));
  }

  update(id: number, payload: SaveWaTemplate): Observable<WaTemplateRow> {
    return this.http
      .patch<ApiResponse<WaTemplateRow>>(`${this.url}/${id}`, payload)
      .pipe(map((r) => r.data));
  }

  duplicate(id: number): Observable<WaTemplateRow> {
    return this.http
      .post<ApiResponse<WaTemplateRow>>(`${this.url}/${id}/duplicate`, {})
      .pipe(map((r) => r.data));
  }

  submit(id: number): Observable<WaTemplateRow> {
    return this.http
      .post<ApiResponse<WaTemplateRow>>(`${this.url}/${id}/submit`, {})
      .pipe(map((r) => r.data));
  }

  uploadMedia(
    file: File,
    format: WaTemplateMediaUpload['format'],
  ): Observable<WaTemplateMediaUpload> {
    const form = new FormData();
    form.append('file', file);
    form.append('format', format);
    return this.http
      .post<ApiResponse<WaTemplateMediaUpload>>(`${this.url}/media`, form)
      .pipe(map((r) => r.data));
  }

  sync(): Observable<WaTemplateSyncResult> {
    return this.http
      .post<ApiResponse<WaTemplateSyncResult>>(`${this.url}/sync`, {})
      .pipe(map((r) => r.data));
  }

  remove(id: number): Observable<void> {
    return this.http.delete<ApiResponse<unknown>>(`${this.url}/${id}`).pipe(map(() => undefined));
  }
}
