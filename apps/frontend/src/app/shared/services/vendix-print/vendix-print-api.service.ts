import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';

import { environment } from '../../../../environments/environment';
import { savedPrintDeviceKey } from './print-device';
import {
  ClaimedPrintJob,
  PrintAgent,
  PrintAgentChanges,
  PrintCoverage,
  PrintJob,
  PrintJobStatus,
  PrintOverviewRow,
  PrintPrinter,
  PrintRoute,
  PrintRouteScopes,
  PrintSummary,
  ReleasePrintRoute,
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
    return this.http
      .get<{ data: PrintSummary }>(`${this.baseUrl}/summary`, { params: this.device() })
      .pipe(data());
  }

  /** Para reconocer a este navegador si es un equipo que imprime. */
  private device(): Record<string, string> {
    const device_key = savedPrintDeviceKey();
    return device_key ? { device_key } : {};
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
    return this.http
      .get<{ data: PrintAgent[] }>(`${this.baseUrl}/agents`, { params: this.device() })
      .pipe(data());
  }

  updateAgent(id: number, changes: PrintAgentChanges): Observable<unknown> {
    return this.http.patch(`${this.baseUrl}/agents/${id}`, changes);
  }

  /** Responde 409 (`VENDIX_PRINT_CONFLICT_001`) si falta decir quién manda. */
  setCoverage(id: number, coverage: PrintCoverage): Observable<unknown> {
    return this.http.put(`${this.baseUrl}/agents/${id}/coverage`, coverage);
  }

  /** «Usar este equipo»: este navegador pasa a ser un equipo que imprime. */
  registerBrowser(device_key: string, name: string): Observable<unknown> {
    return this.http.post(`${this.baseUrl}/browser-agents`, { device_key, name });
  }

  claimInBrowser(device_key: string): Observable<{ is_agent: boolean; jobs: ClaimedPrintJob[] }> {
    return this.http
      .post<{ data: { is_agent: boolean; jobs: ClaimedPrintJob[] } }>(
        `${this.baseUrl}/browser-agents/claim`,
        { device_key },
      )
      .pipe(data());
  }

  startInBrowser(
    { id, claim_id }: ClaimedPrintJob,
    device_key: string,
  ): Observable<{ can_print: boolean }> {
    return this.http
      .post<{ data: { can_print: boolean } }>(`${this.baseUrl}/browser-agents/jobs/${id}/start`, {
        device_key,
        claim_id,
      })
      .pipe(data());
  }

  finishInBrowser(
    { id, claim_id }: ClaimedPrintJob,
    device_key: string,
    outcome: { result: 'printed' | 'failed' | 'unknown'; error_message?: string },
  ): Observable<unknown> {
    return this.http.post(`${this.baseUrl}/browser-agents/jobs/${id}/result`, {
      device_key,
      claim_id,
      ...outcome,
    });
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
  printTest(printerId: number, label?: string): Observable<PrintJob> {
    return this.http
      .post<{ data: PrintJob }>(`${this.baseUrl}/printers/${printerId}/test`, {
        request_id: crypto.randomUUID(),
        ...(label && { label }),
      })
      .pipe(data());
  }

  /** «Qué sale y dónde». */
  overview(): Observable<PrintOverviewRow[]> {
    return this.http.get<{ data: PrintOverviewRow[] }>(`${this.baseUrl}/overview`).pipe(data());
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

  /** Esa impresora deja de imprimirlo; las demás de la regla siguen. */
  releaseRoute(route: ReleasePrintRoute): Observable<unknown> {
    return this.http.post(`${this.baseUrl}/routes/release`, route);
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
