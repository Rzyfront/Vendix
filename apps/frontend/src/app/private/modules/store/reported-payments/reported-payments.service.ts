import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../environments/environment';
import type { OpenReportedPayment, OrderReportedPayments, ReportPaymentInput } from './reported-payments.model';

/** QUI-1519 — avisos de pago: quedan pendientes hasta que caja los registre. */
@Injectable({ providedIn: 'root' })
export class ReportedPaymentsService {
  private readonly http = inject(HttpClient);
  private readonly api = `${environment.apiUrl}/store`;

  /** Los de toda la tienda, por registrar. */
  listOpen(): Observable<OpenReportedPayment[]> {
    return this.http
      .get<{ data: OpenReportedPayment[] }>(`${this.api}/reported-payments`)
      .pipe(map((response) => response.data ?? []));
  }

  forOrder(orderId: number): Observable<OrderReportedPayments> {
    return this.http
      .get<{ data: OrderReportedPayments }>(this.url(orderId))
      .pipe(map((response) => response.data));
  }

  report(orderId: number, input: ReportPaymentInput, receipt: File | null): Observable<OrderReportedPayments> {
    return this.http
      .post<{ data: OrderReportedPayments }>(this.url(orderId), this.form(input, receipt))
      .pipe(map((response) => response.data));
  }

  correct(
    orderId: number,
    paymentId: number,
    input: ReportPaymentInput,
    receipt: File | null,
  ): Observable<OrderReportedPayments> {
    return this.http
      .patch<{ data: OrderReportedPayments }>(`${this.url(orderId)}/${paymentId}`, this.form(input, receipt))
      .pipe(map((response) => response.data));
  }

  withdraw(orderId: number, paymentId: number): Observable<OrderReportedPayments> {
    return this.http
      .delete<{ data: OrderReportedPayments }>(`${this.url(orderId)}/${paymentId}`)
      .pipe(map((response) => response.data));
  }

  private url(orderId: number): string {
    return `${this.api}/orders/${orderId}/reported-payments`;
  }

  private form(input: ReportPaymentInput, receipt: File | null): FormData {
    const form = new FormData();
    form.append('store_payment_method_id', String(input.store_payment_method_id));
    form.append('amount', String(input.amount));
    if (input.payment_reference) form.append('payment_reference', input.payment_reference);
    if (input.idempotency_key) form.append('idempotency_key', input.idempotency_key);
    if (receipt) form.append('file', receipt, receipt.name || 'comprobante');
    return form;
  }
}
