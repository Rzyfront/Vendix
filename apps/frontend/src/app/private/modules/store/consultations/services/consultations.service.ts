import { Injectable, Injector, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { map, tap } from 'rxjs/operators';
import { environment } from '../../../../../../environments/environment';
import { finishInBackground } from '../../../../../core/utils/finish-in-background.util';
import { SaleTicketAutoPrintService } from '../../pos/services/sale-ticket-auto-print.service';
import { ConsultationBooking, ConsultationContext, ConsultationNote } from '../interfaces/consultation.interface';

@Injectable({ providedIn: 'root' })
export class ConsultationsService {
  private http = inject(HttpClient);
  private injector = inject(Injector);
  private apiUrl = `${environment.apiUrl}/store/consultations`;

  getToday(date?: string): Observable<ConsultationBooking[]> {
    const params: any = {};
    if (date) params.date = date;
    return this.http.get<any>(this.apiUrl, { params }).pipe(map(r => r.data));
  }

  getContext(bookingId: number): Observable<ConsultationContext> {
    return this.http.get<any>(`${this.apiUrl}/${bookingId}`).pipe(map(r => r.data));
  }

  saveNotes(bookingId: number, notes: ConsultationNote[]): Observable<any> {
    return this.http.post<any>(`${this.apiUrl}/${bookingId}/notes`, { notes });
  }

  saveResponses(bookingId: number, responses: any[]): Observable<any> {
    return this.http.post<any>(`${this.apiUrl}/${bookingId}/responses`, { responses });
  }

  checkIn(bookingId: number): Observable<any> {
    return this.http.patch<any>(`${this.apiUrl}/${bookingId}/check-in`, {});
  }

  start(bookingId: number): Observable<any> {
    return this.http.patch<any>(`${this.apiUrl}/${bookingId}/start`, {});
  }

  complete(bookingId: number): Observable<any> {
    const since = Date.now();
    return this.http.patch<any>(`${this.apiUrl}/${bookingId}/complete`, {}).pipe(
      // Solo viene si el anticipo recibido en caja pagó la orden.
      tap({
        next: (response) => {
          const orderId = response?.data?.deposit_order_id;
          if (orderId) void this.injector.get(SaleTicketAutoPrintService).afterCharge(orderId);
        },
        error: (error: unknown) =>
          void this.injector.get(SaleTicketAutoPrintService).recoverCharge(
            error,
            () =>
              this.http
                .get<{ data?: { booking?: { status?: string; order_id?: number | null; updated_at?: string } } }>(`${this.apiUrl}/${bookingId}`)
                .pipe(
                  map(({ data }) =>
                    data?.booking?.status === 'completed' ? { orderIds: [data.booking.order_id], doneAt: data.booking.updated_at } : null,
                  ),
                ),
            { deskDeposit: true, since },
          ),
      }),
      finishInBackground(),
    );
  }
}
