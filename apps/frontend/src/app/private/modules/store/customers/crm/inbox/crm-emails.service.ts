import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, map } from 'rxjs';
import { environment } from '../../../../../../../environments/environment';
import {
  CrmEmailAttachmentUrl,
  CrmEmailDetail,
  CrmEmailResendResult,
} from './crm-inbox.interface';

interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
}

/**
 * HTTP client of the store's sent emails (`/store/customers/crm/emails`,
 * QUI-1198): detail, preview, signed attachment URLs and resend. Every
 * endpoint is scoped to the store of the session on the server.
 */
@Injectable({ providedIn: 'root' })
export class CrmEmailsService {
  private readonly http = inject(HttpClient);
  readonly baseUrl = `${environment.apiUrl}/store/customers/crm/emails`;

  detail(messageId: number): Observable<CrmEmailDetail> {
    return this.http
      .get<ApiResponse<CrmEmailDetail>>(`${this.baseUrl}/${messageId}`)
      .pipe(map((response) => response.data));
  }

  /** HTML as the customer received it; only rendered in a sandboxed iframe. */
  preview(messageId: number): Observable<string> {
    return this.http
      .get<ApiResponse<{ html: string }>>(`${this.baseUrl}/${messageId}/preview`)
      .pipe(map((response) => response.data.html));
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
