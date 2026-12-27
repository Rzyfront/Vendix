import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';

import { environment } from '../../../../environments/environment';
import {
  PrintAgent,
  PrintJob,
  PrintJobStatus,
  PrintPrinter,
  PrintRoute,
  PrintRouteScopes,
  PrintSummary,
  SavePrintRoute,
  SendLocalPrint,
  SendPrint,
  SentPrint,
} from './vendix-print.models';

const data = <T>() => map((response: { data: T }) => response.data);

/** Llamadas a `store/vendix-print`. */
@Injectable({ providedIn: 'root' })
export class VendixPrintApiService {
  private readonly http = inject(HttpClient);
  readonly baseUrl = `${environment.apiUrl}/store/vendix-print`;

  summary(): Observable<PrintSummary> {
    return this.http.get<{ data: PrintSummary }>(`${this.baseUrl}/summary`).pipe(data());
  }

  createPairingCode(): Observable<{ code: string; expires_in_seconds: number }> {
    return this.http
      .post<{ data: { code: string; expires_in_seconds: number } }>(
        `${this.baseUrl}/pairing-codes`,
        {},
      )
      .pipe(data());
  }

  agents(): Observable<PrintAgent[]> {
    return this.http.get<{ data: PrintAgent[] }>(`${this.baseUrl}/agents`).pipe(data());
  }

  renameAgent(id: number, name: string): Observable<unknown> {
    return this.http.patch(`${this.baseUrl}/agents/${id}`, { name });
  }

  revokeAgent(id: number): Observable<unknown> {
    return this.http.delete(`${this.baseUrl}/agents/${id}`);
  }

  updatePrinter(
    id: number,
    changes: Partial<Pick<PrintPrinter, 'name' | 'paper_width_mm' | 'dpi' | 'is_active'>>,
  ): Observable<unknown> {
    return this.http.patch(`${this.baseUrl}/printers/${id}`, changes);
  }

  /** `request_id`: uno por pulsación, para que un reenvío no imprima dos veces. */
  printTest(printerId: number): Observable<PrintJob> {
    return this.http
      .post<{ data: PrintJob }>(`${this.baseUrl}/printers/${printerId}/test`, {
        request_id: crypto.randomUUID(),
      })
      .pipe(data());
  }

  routes(): Observable<PrintRoute[]> {
    return this.http.get<{ data: PrintRoute[] }>(`${this.baseUrl}/routes`).pipe(data());
  }

  routeScopes(): Observable<PrintRouteScopes> {
    return this.http.get<{ data: PrintRouteScopes }>(`${this.baseUrl}/routes/scopes`).pipe(data());
  }

  saveRoute(route: SavePrintRoute): Observable<unknown> {
    return this.http.put(`${this.baseUrl}/routes`, route);
  }

  removeRoute(id: number): Observable<unknown> {
    return this.http.delete(`${this.baseUrl}/routes/${id}`);
  }

  jobs(limit: number, status: PrintJobStatus[] = []): Observable<PrintJob[]> {
    let params = new HttpParams().set('limit', limit);
    if (status.length) params = params.set('status', status.join(','));
    return this.http.get<{ data: PrintJob[] }>(`${this.baseUrl}/jobs`, { params }).pipe(data());
  }

  send(print: SendPrint): Observable<SentPrint> {
    return this.http.post<{ data: SentPrint }>(`${this.baseUrl}/jobs`, print).pipe(data());
  }

  /** `null` = sin impresora: la hoja se imprime desde el navegador. */
  sendLocal(print: SendLocalPrint): Observable<PrintJob | null> {
    return this.http
      .post<{ data: { job: PrintJob | null } }>(`${this.baseUrl}/documents`, print)
      .pipe(map((response) => response.data.job));
  }

  /**
   * La saca de la cola y devuelve la hoja para el navegador. Con el mismo
   * `requestId` la vuelve a entregar: sirve si se perdió la respuesta.
   */
  takeForBrowser(id: number, requestId: string): Observable<{ html: string; copies: number }> {
    return this.http
      .post<{ data: { html: string; copies: number } }>(`${this.baseUrl}/jobs/${id}/browser`, {
        request_id: requestId,
      })
      .pipe(data());
  }

  /** «Reintentar» o, con `printerId`, «Usar otra impresora». */
  retry(id: number, printerId?: number): Observable<PrintJob> {
    return this.http
      .post<{ data: PrintJob }>(`${this.baseUrl}/jobs/${id}/retry`, {
        ...(printerId && { printer_id: printerId }),
      })
      .pipe(data());
  }

  cancel(id: number): Observable<unknown> {
    return this.http.post(`${this.baseUrl}/jobs/${id}/cancel`, {});
  }

  confirmPrinted(id: number): Observable<unknown> {
    return this.http.post(`${this.baseUrl}/jobs/${id}/confirm-printed`, {});
  }
}
