import { Injectable, Injector, inject, signal } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, map, tap } from 'rxjs';
import { environment } from '../../../../../../../environments/environment';
import type { CreateCustomerRequest } from '../../models/customer.model';
import { printChargeTicket, recoverChargeTicket } from '../../../../../../core/utils/charge-ticket.util';
import { finishInBackground } from '../../../../../../core/utils/finish-in-background.util';
import {
  CrmAgentPendingAction,
  CrmAgentStateView,
  CrmAttachmentType,
  CrmConversation,
  CrmConversationStats,
  CrmConversationsPage,
  CrmConversationsQuery,
  CrmCustomerDetection,
  CrmInboxTemplates,
  CrmMessage,
  CrmMessagesPage,
  CrmPayableOrder,
  CrmPaymentLinkRequest,
  CrmPaymentLinkResult,
  CrmQuickReply,
  CrmQuickReplyInput,
  CrmQuotationShareResult,
  CrmUploadedAttachment,
  SendCrmMessageRequest,
} from './crm-inbox.interface';
import type {
  ChatOrderDraft,
  CreateChatBookingRequest,
  CreateChatBookingResult,
  CreateChatOrderRequest,
  CreateChatOrderResult,
} from './chat-order/chat-order.interface';

interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
  meta?: Record<string, unknown>;
}

interface PaginationMeta {
  total: number;
  page: number;
  totalPages: number;
}

/** HTTP client of the store inbox (`/store/customers/crm/conversations`). */
@Injectable({ providedIn: 'root' })
export class CrmInboxService {
  private readonly http = inject(HttpClient);
  private readonly injector = inject(Injector);
  readonly baseUrl = `${environment.apiUrl}/store/customers/crm/conversations`;

