import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../../environments/environment';
import { ApiResponse } from '../../../../../../core/models/store-settings.interface';
import {
  NotificationFlow,
  NotificationFlowDefaultEmailPreview,
  NotificationFlowAudience,
  NotificationFlowBulkPatch,
  NotificationFlowPatch,
  NotificationFlowsBulkResult,
  NotificationFlowsView,
  NotificationFlowTestChannel,
  NotificationFlowTestResult,
  NotificationFlowWhatsappVariablesPatch,
} from '../components/notification-flows/notification-flows.interface';

/** QUI-1196 · HTTP client of Configuración → Notificaciones (`store/notification-flows`). */
@Injectable({ providedIn: 'root' })
export class NotificationFlowsService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/store/notification-flows`;

  list(audience: NotificationFlowAudience): Observable<NotificationFlowsView> {
    return this.http
      .get<ApiResponse<NotificationFlowsView>>(this.url, { params: { audience } })
      .pipe(map((res) => res.data));
  }

  update(key: string, patch: NotificationFlowPatch): Observable<NotificationFlow> {
    return this.http
      .patch<ApiResponse<NotificationFlow>>(`${this.url}/${encodeURIComponent(key)}`, patch)
      .pipe(map((res) => res.data));
  }

  /** «Qué dato del aviso va en cada variable» of its WhatsApp template. */
  assignWhatsappVariables(
    key: string,
    patch: NotificationFlowWhatsappVariablesPatch,
  ): Observable<NotificationFlow> {
    return this.http
      .patch<ApiResponse<NotificationFlow>>(
        `${this.url}/${encodeURIComponent(key)}/whatsapp-variables`,
        patch,
      )
      .pipe(map((res) => res.data));
  }

  bulk(
    audience: NotificationFlowAudience,
    module: string,
    patch: NotificationFlowBulkPatch,
    flowKeys: readonly string[],
  ): Observable<NotificationFlowsBulkResult> {
    return this.http
      .post<ApiResponse<NotificationFlowsBulkResult>>(`${this.url}/bulk`, {
        audience,
        module,
        patch,
        flow_keys: flowKeys,
      })
      .pipe(map((res) => res.data));
  }

  /** `template_id` tests a choice not saved yet; absent = what the flow has saved. */
  test(
    key: string,
    channel: NotificationFlowTestChannel,
    template_id?: number | null,
  ): Observable<NotificationFlowTestResult> {
    const body = template_id === undefined ? { channel } : { channel, template_id };
    return this.http
      .post<ApiResponse<NotificationFlowTestResult>>(`${this.url}/${encodeURIComponent(key)}/test`, body)
      .pipe(map((res) => res.data));
  }

  /** The email Vendix sends by default for the notice, rendered with sample data. */
  defaultEmailPreview(key: string): Observable<NotificationFlowDefaultEmailPreview> {
    return this.http
      .get<ApiResponse<NotificationFlowDefaultEmailPreview>>(
        `${this.url}/${encodeURIComponent(key)}/default-email-preview`,
      )
      .pipe(map((res) => res.data));
  }
}
