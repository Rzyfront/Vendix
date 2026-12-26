import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../../environments/environment';
import { ApiResponse } from '../../../../../../core/models/store-settings.interface';

export type NoticeDeliveryState = 'sending' | 'retrying' | 'sent' | 'delivered' | 'failed' | 'skipped';

export interface NoticeFilters {
  /** Empty = every cash register. */
  cash_register_ids?: number[];
  only_difference?: boolean;
}

export interface NoticeRecipient {
  id: number;
  channel: 'email' | 'whatsapp';
  user_id: number | null;
  name: string | null;
  address: string;
  status: 'pending' | 'active' | 'opted_out';
  confirmation_sent_at: string | null;
  confirmation_error: string | null;
  filters: NoticeFilters;
  last_delivery: { state: NoticeDeliveryState; error: string | null; at: string } | null;
  /** Why it would not arrive today even though it is active. */
  blocked: string | null;
}

export interface NoticeWhatsappStatus {
  state: 'not_connected' | 'missing_templates' | 'in_review' | 'rejected' | 'ready';
  templates: { label: string; status: string; rejection_reason: string | null }[];
}

export interface NoticeRecipientsView {
  flow_key: string;
  recipients: NoticeRecipient[];
  max_recipients: number;
  filter_options: { cash_registers?: { id: number; name: string; is_active: boolean }[] };
  whatsapp: NoticeWhatsappStatus;
  /** People of the store can receive it on the WhatsApp of Vendix (QUI-1380). */
  vendix_whatsapp?: { available: boolean };
}

export type NewNoticeRecipient =
  /** `whatsapp`: on the WhatsApp of Vendix. */
  | { user_id: number; channel?: 'whatsapp' }
  | { channel: 'email' | 'whatsapp'; address: string };

/** One send of a cash close, as its detail shows it. */
export interface CloseSend {
  id: number;
  recipient_id: number | null;
  name: string | null;
  channel: 'email' | 'whatsapp';
  address: string;
  state: NoticeDeliveryState;
  error: string | null;
  manual: boolean;
  at: string;
}

export interface CloseSends {
  enabled: boolean;
  sends: CloseSend[];
}

export const NOTICE_DELIVERY_LABEL: Record<
  NoticeDeliveryState,
  { label: string; variant: 'success' | 'warning' | 'error' | 'neutral' }
> = {
  sending: { label: 'En camino', variant: 'neutral' },
  retrying: { label: 'Reintentando', variant: 'warning' },
  sent: { label: 'Enviado', variant: 'success' },
  delivered: { label: 'Entregado', variant: 'success' },
  failed: { label: 'Falló', variant: 'error' },
  skipped: { label: 'No se envió', variant: 'neutral' },
};

/** QUI-1379 · Who the store sends a notice to, besides the bell. */
@Injectable({ providedIn: 'root' })
export class NoticeRecipientsService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/store/notification-recipients`;

  list(flow_key: string): Observable<NoticeRecipientsView> {
    return this.data(this.http.get<ApiResponse<NoticeRecipientsView>>(this.url, { params: { flow_key } }));
  }

  create(flow_key: string, recipient: NewNoticeRecipient): Observable<NoticeRecipient> {
    return this.data(this.http.post<ApiResponse<NoticeRecipient>>(this.url, { flow_key, ...recipient }));
  }

  update(id: number, filters: NoticeFilters): Observable<NoticeRecipient> {
    return this.data(this.http.patch<ApiResponse<NoticeRecipient>>(`${this.url}/${id}`, { filters }));
  }

  remove(id: number): Observable<null> {
    return this.data(this.http.delete<ApiResponse<null>>(`${this.url}/${id}`));
  }

  resendConfirmation(id: number): Observable<NoticeRecipient> {
    return this.data(this.http.post<ApiResponse<NoticeRecipient>>(`${this.url}/${id}/confirmation`, {}));
  }

  test(id: number): Observable<{ sent: boolean; error: string | null }> {
    return this.data(
      this.http.post<ApiResponse<{ sent: boolean; error: string | null }>>(`${this.url}/${id}/test`, {}),
    );
  }

  prepareWhatsapp(flow_key: string): Observable<NoticeWhatsappStatus> {
    return this.data(
      this.http.post<ApiResponse<NoticeWhatsappStatus>>(`${this.url}/whatsapp-templates`, { flow_key }),
    );
  }

  closeSends(session_id: number): Observable<CloseSends> {
    return this.data(this.http.get<ApiResponse<CloseSends>>(this.sendsUrl(session_id)));
  }

  resendClose(session_id: number, recipient_id?: number): Observable<CloseSends> {
    return this.data(
      this.http.post<ApiResponse<CloseSends>>(this.sendsUrl(session_id), recipient_id ? { recipient_id } : {}),
    );
  }

  private sendsUrl(session_id: number): string {
    return `${environment.apiUrl}/store/cash-registers/sessions/${session_id}/sends`;
  }

  private data<T>(response: Observable<ApiResponse<T>>): Observable<T> {
    return response.pipe(map((res) => res.data));
  }
}