  private toParams(query: CrmConversationsQuery): HttpParams {
    let params = new HttpParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') {
        params = params.set(key, String(value));
      }
    }
    return params;
  }

  list(query: CrmConversationsQuery): Observable<CrmConversationsPage> {
    return this.http
      .get<ApiResponse<CrmConversation[]>>(this.baseUrl, { params: this.toParams(query) })
      .pipe(
        map((response) => {
          const meta = (response.meta ?? {}) as Partial<PaginationMeta>;
          return {
            data: response.data,
            total: meta.total ?? response.data.length,
            page: meta.page ?? 1,
            totalPages: meta.totalPages ?? 1,
          };
        }),
      );
  }

  stats(): Observable<CrmConversationStats> {
    return this.http
      .get<ApiResponse<CrmConversationStats>>(`${this.baseUrl}/stats`)
      .pipe(map((response) => response.data));
  }

  get(id: number): Observable<CrmConversation> {
    return this.http
      .get<ApiResponse<CrmConversation>>(`${this.baseUrl}/${id}`)
      .pipe(map((response) => response.data));
  }

  /** Newest first; pass `beforeId` to page back in time. */
  messages(
    id: number,
    beforeId?: number | null,
    limit = 30,
  ): Observable<CrmMessagesPage> {
    let params = new HttpParams().set('limit', limit);
    if (beforeId) params = params.set('before_id', beforeId);
    return this.http
      .get<ApiResponse<CrmMessage[]>>(`${this.baseUrl}/${id}/messages`, {
        params,
      })
      .pipe(
        map((response) => ({
          data: response.data,
          has_more: Boolean(response.meta?.['has_more']),
          next_before_id:
            (response.meta?.['next_before_id'] as number | null) ?? null,
        })),
      );
  }

  send(id: number, data: SendCrmMessageRequest): Observable<CrmMessage> {
    return this.http
      .post<ApiResponse<CrmMessage>>(`${this.baseUrl}/${id}/messages`, data)
      .pipe(map((response) => response.data));
  }

  /** QUI-1524 · Stores the file; it goes out when its key travels in `send`. */
  uploadAttachment(
    id: number,
    type: CrmAttachmentType,
    file: File,
  ): Observable<CrmUploadedAttachment> {
    const form = new FormData();
    form.append('type', type);
    form.append('file', file, file.name);
    return this.http
      .post<ApiResponse<CrmUploadedAttachment>>(`${this.baseUrl}/${id}/attachments`, form)
      .pipe(map((response) => response.data));
  }

  /** QUI-1337 · Approved templates, with the customer's data already filled. */
  templates(id: number): Observable<CrmInboxTemplates> {
    return this.http
      .get<ApiResponse<CrmInboxTemplates>>(`${this.baseUrl}/${id}/templates`)
      .pipe(map((response) => response.data));
  }

  /**
   * Internal note. The same `clientRequestId` on a retry returns the first
   * note instead of saving it twice (QUI-1254).
   */
  addNote(id: number, body: string, clientRequestId: string): Observable<CrmMessage> {
    return this.http
      .post<ApiResponse<CrmMessage>>(`${this.baseUrl}/${id}/notes`, {
        body,
        client_request_id: clientRequestId,
      })
      .pipe(map((response) => response.data));
  }

  markRead(id: number): Observable<{ id: number; unread_count: number }> {
    return this.http
      .post<
        ApiResponse<{ id: number; unread_count: number }>
      >(`${this.baseUrl}/${id}/read`, {})
      .pipe(map((response) => response.data));
  }

  /** QUI-1537 · Every unread WhatsApp chat of the filtered list, loaded or not. */
  markAllRead(query: CrmConversationsQuery): Observable<{ updated: number }> {
    return this.http
      .post<ApiResponse<{ updated: number }>>(
        `${this.baseUrl}/read-all`,
        {},
        { params: this.toParams(query) },
      )
      .pipe(map((response) => response.data));
  }

  close(id: number): Observable<CrmConversation> {
    return this.http
      .post<ApiResponse<CrmConversation>>(`${this.baseUrl}/${id}/close`, {})
      .pipe(map((response) => response.data));
  }

  reopen(id: number): Observable<CrmConversation> {
    return this.http
      .post<ApiResponse<CrmConversation>>(`${this.baseUrl}/${id}/reopen`, {})
      .pipe(map((response) => response.data));
  }

  // ---- QUI-1256 · Customer of the conversation ----

  /** Links the only customer with this contact, or returns the candidates. */
  detectCustomer(id: number): Observable<CrmCustomerDetection> {
    return this.http
      .post<ApiResponse<CrmCustomerDetection>>(`${this.baseUrl}/${id}/customer/detect`, {})
      .pipe(map((response) => response.data));
  }

  linkCustomer(id: number, customerId: number): Observable<CrmConversation> {
    return this.http
      .post<ApiResponse<CrmConversation>>(`${this.baseUrl}/${id}/customer/link`, {
        customer_id: customerId,
      })
      .pipe(map((response) => response.data));
  }

  /** Creates the customer and links it; 409 `CRM_INBOX_007` when it exists. */
  createCustomer(id: number, data: CreateCustomerRequest): Observable<CrmConversation> {
    return this.http
      .post<ApiResponse<CrmConversation>>(`${this.baseUrl}/${id}/customer`, data)
      .pipe(map((response) => response.data));
  }

  // ---- QUI-1218 · Composer actions ----

  /** Orders of the conversation's customer with a pending balance. */
  payableOrders(id: number): Observable<CrmPayableOrder[]> {
    return this.http
      .get<ApiResponse<CrmPayableOrder[]>>(`${this.baseUrl}/${id}/payable-orders`)
      .pipe(map((response) => response.data));
  }

  sendPaymentLink(
    id: number,
    data: CrmPaymentLinkRequest,
  ): Observable<CrmPaymentLinkResult> {
    return this.http
      .post<ApiResponse<CrmPaymentLinkResult>>(`${this.baseUrl}/${id}/payment-link`, data)
      .pipe(map((response) => response.data));
  }

  shareQuotation(
    id: number,
    quotationId: number,
    clientRequestId: string,
  ): Observable<CrmQuotationShareResult> {
    return this.http
      .post<ApiResponse<CrmQuotationShareResult>>(`${this.baseUrl}/${id}/quotation-share`, {
        quotation_id: quotationId,
        client_request_id: clientRequestId,
      })
      .pipe(map((response) => response.data));
  }

  // ---- QUI-1215 · AI agent of a flow on the chat ----

  pauseAgent(id: number): Observable<CrmAgentStateView> {
    return this.http
      .post<ApiResponse<CrmAgentStateView>>(`${this.baseUrl}/${id}/agent/pause`, {})
      .pipe(map((response) => response.data));
  }

  resumeAgent(id: number): Observable<CrmAgentStateView> {
    return this.http
      .post<ApiResponse<CrmAgentStateView>>(`${this.baseUrl}/${id}/agent/resume`, {})
      .pipe(map((response) => response.data));
  }

  pendingActions(id: number): Observable<CrmAgentPendingAction[]> {
    return this.http
      .get<ApiResponse<CrmAgentPendingAction[]>>(`${this.baseUrl}/${id}/agent/pending-actions`)
      .pipe(map((response) => response.data));
  }

  /** `callKey` carries `:` characters: it travels encoded. */
  confirmPendingAction(id: number, instanceId: number, callKey: string): Observable<unknown> {
    return this.http
      .post<ApiResponse<unknown>>(
        `${this.baseUrl}/${id}/agent/pending-actions/${instanceId}/${encodeURIComponent(callKey)}/confirm`,
        {},
      )
      .pipe(
        map((response) => response.data),
        // Si la acción aprobada cobró, sale el ticket aunque se cierre el chat.
        tap({
          next: (data) => void printChargeTicket(this.injector, data),
          error: (error: unknown) => void recoverChargeTicket(this.injector, error),
        }),
        finishInBackground(),
      );
  }

  rejectPendingAction(
    id: number,
    instanceId: number,
    callKey: string,
    reason?: string,
  ): Observable<unknown> {
    return this.http
      .post<ApiResponse<unknown>>(
        `${this.baseUrl}/${id}/agent/pending-actions/${instanceId}/${encodeURIComponent(callKey)}/reject`,
        reason ? { reason } : {},
      )
      .pipe(map((response) => response.data));
  }

  assign(id: number, assignedUserId: number | null): Observable<CrmConversation> {
    return this.http
      .patch<ApiResponse<CrmConversation>>(`${this.baseUrl}/${id}/assign`, {
        assigned_user_id: assignedUserId,
      })
      .pipe(map((response) => response.data));
  }

  /** QUI-1312 · Reads only the given messages and proposes the order; creates nothing. */
  orderDraft(id: number, messageIds: number[], noteIds: number[] = []): Observable<ChatOrderDraft> {
    return this.http
      .post<ApiResponse<ChatOrderDraft>>(`${this.baseUrl}/${id}/order-draft`, {
        message_ids: messageIds,
        ...(noteIds.length ? { note_ids: noteIds } : {}),
      })
      .pipe(map((response) => response.data));
  }

  /** QUI-1312 · Creates the order the person reviewed (unpaid). */
  createOrder(id: number, data: CreateChatOrderRequest): Observable<CreateChatOrderResult> {
    return this.http
      .post<ApiResponse<CreateChatOrderResult>>(`${this.baseUrl}/${id}/orders`, data)
      .pipe(map((response) => response.data));
  }

  /** QUI-1516 · Creates the reservation the person reviewed, through the agenda. */
  createBooking(id: number, data: CreateChatBookingRequest): Observable<CreateChatBookingResult> {
    return this.http
      .post<ApiResponse<CreateChatBookingResult>>(`${this.baseUrl}/${id}/bookings`, data)
      .pipe(map((response) => response.data));
  }
}

