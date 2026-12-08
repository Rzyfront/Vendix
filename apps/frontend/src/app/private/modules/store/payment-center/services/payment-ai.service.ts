import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { map, Observable } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import { AssistantAiUsage, PaymentAi, PaymentAiReanalyzeResult } from '../interfaces/payment-ai.interface';

interface Envelope<T> {
  data: T;
}

/**
 * QUI-1197 F4 · API of the optional AI reading (`store/payment-center`).
 * Seeing it needs `store:payments:view`; re-analyzing needs `store:payments:validate`.
 */
@Injectable({ providedIn: 'root' })
export class PaymentAiService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/store/payment-center`;

  getPaymentAi(ref: string): Observable<PaymentAi> {
    return this.http
      .get<Envelope<PaymentAi>>(`${this.base}/payments/${encodeURIComponent(ref)}/ai`)
      .pipe(map((r) => r.data));
  }

  /** Charges the AI balance again: the caller must have asked for confirmation first. */
  reanalyzePayment(ref: string): Observable<PaymentAiReanalyzeResult> {
    return this.http
      .post<Envelope<PaymentAiReanalyzeResult>>(`${this.base}/payments/${encodeURIComponent(ref)}/ai/reanalyze`, {
        confirm: true,
      })
      .pipe(map((r) => r.data));
  }

  getAssistantAiUsage(): Observable<AssistantAiUsage> {
    return this.http.get<Envelope<AssistantAiUsage>>(`${this.base}/assistant/ai-usage`).pipe(map((r) => r.data));
  }
}
