import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';
import { environment } from '../../../../../../../environments/environment';
import type { TemplatesChannel } from '../../../../../../shared/constants/templates-module.constant';
import type {
  TemplateDuplicate,
  TemplateEmailPreview,
  TemplateUsage,
  TemplateVersionSummary,
  TemplatesListResponse,
} from './templates.model';

interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
}

/**
 * QUI-1199 · Client of `store/templates`, the module API that lists, switches,
 * duplicates and deletes the templates of the three channels. It delegates in
 * the backend to the service that owns each channel, so a write here is the
 * same write the old screens did.
 */
@Injectable({ providedIn: 'root' })
export class TemplatesApiService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/store/templates`;
  private readonly emailLibraryUrl = `${environment.apiUrl}/store/email-template-library`;

  list(channel: TemplatesChannel, search = ''): Observable<TemplatesListResponse> {
    let params = new HttpParams().set('channel', channel);
    if (search.trim()) params = params.set('search', search.trim());
    return this.http
      .get<ApiResponse<TemplatesListResponse>>(this.url, { params })
      .pipe(map((response) => response.data));
  }

  usage(channel: TemplatesChannel, ref: string): Observable<TemplateUsage> {
    return this.http
      .get<ApiResponse<TemplateUsage>>(`${this.target(channel, ref)}/usage`)
      .pipe(map((response) => response.data));
  }

  setActive(channel: TemplatesChannel, ref: string, isActive: boolean): Observable<unknown> {
    return this.http
      .patch<ApiResponse<unknown>>(`${this.target(channel, ref)}/active`, { is_active: isActive })
      .pipe(map((response) => response.data));
  }

  /** The copy (a store template in print, D5); its `id` opens it in its editor. */
  duplicate(channel: TemplatesChannel, ref: string): Observable<TemplateDuplicate> {
    return this.http
      .post<ApiResponse<TemplateDuplicate>>(`${this.target(channel, ref)}/duplicate`, {})
      .pipe(map((response) => response.data));
  }

  remove(channel: TemplatesChannel, ref: string): Observable<unknown> {
    return this.http
      .delete<ApiResponse<unknown>>(this.target(channel, ref))
      .pipe(map((response) => response.data));
  }

  /** Versions of a template, newest first; the first one is what it has now. */
  versions(channel: TemplatesChannel, ref: string): Observable<TemplateVersionSummary[]> {
    return this.http
      .get<ApiResponse<TemplateVersionSummary[]>>(`${this.target(channel, ref)}/versions`)
      .pipe(map((response) => response.data));
  }

  /** Puts a version back; what the template had becomes a new version. */
  restoreVersion(channel: TemplatesChannel, ref: string, versionId: number): Observable<unknown> {
    return this.http
      .post<ApiResponse<unknown>>(`${this.target(channel, ref)}/versions/${versionId}/restore`, {})
      .pipe(map((response) => response.data));
  }

  /** Print format: the Vendix standard. Others: their first version (D46, D106). */
  restoreFactory(channel: TemplatesChannel, ref: string): Observable<unknown> {
    return this.http
      .post<ApiResponse<unknown>>(`${this.target(channel, ref)}/factory`, {})
      .pipe(map((response) => response.data));
  }

  /**
   * H16 · A saved email rendered with sample data in ONE call (card thumbnail
   * and quick preview): the backend reads what is stored, so the client does
   * not fetch the detail first.
   */
  emailPreview(id: number): Observable<TemplateEmailPreview> {
    return this.http
      .post<ApiResponse<TemplateEmailPreview>>(`${this.emailLibraryUrl}/${id}/preview`, {})
      .pipe(map((response) => response.data));
  }

  private target(channel: TemplatesChannel, ref: string): string {
    return `${this.url}/${channel}/${encodeURIComponent(ref)}`;
  }
}
