import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { environment } from '../../../../../../environments/environment';
import {
  ApiResponse,
  EmailTemplateDetail,
  EmailTemplatePayload,
  EmailTemplatePreview,
  EmailTemplatePreviewRequest,
  EmailTemplateTestSendResult,
  EmailTemplateSummary,
  EmailTemplateVariableGroup,
} from './email-templates.interface';

/** QUI-1131 · Marketing → Plantillas de correo. */
@Injectable({ providedIn: 'root' })
export class EmailTemplatesService {
  private readonly http = inject(HttpClient);
  private readonly apiUrl = `${environment.apiUrl}/store/email-template-library`;

  list(search = '') {
    const params: Record<string, string> = search ? { search } : {};
    return this.http.get<ApiResponse<EmailTemplateSummary[]>>(this.apiUrl, {
      params,
    });
  }

  get(id: number) {
    return this.http.get<ApiResponse<EmailTemplateDetail>>(
      `${this.apiUrl}/${id}`,
    );
  }

  create(payload: EmailTemplatePayload) {
    return this.http.post<ApiResponse<EmailTemplateDetail>>(
      this.apiUrl,
      payload,
    );
  }

  update(id: number, payload: Partial<EmailTemplatePayload>) {
    return this.http.patch<ApiResponse<EmailTemplateDetail>>(
      `${this.apiUrl}/${id}`,
      payload,
    );
  }

  duplicate(id: number) {
    return this.http.post<ApiResponse<EmailTemplateDetail>>(
      `${this.apiUrl}/${id}/duplicate`,
      {},
    );
  }

  remove(id: number) {
    return this.http.delete<ApiResponse<null>>(`${this.apiUrl}/${id}`);
  }

  variables() {
    return this.http.get<ApiResponse<EmailTemplateVariableGroup[]>>(
      `${this.apiUrl}/variables`,
    );
  }

  preview(payload: EmailTemplatePreviewRequest) {
    return this.http.post<ApiResponse<EmailTemplatePreview>>(
      `${this.apiUrl}/preview`,
      payload,
    );
  }

  /** Sends the saved template to the current user (optionally with a real customer's data). */
  testSend(id: number, customerId?: number) {
    return this.http.post<ApiResponse<EmailTemplateTestSendResult>>(
      `${this.apiUrl}/${id}/test-send`,
      customerId ? { customer_id: customerId } : {},
    );
  }
}
