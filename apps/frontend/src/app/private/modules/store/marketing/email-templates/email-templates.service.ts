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
  EmailTemplateVariableGroup,
} from './email-templates.interface';

/** QUI-1131 · Plantillas de correo (Configuración → Plantillas → Correo): editor, variables, vista previa y prueba. Listar, duplicar y eliminar van por `TemplatesApiService` (QUI-1199). */
@Injectable({ providedIn: 'root' })
export class EmailTemplatesService {
  private readonly http = inject(HttpClient);
  private readonly apiUrl = `${environment.apiUrl}/store/email-template-library`;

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
