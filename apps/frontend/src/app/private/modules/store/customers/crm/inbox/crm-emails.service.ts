import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, firstValueFrom, map } from 'rxjs';
import { environment } from '../../../../../../../environments/environment';
import {
  CrmEmailAttachmentUrl,
  CrmEmailPreview,
  CrmEmailDetail,
  CrmEmailListItem,
  CrmEmailResendResult,
  CrmEmailStats,
  CrmEmailsPage,
  CrmEmailsQuery,
} from './crm-inbox.interface';
import { filenameFromDisposition, followDownloadUrl } from './crm-inbox.utils';

interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
  meta?: { total?: number; page?: number; totalPages?: number };
}

const EXPORT_FALLBACK_FILENAME = 'correos-enviados.xlsx';

/** Query → params, without empty values (the API validates each one). */
function toParams(query: CrmEmailsQuery): HttpParams {
  let params = new HttpParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') {
      params = params.set(key, String(value));
    }
  }
  return params;
}

/**
 * HTTP client of the store's sent emails (`/store/customers/crm/emails`,
 * QUI-1198): list, counters, Excel, detail, preview, signed attachment URLs
 * and resend. Every
 * endpoint is scoped to the store of the session on the server.
 */
@Injectable({ providedIn: 'root' })
export class CrmEmailsService {
  private readonly http = inject(HttpClient);
  readonly baseUrl = `${environment.apiUrl}/store/customers/crm/emails`;

  /** Flat list of the store's outbound emails, newest first. */
  list(query: CrmEmailsQuery): Observable<CrmEmailsPage> {
    return this.http
      .get<ApiResponse<CrmEmailListItem[]>>(this.baseUrl, {
        params: toParams(query),
      })
      .pipe(
        map((response) => ({
          data: response.data,
          total: response.meta?.total ?? response.data.length,
          page: response.meta?.page ?? query.page ?? 1,
          totalPages: response.meta?.totalPages ?? 1,
        })),
      );
  }

  /** Counters by delivery state; same filters as the list except the state. */
  stats(query: Omit<CrmEmailsQuery, 'page' | 'limit'>): Observable<CrmEmailStats> {
    return this.http
      .get<ApiResponse<CrmEmailStats>>(`${this.baseUrl}/stats`, {
        params: toParams({ ...query, status: undefined }),
      })
      .pipe(map((response) => response.data));
  }

  /** Excel of the filtered list (metadata only; the API caps the rows). */
  exportExcel(
    query: Omit<CrmEmailsQuery, 'page' | 'limit'>,
  ): Observable<{ blob: Blob; filename: string }> {
    return this.http
      .get(`${this.baseUrl}/export`, {
        params: toParams(query),
        responseType: 'blob',
        observe: 'response',
      })
      .pipe(
        map((response) => ({
          blob: response.body ?? new Blob([]),
          filename:
            filenameFromDisposition(response.headers.get('Content-Disposition')) ??
            EXPORT_FALLBACK_FILENAME,
        })),
      );
  }

  detail(messageId: number): Observable<CrmEmailDetail> {
    return this.http
      .get<ApiResponse<CrmEmailDetail>>(`${this.baseUrl}/${messageId}`)
      .pipe(map((response) => response.data));
  }

  /** HTML as the customer received it; only rendered in a sandboxed iframe. */
  preview(messageId: number): Observable<CrmEmailPreview> {
    return this.http
      .get<ApiResponse<CrmEmailPreview>>(`${this.baseUrl}/${messageId}/preview`)
      .pipe(
        map((response) => ({
          html: response.data.html,
          inline_image_origins: response.data.inline_image_origins ?? [],
          remote_images: response.data.remote_images ?? false,
        })),
      );
  }

  /**
   * Fetches the signed URL of one attachment and starts the download. Errors
   * propagate so each caller shows its own toast.
   */
  async downloadAttachment(messageId: number, attachmentId: number): Promise<void> {
    const signed = await firstValueFrom(this.attachmentUrl(messageId, attachmentId));
    followDownloadUrl(signed.url);
  }

  /** Temporary signed URL (a few minutes) of one attachment. */
  attachmentUrl(
    messageId: number,
    attachmentId: number,
  ): Observable<CrmEmailAttachmentUrl> {
    return this.http
      .get<ApiResponse<CrmEmailAttachmentUrl>>(
        `${this.baseUrl}/${messageId}/attachments/${attachmentId}/url`,
      )
      .pipe(map((response) => response.data));
  }

  resend(messageId: number): Observable<CrmEmailResendResult> {
    return this.http
      .post<ApiResponse<CrmEmailResendResult>>(
        `${this.baseUrl}/${messageId}/resend`,
        {},
      )
      .pipe(map((response) => response.data));
  }
}
