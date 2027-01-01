import { Injectable, Injector, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { defer, type MonoTypeOperatorFunction, Observable, of, throwError } from 'rxjs';
import { catchError, map, shareReplay, tap } from 'rxjs/operators';
import { environment } from '../../../../../../environments/environment';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { finishInBackground } from '../../../../../core/utils/finish-in-background.util';
import { happenedSince } from '../../../../../core/utils/request-outcome.util';
import {
  StoreScopedCache,
  activeStoreId,
} from '../../../../../core/utils/store-scoped-cache';
import {
  AiScanJobOptions,
  AiScanJobService,
} from '../../../../../core/services/ai-scan-job.service';
import {
  DispatchTicketPrintService,
  type ConfirmedDispatchNote,
} from '../../dispatch-ticket/services/dispatch-ticket-print.service';
import { ConfirmDispatchNoteItemSerialsDto } from '../../dispatch-notes/interfaces/dispatch-note.interface';
import {
  AddStopDto,
  CloseDispatchRouteDto,
  ConfirmRouteSheetDto,
  ConfirmRouteSheetResult,
  CreateDispatchRouteDto,
  CreateStopDto,
  DispatchRoute,
  DispatchRouteQuery,
  DispatchRouteStats,
  DispatchRouteStop,
  MapStopsResponse,
  PaginatedDispatchRoutesResponse,
  PaginatedMonitorResponse,
  QuickCloseDto,
  QuickClosePreview,
  QuickCloseStopDto,
  RouteCloseOptions,
  ReleaseStopDto,
  ReorderStopEntry,
  RouteSheetMatchResult,
  RouteSheetScanResult,
  SettleStopDto,
  VoidDispatchRouteDto,
} from '../interfaces/planilla.interface';
import { SaleTicketAutoPrintService, type RouteCharge } from '../../pos/services/sale-ticket-auto-print.service';

/**
 * Stats cards cache, one entry per store and emptied on every store switch
 * (QUI-1021): the backend resolves the store from the session, so the URL
 * alone does not say whose stats a response holds.
 */
const statsCache = new StoreScopedCache<DispatchRouteStats>(30_000);

@Injectable({ providedIn: 'root' })
export class PlanillasRutasService {
  private readonly apiUrl = environment.apiUrl;
  private readonly http = inject(HttpClient);
  private readonly aiScanJobs = inject(AiScanJobService);
  private readonly authFacade = inject(AuthFacade);
  private readonly injector = inject(Injector);

  /**
   * Ticket de venta de cada orden en la que entró dinero. El tiquete de despacho
   * no sale: la mercancía ya está en ruta. `route` espera el pago y la entrega, que
   * el servidor puede registrar después de responder.
   */
  private printSaleTickets(orderIds: ReadonlyArray<number | undefined> = [], route: RouteCharge): void {
    for (const id of orderIds) {
      if (!id) continue;
      void this.injector.get(SaleTicketAutoPrintService).afterCharge(id, { dispatch: false, route });
    }
  }

  /**
   * Se perdió la respuesta: se relee la ruta y sale el ticket de las paradas con dinero
   * que se liquidaron en este intento (todas, o solo `stopIds`).
   */
  private recoverSaleTickets<T>(
    routeId: number,
    route: RouteCharge,
    stopIds?: readonly number[],
  ): MonoTypeOperatorFunction<T> {
    return (request$) =>
      defer(() => {
        const since = Date.now();
        const collected = () =>
          this.getOne(routeId).pipe(
            map(({ stops }) => ({
              orderIds: (stops ?? [])
                .filter(
                  (stop) =>
                    (!stopIds || stopIds.includes(stop.id)) &&
                    Number(stop.collected_amount) > 0 &&
                    happenedSince(stop.settled_at, since),
                )
                .map((stop) => stop.dispatch_note?.order?.id),
            })),
          );
        return request$.pipe(
          tap({
            error: (error: unknown) =>
              void this.injector
                .get(SaleTicketAutoPrintService)
                .recoverCharge(error, collected, { dispatch: false, route }),
          }),
        );
      });
  }

  list(query: DispatchRouteQuery = {}): Observable<PaginatedDispatchRoutesResponse> {
    const params = new URLSearchParams();
    Object.entries(query).forEach(([k, v]) => {
      if (Array.isArray(v)) {
        // Arrays go comma-separated (`status=draft,dispatched`); empty → omitted.
        if (v.length > 0) params.append(k, v.join(','));
      } else if (v !== undefined && v !== null && v !== '') {
        params.append(k, String(v));
      }
    });
    return this.http
      .get<any>(`${this.apiUrl}/store/dispatch-routes?${params.toString()}`)
      .pipe(
        map((r) => r.data as PaginatedDispatchRoutesResponse),
        catchError((e) => throwError(() => new Error(this.extractMessage(e)))),
      );
  }

  /**
   * Fetches the shipping mini-P&L monitor slice (recaudo, freight revenue,
   * transport cost, freight margin and settlement status per route). Same
   * unwrap pattern as the other reads — `ResponseService` wraps the body as
   * `{ success, message, data: { data, pagination } }`, so we `map(r => r.data)`.
   * `GET /store/dispatch-routes/monitor` accepts only `page` / `limit`.
   */
  getMonitor(
    query: { page?: number; limit?: number } = {},
  ): Observable<PaginatedMonitorResponse> {
    const params = new URLSearchParams();
    Object.entries(query).forEach(([k, v]) => {
      if (v !== undefined && v !== null) {
        params.append(k, String(v));
      }
    });
    return this.http
      .get<any>(`${this.apiUrl}/store/dispatch-routes/monitor?${params.toString()}`)
      .pipe(
        map((r) => r.data as PaginatedMonitorResponse),
        catchError((e) => throwError(() => new Error(this.extractMessage(e)))),
      );
  }

  getOne(id: number): Observable<DispatchRoute> {
    return this.http
      .get<any>(`${this.apiUrl}/store/dispatch-routes/${id}`)
      .pipe(
        map((r) => r.data as DispatchRoute),
        // Conserva el status HTTP: el detalle distingue 404 (ruta inexistente o
        // de otra tienda) de un fallo de red para su estado vacío (QUI-1058).
        catchError((e) =>
          throwError(() =>
            Object.assign(new Error(this.extractMessage(e)), { status: e?.status as number | undefined }),
          ),
        ),
      );
  }

  /**
   * Fetches the map payload for a route: origin + geolocated pending stops +
   * the pending stops that could not be located. Same unwrap pattern as the
   * other reads (`ResponseService` wraps the body as `{ success, message, data }`).
   * `GET /store/dispatch-routes/:id/map-stops`.
   */
  getMapStops(routeId: number): Observable<MapStopsResponse> {
    return this.http
      .get<any>(`${this.apiUrl}/store/dispatch-routes/${routeId}/map-stops`)
      .pipe(
        map((r) => r.data as MapStopsResponse),
        catchError((e) => throwError(() => new Error(this.extractMessage(e)))),
      );
  }

  /**
   * Persists a new stop visiting order.
   * `PATCH /store/dispatch-routes/:id/stops/reorder` with body `{ order }`
   * where each entry is `{ stopId, sequence }` (sequence >= 1). Returns the
   * refreshed route. Backend errors: 404 (foreign route), 409
   * `DSP_ROUTE_NOT_EDITABLE_001` (status ∉ {draft,dispatched}), 400 (duplicate
   * or foreign stopId/sequence).
   */
  reorderStops(routeId: number, order: ReorderStopEntry[]): Observable<DispatchRoute> {
    return this.http
      .patch<any>(`${this.apiUrl}/store/dispatch-routes/${routeId}/stops/reorder`, { order })
      .pipe(
        map((r) => r.data as DispatchRoute),
        tap(() => this.invalidateStatsCache()),
        catchError((e) => throwError(() => new Error(this.extractMessage(e)))),
      );
  }

  getStats(): Observable<DispatchRouteStats> {
    const storeId = activeStoreId(this.authFacade);
    const cached = statsCache.get(storeId);
    if (cached) {
      return cached;
    }
    const stats$ = this.http
      .get<any>(`${this.apiUrl}/store/dispatch-routes/stats`)
      .pipe(
        map((r) => r.data as DispatchRouteStats),
        shareReplay({ bufferSize: 1, refCount: false }),
        tap(() => statsCache.touch(storeId)),
      );
    statsCache.set(storeId, stats$);
    return stats$;
  }

  invalidateStatsCache() {
    statsCache.clear();
  }

  create(dto: CreateDispatchRouteDto): Observable<DispatchRoute> {
    return this.http
      .post<any>(`${this.apiUrl}/store/dispatch-routes`, dto)
      .pipe(
        (request$) => this.confirming(request$),
        map((r) => r.data as DispatchRoute),
        catchError((e) => throwError(() => new Error(this.extractMessage(e)))),
      );
  }

  /**
   * La petición confirma remisiones: salir de la pantalla suelta la suscripción
   * de quien llamó, no la petición, para que su tiquete salga igual.
   */
  private confirming<R extends { data?: { confirmed_dispatch_notes?: ConfirmedDispatchNote[] } }>(
    request$: Observable<R>,
  ): Observable<R> {
    return request$.pipe(
      tap((r) => this.printConfirmed(r?.data?.confirmed_dispatch_notes)),
      tap(() => this.invalidateStatsCache()),
      shareReplay({ bufferSize: 1, refCount: false }),
    );
  }

  /** La planilla confirma los borradores que recibe: aquí sale el tiquete de cada uno. */
  private printConfirmed(notes: ConfirmedDispatchNote[] | undefined): void {
    if (notes?.length) void this.injector.get(DispatchTicketPrintService).printConfirmed(notes);
  }

  /**
   * Append stops (dispatch notes) to an existing route.
   * `POST /store/dispatch-routes/:id/stops`.
   * Used by the "Generar Remisión" wizard when assigning a freshly-created
   * dispatch note to an already-existing route, and by the "Agregar remisiones"
   * modal on the planilla detail. The backend de-duplicates and appends to the
   * tail of the stop sequence, so callers may omit `stop_sequence`
   * (`AddStopDto`); `CreateStopDto` is still assignable for legacy callers.
   */
  addStops(
    routeId: number,
    dto: { stops: AddStopDto[]; item_serials?: ConfirmDispatchNoteItemSerialsDto[] },
  ): Observable<DispatchRouteStop[]> {
    return this.http
      .post<any>(`${this.apiUrl}/store/dispatch-routes/${routeId}/stops`, dto)
      .pipe(
        (request$) => this.confirming(request$),
        map((r) => r.data as DispatchRouteStop[]),
        // `details` says which serials are missing (`app-route-serials`).
        catchError((e) =>
          throwError(() =>
            Object.assign(new Error(this.extractMessage(e)), {
              details: e?.error?.details,
            }),
          ),
        ),
      );
  }

  /**
   * Lightweight route list for the "Ruta existente" selector in the wizard.
   * Only routes that can still receive new stops are useful, i.e. `draft` and
   * `dispatched`. Pass a comma-separated `status` (default `'draft,dispatched'`).
   * Returns the flat array of routes (unwrapped pagination).
   */
  listRoutes(query: { status?: string } = {}): Observable<DispatchRoute[]> {
    const status = query.status ?? 'draft,dispatched';
    const params = new URLSearchParams();
    params.append('status', status);
    params.append('limit', '100');
    return this.http
      .get<any>(`${this.apiUrl}/store/dispatch-routes?${params.toString()}`)
      .pipe(
        map((r) => {
          const payload = r.data as PaginatedDispatchRoutesResponse | DispatchRoute[];
          return Array.isArray(payload) ? payload : (payload?.data ?? []);
        }),
        catchError((e) => throwError(() => new Error(this.extractMessage(e)))),
      );
  }

  dispatch(
    id: number,
    item_serials?: ConfirmDispatchNoteItemSerialsDto[],
  ): Observable<DispatchRoute> {
    return this.http
      .post<any>(
        `${this.apiUrl}/store/dispatch-routes/${id}/dispatch`,
        item_serials ? { item_serials } : {},
      )
      .pipe(
        (request$) => this.confirming(request$),
        map((r) => r.data as DispatchRoute),
        // Original HttpErrorResponse is rethrown on purpose: the page needs
        // `error_code` (DISPATCH_ROUTE_NOT_RESPONSIBLE) for parseApiError.
      );
  }

  /**
   * QUI-660 — assign (or remove with `null`) the carrier of a panel route. The
   * carrier then sees and operates it from the Repartos app. The original
   * HttpErrorResponse is rethrown so the modal can use `parseApiError`.
   */
  assignCarrier(id: number, driverUserId: number | null): Observable<DispatchRoute> {
    return this.http
      .patch<any>(`${this.apiUrl}/store/dispatch-routes/${id}/carrier-assignment`, {
        driver_user_id: driverUserId,
      })
      .pipe(map((r) => r.data as DispatchRoute));
  }

  settleStop(id: number, stopId: number, dto: SettleStopDto): Observable<any> {
    return this.http
      .post<any>(
        `${this.apiUrl}/store/dispatch-routes/${id}/stops/${stopId}/settle`,
        dto,
      )
      .pipe(
        map((r) => r.data),
        this.recoverSaleTickets(id, 'settle', [stopId]),
        tap((stop) => this.printSaleTickets([stop?.collected_order_id], 'settle')),
        finishInBackground(),
        // Keep the backend error_code: the pages react to
        // DISPATCH_ROUTE_STOP_ALREADY_SETTLED by code, not by message text.
        catchError((e) =>
          throwError(() =>
            Object.assign(new Error(this.extractMessage(e)), {
              errorCode: (e?.error?.error_code as string | undefined) ?? null,
            }),
          ),
        ),
      );
  }

  startStop(id: number, stopId: number): Observable<any> {
    return this.http
      .post<any>(
        `${this.apiUrl}/store/dispatch-routes/${id}/stops/${stopId}/start`,
        {},
      )
      .pipe(
        map((r) => r.data),
        catchError((e) => throwError(() => new Error(this.extractMessage(e)))),
      );
  }

  releaseStop(id: number, stopId: number, dto: ReleaseStopDto): Observable<any> {
    return this.http
      .post<any>(
        `${this.apiUrl}/store/dispatch-routes/${id}/stops/${stopId}/release`,
        dto,
      )
      .pipe(
        map((r) => r.data),
        catchError((e) => throwError(() => new Error(this.extractMessage(e)))),
      );
  }

  close(id: number, dto: CloseDispatchRouteDto): Observable<DispatchRoute> {
    return this.http
      .post<any>(`${this.apiUrl}/store/dispatch-routes/${id}/close`, dto)
      .pipe(
        map((r) => r.data as DispatchRoute),
        tap(() => this.invalidateStatsCache()),
        // Original HttpErrorResponse is rethrown on purpose: callers need
        // `error_code` (CASH_SESSION_REQUIRED / INVALID / ALREADY_CLOSED).
      );
  }

  /** Cash-session options for closing a route (`cash_required` + open sessions). */
  getCloseOptions(id: number): Observable<RouteCloseOptions> {
    return this.http
      .get<any>(`${this.apiUrl}/store/dispatch-routes/${id}/close-options`)
      .pipe(map((r) => r.data as RouteCloseOptions));
  }

  /**
   * QUI-1376 — figures of closing the whole route with these choices. Reads
   * only. Both calls keep the HttpErrorResponse: the modal reacts by code.
   */
  previewQuickClose(id: number, stops: QuickCloseStopDto[]): Observable<QuickClosePreview> {
    return this.http
      .post<any>(`${this.apiUrl}/store/dispatch-routes/${id}/quick-close/preview`, { stops })
      .pipe(map((r) => r.data as QuickClosePreview));
  }

  /** QUI-1376 — settles every remisión and closes the route, all or nothing. */
  quickClose(
    id: number,
    dto: QuickCloseDto,
  ): Observable<{
    already_closed: boolean;
    route: DispatchRoute;
    collected_order_ids?: number[];
  }> {
    return this.http
      .post<any>(`${this.apiUrl}/store/dispatch-routes/${id}/quick-close`, dto)
      .pipe(
        map(
          (r) =>
            r.data as {
              already_closed: boolean;
              route: DispatchRoute;
              collected_order_ids?: number[];
            },
        ),
        this.recoverSaleTickets(id, 'close'),
        tap((result) => {
          this.invalidateStatsCache();
          this.printSaleTickets(result.collected_order_ids, 'close');
        }),
        finishInBackground(),
      );
  }

  void(id: number, dto: VoidDispatchRouteDto): Observable<DispatchRoute> {
    return this.http
      .post<any>(`${this.apiUrl}/store/dispatch-routes/${id}/void`, dto)
      .pipe(
        map((r) => r.data as DispatchRoute),
        tap(() => this.invalidateStatsCache()),
        catchError((e) => throwError(() => new Error(this.extractMessage(e)))),
      );
  }

  /**
   * Download the route-sheet PDF as a Blob.
   * `POST /store/dispatch-routes/:id/pdf` (the backend streams an
   * `application/pdf` buffer; we read it as a blob for download/preview).
   */
  downloadPdf(routeId: number): Observable<Blob> {
    return this.http
      .post(`${this.apiUrl}/store/dispatch-routes/${routeId}/pdf`, {}, {
        responseType: 'blob',
      })
      .pipe(
        catchError((e) => throwError(() => new Error(this.extractMessage(e)))),
      );
  }

  // ===== Route-sheet AI scanner =====

  /**
   * Upload a scanned route sheet (image/PDF) for AI extraction.
   * `POST /store/dispatch-routes/:id/scan/async` (multipart `file`): encola el
   * job `ai-scan` y emite el resultado cuando termina. Los errores se propagan
   * sin envolver (Error o HttpErrorResponse) para que el consumidor aplique
   * `parseApiError`.
   */
  scanSheet(
    routeId: number,
    file: File,
    opts?: AiScanJobOptions,
  ): Observable<RouteSheetScanResult> {
    const formData = new FormData();
    formData.append('file', file);
    return this.aiScanJobs.enqueueAndWait<RouteSheetScanResult>(
      `${this.apiUrl}/store/dispatch-routes/${routeId}/scan/async`,
      formData,
      opts,
    );
  }

  /** Re-attaches to a scan started before a reload; `null` if none (QUI-1020). */
  resumeScan(
    routeId: number,
    opts?: Parameters<AiScanJobService['resume']>[1],
  ): Observable<RouteSheetScanResult> | null {
    return this.aiScanJobs.resume<RouteSheetScanResult>(
      `route_sheet:${routeId}`,
      opts,
    );
  }

  /**
   * Match the extracted rows against the route's real stops.
   * `POST /store/dispatch-routes/:id/scan/match` (JSON body: the scan result).
   * Returns a proposal — nothing is persisted.
   */
  matchStops(
    routeId: number,
    scan: RouteSheetScanResult,
  ): Observable<RouteSheetMatchResult> {
    return this.http
      .post<any>(
        `${this.apiUrl}/store/dispatch-routes/${routeId}/scan/match`,
        scan,
      )
      .pipe(
        map((r) => r.data as RouteSheetMatchResult),
        catchError((e) => throwError(() => new Error(this.extractMessage(e)))),
      );
  }

  /**
   * Confirm the human-reviewed decisions and settle the route from the scan.
   * `POST /store/dispatch-routes/:id/scan/confirm` (multipart `file` + the
   * confirm DTO). The nested `stops` array and `scan_result` are sent as
   * JSON-string fields so they survive multipart transport. Returns the
   * settlement summary; callers should reload the route afterwards.
   */
  confirmScan(
    routeId: number,
    file: File,
    dto: ConfirmRouteSheetDto,
  ): Observable<ConfirmRouteSheetResult> {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('stops', JSON.stringify(dto.stops));
    if (dto.scan_result) {
      formData.append('scan_result', JSON.stringify(dto.scan_result));
    }
    return this.http
      .post<any>(
        `${this.apiUrl}/store/dispatch-routes/${routeId}/scan/confirm`,
        formData,
      )
      .pipe(
        map((r) => r.data as ConfirmRouteSheetResult),
        this.recoverSaleTickets(routeId, 'settle', dto.stops.map((stop) => stop.stop_id)),
        tap((result) => {
          this.invalidateStatsCache();
          this.printSaleTickets(result.collected_order_ids, 'settle');
        }),
        finishInBackground(),
        catchError((e) => throwError(() => new Error(this.extractMessage(e)))),
      );
  }

  // Vehicles
  listVehicles(query: { search?: string; is_active?: boolean } = {}): Observable<{ data: any[]; pagination: any }> {
    const params = new URLSearchParams();
    if (query.search) params.append('search', query.search);
    if (query.is_active !== undefined) params.append('is_active', String(query.is_active));
    return this.http
      .get<any>(`${this.apiUrl}/store/vehicles?${params.toString()}`)
      .pipe(map((r) => r.data));
  }

  // Vehicle creation lives in FleetService (`createVehicle`), which sends a
  // typed CreateVehicleDto. The duplicate `dto: any` version that used to sit
  // here had no call sites and bypassed the DTO's required fields.

  // Dispatch notes (for wizard)
  /**
   * Lists dispatch notes that the operator can still pick when creating a
   * planilla. Uses the backend `GET /store/dispatch-routes/available-notes`
   * endpoint, which already filters out notes that are locked by any
   * non-released stop (draft routes included). The legacy
   * `/dispatch-notes?status=confirmed` query returns ALL confirmed notes
   * and triggered 500 errors when the wizard tried to assign locked ones.
   *
   * Paginado y con búsqueda en el servidor: `data` es la página pedida y
   * `pagination.total` el total real de remisiones disponibles (`meta` de
   * `ResponseService.paginated`).
   */
  listAvailableDispatchNotes(
    query: { search?: string; page?: number; limit?: number; ids?: number[] } = {},
  ): Observable<{
    data: any[];
    pagination: { total: number; page: number; limit: number; totalPages: number };
  }> {
    const params = new URLSearchParams();
    const search = query.search?.trim();
    if (search) params.append('search', search);
    if (query.page) params.append('page', String(query.page));
    if (query.limit) params.append('limit', String(query.limit));
    if (query.ids?.length) params.append('ids', query.ids.join(','));
    const qs = params.toString();
    return this.http
      .get<any>(`${this.apiUrl}/store/dispatch-routes/available-notes${qs ? '?' + qs : ''}`)
      .pipe(
        map((r) => {
          const data: any[] = Array.isArray(r?.data) ? r.data : [];
          const meta = r?.meta ?? {};
          const total = Number(meta.total ?? data.length);
          const page = Number(meta.page ?? query.page ?? 1);
          const limit = Number(meta.limit ?? query.limit ?? (data.length || 1));
          return {
            data,
            pagination: {
              total,
              page,
              limit,
              totalPages: Number(meta.totalPages ?? Math.ceil(total / (limit || 1))),
            },
          };
        }),
        catchError((e) => throwError(() => new Error(this.extractMessage(e)))),
      );
  }

  private extractMessage(error: any): string {
    return (
      error?.error?.message ||
      error?.error?.error ||
      error?.message ||
      'Error desconocido'
    );
  }
}
