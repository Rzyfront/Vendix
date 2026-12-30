import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { catchError, map, Observable, of } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import type { BankAccountOption } from '../../../../../shared/components/payment-collector/payment-collector.model';
import type { BankAccountChanges } from '../../../../../shared/utils/bank-account-changes.util';
import {
  OrderAutoFinishStatus,
  OrderPaymentSeal,
  Acknowledgements,
  BankNotice,
  CandidatesResult,
  NoticeFilters,
  Page,
  PaymentCenterDetail,
  PaymentCenterFilters,
  PaymentCenterItem,
  PaymentCenterSummary,
  RevertResult,
  StoreBankAccount,
  TransferMark,
  ValidateResult,
} from '../interfaces/payment-center.interface';

interface Envelope<T> {
  data: T;
}

interface PaginatedEnvelope<T> {
  data: T[];
  meta?: { total?: number; page?: number; limit?: number; totalPages?: number };
}

/**
 * QUI-1197 · API del módulo Pagos (`store/payment-center`). Ver y validar
 * usan permisos propios (`store:payments:view` / `store:payments:validate`).
 */
@Injectable({ providedIn: 'root' })
export class PaymentCenterService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/store/payment-center`;

  list(filters: PaymentCenterFilters): Observable<Page<PaymentCenterItem>> {
    return this.http
      .get<PaginatedEnvelope<PaymentCenterItem>>(`${this.base}/payments`, { params: toParams(filters) })
      .pipe(map((r) => toPage(r, filters.limit)));
  }

  summary(filters: Partial<PaymentCenterFilters>): Observable<PaymentCenterSummary> {
    const { page: _page, limit: _limit, ...rest } = filters;
    return this.http
      .get<Envelope<PaymentCenterSummary>>(`${this.base}/payments/summary`, { params: toParams(rest) })
      .pipe(map((r) => r.data));
  }

  queue(filters: PaymentCenterFilters): Observable<Page<PaymentCenterItem>> {
    return this.http
      .get<PaginatedEnvelope<PaymentCenterItem>>(`${this.base}/queue`, { params: toParams(filters) })
      .pipe(map((r) => toPage(r, filters.limit)));
  }

  detail(ref: string): Observable<PaymentCenterDetail> {
    return this.http
      .get<Envelope<PaymentCenterDetail>>(`${this.base}/payments/${encodeURIComponent(ref)}`)
      .pipe(map((r) => r.data));
  }

  /** Mark of every transfer of an order. */
  orderVerification(orderId: number): Observable<TransferMark[]> {
    return this.http
      .get<Envelope<TransferMark[]>>(`${this.base}/orders/${orderId}/verification`)
      .pipe(map((r) => (Array.isArray(r?.data) ? r.data : [])));
  }

  /** Vendix seal of each order that has one (100 orders per request). */
  orderSeals(orderIds: number[]): Observable<OrderPaymentSeal[]> {
    return this.http
      .get<Envelope<OrderPaymentSeal[]>>(`${this.base}/orders/seals`, { params: { ids: orderIds.join(',') } })
      .pipe(map((r) => (Array.isArray(r?.data) ? r.data : [])));
  }

  /** Why an order with its payment validated is still open; null when there is nothing to say. */
  orderAutoFinish(orderId: number): Observable<OrderAutoFinishStatus | null> {
    return this.http
      .get<Envelope<OrderAutoFinishStatus | null>>(`${this.base}/orders/${orderId}/auto-finish`)
      .pipe(map((r) => r?.data ?? null));
  }

  paymentCandidates(ref: string): Observable<CandidatesResult> {
    return this.http
      .get<Envelope<CandidatesResult>>(`${this.base}/payments/${encodeURIComponent(ref)}/candidates`)
      .pipe(map((r) => r.data));
  }

  validate(ref: string, body: { notice_id?: number } & Acknowledgements = {}): Observable<ValidateResult> {
    return this.http
      .post<Envelope<ValidateResult>>(`${this.base}/payments/${encodeURIComponent(ref)}/validate`, body)
      .pipe(map((r) => r.data));
  }

  reject(ref: string, reason: string): Observable<unknown> {
    return this.http.post(`${this.base}/payments/${encodeURIComponent(ref)}/reject`, { reason });
  }

  revert(ref: string, reason: string): Observable<RevertResult> {
    return this.http
      .post<Envelope<RevertResult>>(`${this.base}/payments/${encodeURIComponent(ref)}/revert`, { reason })
      .pipe(map((r) => r.data));
  }

  notices(filters: NoticeFilters): Observable<Page<BankNotice>> {
    return this.http
      .get<PaginatedEnvelope<BankNotice>>(`${this.base}/notices`, { params: toParams(filters) })
      .pipe(map((r) => toPage(r, filters.limit)));
  }

  notice(id: number): Observable<BankNotice> {
    return this.http.get<Envelope<BankNotice>>(`${this.base}/notices/${id}`).pipe(map((r) => r.data));
  }

  /** Original email of the notice (.eml), while it is kept (D18 of PR1). */
  noticeRaw(id: number): Observable<Blob> {
    return this.http.get(`${this.base}/notices/${id}/raw`, { responseType: 'blob' });
  }

  noticeCandidates(id: number): Observable<CandidatesResult> {
    return this.http
      .get<Envelope<CandidatesResult>>(`${this.base}/notices/${id}/candidates`)
      .pipe(map((r) => r.data));
  }

  linkNotice(id: number, paymentRef: string, acks: Acknowledgements = {}): Observable<ValidateResult> {
    const body: { payment_ref: string } & Acknowledgements = { payment_ref: paymentRef, ...acks };
    return this.http
      .post<Envelope<ValidateResult>>(`${this.base}/notices/${id}/link`, body)
      .pipe(map((r) => r.data));
  }

  /** Cuentas bancarias activas de la tienda (filtro y cuentas de destino). */
  bankAccounts(): Observable<StoreBankAccount[]> {
    return this.http
      .get<Envelope<StoreBankAccount[]>>(`${this.base}/bank-accounts`)
      .pipe(map((r) => (Array.isArray(r?.data) ? r.data : [])));
  }

  /** Alta de una cuenta de la tienda (mismo servicio que la configuración de pagos; si ya existe, la devuelve). */
  createBankAccount(account: BankAccountOption): Observable<BankAccountOption & { id: number }> {
    return this.http
      .post<Envelope<BankAccountOption & { id: number }>>(`${environment.apiUrl}/store/payments/bank-accounts`, account)
      .pipe(map((r) => r.data));
  }

  /** Las cuentas con todos sus datos, para corregirlas (QUI-1461). Pide permiso de configurar pagos. */
  editableBankAccounts(): Observable<BankAccountOption[]> {
    return this.http
      .get<Envelope<BankAccountOption[]>>(`${environment.apiUrl}/store/payments/bank-accounts`)
      .pipe(map((r) => (Array.isArray(r?.data) ? r.data.filter((account) => account.can_edit !== false) : [])));
  }

  updateBankAccount(id: number, changes: BankAccountChanges): Observable<unknown> {
    return this.http.patch(`${environment.apiUrl}/store/payments/bank-accounts/${id}`, changes);
  }

  /**
   * Whether the validation assistant is on for the store. With it off the list
   * and the queue hide the «Asistente» column instead of saying «Sin aviso».
   */
  assistantEnabled(): Observable<boolean> {
    return this.http
      .get<Envelope<{ enabled?: boolean }>>(`${this.base}/assistant/settings`)
      .pipe(
        map((r) => !!r?.data?.enabled),
        catchError(() => of(false)),
      );
  }

  discardNotice(id: number, reason: string): Observable<unknown> {
    return this.http.post(`${this.base}/notices/${id}/discard`, { reason });
  }
}

/** Arma los query params: listas como valores repetidos, vacíos fuera. */
export function toParams(filters: object): HttpParams {
  let params = new HttpParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null && item !== '') params = params.append(key, String(item));
      }
      continue;
    }
    params = params.set(key, String(value));
  }
  return params;
}

function toPage<T>(response: PaginatedEnvelope<T>, limit: number): Page<T> {
  const rows = Array.isArray(response?.data) ? response.data : [];
  const meta = response?.meta ?? {};
  const total = meta.total ?? rows.length;
  const size = meta.limit ?? limit;
  return {
    data: rows,
    total,
    page: meta.page ?? 1,
    limit: size,
    totalPages: Math.max(1, meta.totalPages ?? Math.ceil(total / Math.max(1, size))),
  };
}
