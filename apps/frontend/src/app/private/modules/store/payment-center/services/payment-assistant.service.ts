import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { map, Observable } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import {
  AssistantConnectionStatus,
  AssistantGmailCode,
  AssistantSettings,
  AssistantSettingsUpdate,
  AssistantTestResult,
} from '../interfaces/payment-assistant.interface';

interface Envelope<T> {
  data: T;
}

/** QUI-1197 F3 · API of the payment assistant configuration. */
@Injectable({ providedIn: 'root' })
export class PaymentAssistantService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/store/payment-center/assistant`;

  settings(): Observable<AssistantSettings> {
    return this.http.get<Envelope<AssistantSettings>>(`${this.base}/settings`).pipe(map((r) => r.data));
  }

  update(changes: AssistantSettingsUpdate): Observable<AssistantSettings> {
    return this.http
      .patch<Envelope<AssistantSettings>>(`${this.base}/settings`, changes)
      .pipe(map((r) => r.data));
  }

  rotateMailbox(): Observable<{ address: string; rotated_at: string }> {
    return this.http
      .post<Envelope<{ address: string; rotated_at: string }>>(`${this.base}/mailbox/rotate`, {})
      .pipe(map((r) => r.data));
  }

  gmailCode(): Observable<AssistantGmailCode> {
    return this.http.get<Envelope<AssistantGmailCode>>(`${this.base}/gmail-code`).pipe(map((r) => r.data));
  }

  status(): Observable<AssistantConnectionStatus> {
    return this.http
      .get<Envelope<AssistantConnectionStatus>>(`${this.base}/status`)
      .pipe(map((r) => r.data));
  }

  /** First poll without `since`; later polls send back the `since` the server returned. */
  testResult(since?: string): Observable<AssistantTestResult> {
    const params: Record<string, string> = since ? { since } : {};
    return this.http
      .get<Envelope<AssistantTestResult>>(`${this.base}/test-result`, { params })
      .pipe(map((r) => r.data));
  }
}
