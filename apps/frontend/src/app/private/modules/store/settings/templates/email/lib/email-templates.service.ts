import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { environment } from '../../../../../../../../environments/environment';
import {
  templateSaveParams,
  type TemplateSaveRequestOptions,
} from '../../../../../../../shared/constants/templates-module.constant';
import {
  ApiResponse,
  EmailTemplateDetail,
  EmailTemplatePayload,
  EmailTemplatePreview,
  EmailTemplatePreviewRequest,
  EmailTemplateSummary,
  EmailTemplateTestSendDraft,
  EmailTemplateTestSendRequest,
  EmailTemplateTestSendResult,
} from './email-templates.interface';

/** QUI-1131 · Plantillas de correo (Configuración → Plantillas → Correo): editor, vista previa y prueba (las variables salen del catálogo único). Listar, duplicar y eliminar van por `TemplatesApiService` (QUI-1199). */
@Injectable({ providedIn: 'root' })
export class EmailTemplatesService {
  private readonly http = inject(HttpClient);
  private readonly apiUrl = `${environment.apiUrl}/store/email-template-library`;

  /** Plain list of the library (used by Notificaciones · QUI-1196 to pick a template per flow). */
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

  /** `versionSource: 'vex'` when «Aplicar» a Vex proposal saves it (QUI-1199 D14). */
  update(id: number, payload: Partial<EmailTemplatePayload>, options: TemplateSaveRequestOptions = {}) {
    return this.http.patch<ApiResponse<EmailTemplateDetail>>(
      `${this.apiUrl}/${id}`,
      payload,
      { params: templateSaveParams(options) },
    );
  }

  preview(payload: EmailTemplatePreviewRequest) {
    return this.http.post<ApiResponse<EmailTemplatePreview>>(
      `${this.apiUrl}/preview`,
      payload,
    );
  }

  /**
   * Sends the template to the current user (optionally with a real customer's
   * and/or order's data): the saved one, or `draft` without storing it.
   */
  testSend(id: number, sample: EmailTemplateTestSendRequest = {}, draft?: EmailTemplateTestSendDraft) {
    const body: EmailTemplateTestSendRequest & Partial<EmailTemplateTestSendDraft> = {
      ...(sample.customer_id ? { customer_id: sample.customer_id } : {}),
      ...(sample.order_id ? { order_id: sample.order_id } : {}),
      ...(draft ?? {}),
    };
    return this.http.post<ApiResponse<EmailTemplateTestSendResult>>(
      `${this.apiUrl}/${id}/test-send`,
      body,
    );
  }
}
