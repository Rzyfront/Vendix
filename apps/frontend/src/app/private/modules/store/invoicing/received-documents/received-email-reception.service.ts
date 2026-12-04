import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import type { ApiEnvelope } from './received-documents.interface';
import type {
  ActivateReceivedEmailInput, DiscardReceivedEmailInput, ReceivedEmailConfiguration, ReceivedEmailGmailCode,
  ReceivedEmailMessage, ReceivedEmailMessagesPage, ReceivedEmailMessagesQuery, ReceivedEmailRetry,
  ReceivedEmailStatus, RotateReceivedEmailInput, UpdateReceivedEmailInput,
} from './received-email-reception.interface';
import { projectReceivedEmailMessage } from './received-email-reception-projection.util';

/** Stateless, cold/cancellable HTTP. No tenant data or Gmail codes are cached here. */
@Injectable({ providedIn: 'root' })
export class ReceivedEmailReceptionService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/store/invoicing/received-documents/email-reception`;
  private readonly orgBase = `${environment.apiUrl}/organization/invoicing/received-documents/email-reception`;

  /** Store rail (no `store_id`) unless an organization establishment is given. */
  private url(path: string, storeId?: number | null): string {
    return `${storeId != null ? this.orgBase : this.base}${path}`;
  }
  private scoped(storeId?: number | null, params = new HttpParams()): HttpParams {
    return storeId != null ? params.set('store_id', String(storeId)) : params;
  }

  status(storeId?: number | null): Observable<ReceivedEmailStatus> {
    return this.http.get<ApiEnvelope<ReceivedEmailStatus>>(this.url('/status', storeId), { params: this.scoped(storeId) }).pipe(map((response) => response.data));
  }
  configuration(storeId?: number | null): Observable<ReceivedEmailConfiguration> {
    return this.http.get<ApiEnvelope<ReceivedEmailConfiguration>>(this.url('/configuration', storeId), { params: this.scoped(storeId) }).pipe(map((response) => response.data));
  }
  gmailCode(storeId?: number | null): Observable<ReceivedEmailGmailCode> {
    return this.http.get<ApiEnvelope<ReceivedEmailGmailCode>>(this.url('/gmail-code', storeId), { params: this.scoped(storeId) }).pipe(map((response) => response.data));
  }
  activate(input: ActivateReceivedEmailInput, storeId?: number | null): Observable<ReceivedEmailConfiguration> {
    return this.http.post<ApiEnvelope<ReceivedEmailConfiguration>>(this.url('/activate', storeId), input, { params: this.scoped(storeId) }).pipe(map((response) => response.data));
  }
  update(input: UpdateReceivedEmailInput, storeId?: number | null): Observable<ReceivedEmailConfiguration> {
    return this.http.patch<ApiEnvelope<ReceivedEmailConfiguration>>(this.url('/configuration', storeId), input, { params: this.scoped(storeId) }).pipe(map((response) => response.data));
  }
  rotateAddress(input: RotateReceivedEmailInput, storeId?: number | null): Observable<ReceivedEmailConfiguration> {
    return this.http.post<ApiEnvelope<ReceivedEmailConfiguration>>(this.url('/rotate-address', storeId), input, { params: this.scoped(storeId) }).pipe(map((response) => response.data));
  }
  messages(query: ReceivedEmailMessagesQuery = {}, storeId?: number | null): Observable<ReceivedEmailMessagesPage> {
    const params = this.scoped(storeId, new HttpParams().set('page', String(query.page ?? 1)).set('limit', String(query.limit ?? 25))
      .set('view', query.view ?? 'history').set('archived', String(query.archived ?? false)));
    return this.http.get<ReceivedEmailMessagesPage>(this.url('/messages', storeId), { params }).pipe(map((response) => ({
      data: response.data.map(projectReceivedEmailMessage), meta: response.meta,
    })));
  }
  message(id: number, storeId?: number | null): Observable<ReceivedEmailMessage> {
    return this.http.get<ApiEnvelope<ReceivedEmailMessage>>(this.url(`/messages/${id}`, storeId), { params: this.scoped(storeId) }).pipe(map((response) => projectReceivedEmailMessage(response.data)));
  }
  discard(id: number, input: DiscardReceivedEmailInput, storeId?: number | null): Observable<ReceivedEmailMessage> {
    return this.http.post<ApiEnvelope<ReceivedEmailMessage>>(this.url(`/messages/${id}/discard`, storeId), input, { params: this.scoped(storeId) }).pipe(map((response) => projectReceivedEmailMessage(response.data)));
  }
  retry(id: number, expectedVersion: number, storeId?: number | null): Observable<ReceivedEmailRetry> {
    return this.http.post<ApiEnvelope<ReceivedEmailRetry>>(this.url(`/messages/${id}/retry`, storeId), { expected_version: expectedVersion }, { params: this.scoped(storeId) }).pipe(map((response) => response.data));
  }
}
