import { Injectable, Injector, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, map, tap } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import {
  AccountReceivable,
  AccountPayable,
  ArQueryParams,
  ApQueryParams,
  RegisterArPaymentDto,
  RegisterApPaymentDto,
  ScheduleApPaymentDto,
  CreatePaymentAgreementDto,
  CarteraDashboard,
  AgingReport,
  PaginatedResponse,
  ApBankExportResult,
  UpcomingPayable,
} from '../interfaces/cartera.interface';
import {
  AgingReportResponse,
  CarteraDashboardResponse,
  NO_CUSTOMER_NAME,
  NO_SUPPLIER_NAME,
  UpcomingScheduleResponse,
  toAgingReport,
  toCarteraDashboard,
  toPayable,
  toReceivable,
  toUpcomingPayable,
} from '../utils/cartera-response.util';
import { SaleTicketAutoPrintService } from '../../pos/services/sale-ticket-auto-print.service';
import { finishInBackground } from '../../../../../core/utils/finish-in-background.util';

/** Solo una cartera de venta apunta a una orden. */
function saleOrderOf(ar?: { source_type?: string | null; source_id?: number | null } | null): number | null {
  return ar?.source_type === 'credit_sale' || ar?.source_type === 'order' ? (ar.source_id ?? null) : null;
}

@Injectable({ providedIn: 'root' })
export class CarteraService {
  private http = inject(HttpClient);
  private injector = inject(Injector);
  private ar_url = `${environment.apiUrl}/store/accounts-receivable`;
  private ap_url = `${environment.apiUrl}/store/accounts-payable`;

  // ===== ACCOUNTS RECEIVABLE =====

  getReceivables(query: ArQueryParams = {}): Observable<PaginatedResponse<AccountReceivable>> {
    const params = this.buildParams(query);
    return this.http.get<PaginatedResponse<AccountReceivable>>(this.ar_url, { params })
      .pipe(map((res) => ({ ...res, data: res.data.map(toReceivable) })));
  }

  getReceivable(id: number): Observable<{ data: AccountReceivable }> {
    return this.http.get<{ data: AccountReceivable }>(`${this.ar_url}/${id}`)
      .pipe(map((res) => ({ ...res, data: toReceivable(res.data) })));
  }

  getArDashboard(): Observable<{ data: CarteraDashboard }> {
    return this.http.get<{ data: CarteraDashboardResponse }>(`${this.ar_url}/dashboard`)
      .pipe(map((res) => ({ ...res, data: toCarteraDashboard(res.data) })));
  }

  getArAging(): Observable<{ data: AgingReport }> {
    return this.http.get<{ data: AgingReportResponse }>(`${this.ar_url}/aging`)
      .pipe(map((res) => ({ ...res, data: toAgingReport(res.data, NO_CUSTOMER_NAME) })));
  }

  getArUpcoming(days = 7): Observable<{ data: AccountReceivable[] }> {
    return this.http.get<{ data: AccountReceivable[] }>(`${this.ar_url}/upcoming`, {
      params: { days: days.toString() },
    });
  }

  registerArPayment(id: number, dto: RegisterArPaymentDto): Observable<{ data: any }> {
    const since = Date.now();
    return this.http.post<{ data: any }>(`${this.ar_url}/${id}/payment`, dto).pipe(
      tap({
        next: (res) => {
          const orderId = saleOrderOf(res?.data?.ar);
          // Un abono no factura: el ticket no espera la factura.
          if (orderId) void this.injector.get(SaleTicketAutoPrintService).afterCharge(orderId, { invoice: false });
        },
        error: (error: unknown) =>
          void this.injector
            .get(SaleTicketAutoPrintService)
            .recoverCharge(
              error,
              // El abono no queda entre los pagos de la orden: su fecha la dice la cuenta.
              () =>
                this.getReceivable(id).pipe(
                  map(({ data }) => ({ orderIds: [saleOrderOf(data)], doneAt: data.last_payment_date })),
                ),
              { invoice: false, since },
            ),
      }),
      finishInBackground(),
    );
  }

  createArAgreement(id: number, dto: CreatePaymentAgreementDto): Observable<{ data: any }> {
    return this.http.post<{ data: any }>(`${this.ar_url}/${id}/agreement`, dto);
  }

  writeOffAr(id: number): Observable<{ data: any }> {
    return this.http.post<{ data: any }>(`${this.ar_url}/${id}/write-off`, {});
  }

  // ===== ACCOUNTS PAYABLE =====

  getPayables(query: ApQueryParams = {}): Observable<PaginatedResponse<AccountPayable>> {
    const params = this.buildParams(query);
    return this.http.get<PaginatedResponse<AccountPayable>>(this.ap_url, { params })
      .pipe(map((res) => ({ ...res, data: res.data.map(toPayable) })));
  }

  getPayable(id: number): Observable<{ data: AccountPayable }> {
    return this.http.get<{ data: AccountPayable }>(`${this.ap_url}/${id}`)
      .pipe(map((res) => ({ ...res, data: toPayable(res.data) })));
  }

  getApDashboard(): Observable<{ data: CarteraDashboard }> {
    return this.http.get<{ data: CarteraDashboardResponse }>(`${this.ap_url}/dashboard`)
      .pipe(map((res) => ({ ...res, data: toCarteraDashboard(res.data) })));
  }

  getApAging(): Observable<{ data: AgingReport }> {
    return this.http.get<{ data: AgingReportResponse }>(`${this.ap_url}/aging`)
      .pipe(map((res) => ({ ...res, data: toAgingReport(res.data, NO_SUPPLIER_NAME) })));
  }

  getApUpcoming(days = 7): Observable<{ data: UpcomingPayable[] }> {
    return this.http.get<{ data: UpcomingScheduleResponse[] }>(`${this.ap_url}/upcoming`, {
      params: { days: days.toString() },
    })
      .pipe(map((res) => ({ ...res, data: res.data.map(toUpcomingPayable) })));
  }

  registerApPayment(id: number, dto: RegisterApPaymentDto): Observable<{ data: any }> {
    return this.http.post<{ data: any }>(`${this.ap_url}/${id}/payment`, dto);
  }

  scheduleApPayment(id: number, dto: ScheduleApPaymentDto): Observable<{ data: any }> {
    return this.http.post<{ data: any }>(`${this.ap_url}/${id}/schedule`, dto);
  }

  writeOffAp(id: number): Observable<{ data: any }> {
    return this.http.post<{ data: any }>(`${this.ap_url}/${id}/write-off`, {});
  }

  /** QUI-1113: el backend responde JSON con el CSV, el total y la referencia del lote. */
  batchExportAp(filters?: {
    supplier_ids?: number[];
    date_from?: string;
    date_to?: string;
  }): Observable<{ data: ApBankExportResult }> {
    return this.http.post<{ data: ApBankExportResult }>(`${this.ap_url}/batch-export`, filters || {});
  }

  // ===== UTILS =====

  private buildParams(query: Record<string, any>): Record<string, string> {
    const params: Record<string, string> = {};
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') {
        params[key] = String(value);
      }
    }
    return params;
  }
}
