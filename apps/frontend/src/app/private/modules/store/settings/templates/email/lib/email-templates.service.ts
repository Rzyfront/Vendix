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
  EmailTemplateTestSendRequest,
  EmailTemplateTestSendResult,
} from './email-templates.interface';

/** QUI-1131 · Plantillas de correo (Configuración → Plantillas → Correo): editor, vista previa y prueba (las variables salen del catálogo único). Listar, duplicar y eliminar van por `TemplatesApiService` (QUI-1199). */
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

  /** Sends the saved template to the current user (optionally with a real customer's and/or order's data). */
  testSend(id: number, sample: EmailTemplateTestSendRequest = {}) {
    const body: EmailTemplateTestSendRequest = {
      ...(sample.customer_id ? { customer_id: sample.customer_id } : {}),
      ...(sample.order_id ? { order_id: sample.order_id } : {}),
    };
    return this.http.post<ApiResponse<EmailTemplateTestSendResult>>(
      `${this.apiUrl}/${id}/test-send`,
      body,
    );
  }
}