/** QUI-1218 · Quick replies of the inbox (`/store/customers/crm/quick-replies`). */
@Injectable({ providedIn: 'root' })
export class CrmQuickRepliesService {
  private readonly http = inject(HttpClient);
  readonly baseUrl = `${environment.apiUrl}/store/customers/crm/quick-replies`;
  private readonly versionState = signal(0);
  /** Bumped on every create, update or delete: lists cached elsewhere reload. */
  readonly version = this.versionState.asReadonly();

  /** `onlyActive`: the ones the composer offers. */
  list(onlyActive = false): Observable<CrmQuickReply[]> {
    const params = onlyActive ? new HttpParams().set('active', 'true') : undefined;
    return this.http
      .get<ApiResponse<CrmQuickReply[]>>(this.baseUrl, { params })
      .pipe(map((response) => response.data));
  }

  create(data: CrmQuickReplyInput): Observable<CrmQuickReply> {
    return this.http
      .post<ApiResponse<CrmQuickReply>>(this.baseUrl, data)
      .pipe(
        map((response) => response.data),
        tap(() => this.versionState.update((v) => v + 1)),
      );
  }

  update(id: number, data: Partial<CrmQuickReplyInput>): Observable<CrmQuickReply> {
    return this.http
      .patch<ApiResponse<CrmQuickReply>>(`${this.baseUrl}/${id}`, data)
      .pipe(
        map((response) => response.data),
        tap(() => this.versionState.update((v) => v + 1)),
      );
  }

  remove(id: number): Observable<{ id: number }> {
    return this.http
      .delete<ApiResponse<{ id: number }>>(`${this.baseUrl}/${id}`)
      .pipe(
        map((response) => response.data),
        tap(() => this.versionState.update((v) => v + 1)),
      );
  }

  /** Body with the variables of the conversation already replaced. */
  render(id: number, conversationId: number): Observable<{ id: number; body: string }> {
    return this.http
      .post<ApiResponse<{ id: number; body: string }>>(`${this.baseUrl}/${id}/render`, {
        conversation_id: conversationId,
      })
      .pipe(map((response) => response.data));
  }
}
