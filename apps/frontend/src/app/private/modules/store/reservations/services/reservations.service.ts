import { Injectable, Injector, effect, inject, signal } from '@angular/core';
import { HttpClient, HttpParams, HttpResponse } from '@angular/common/http';
import { Observable, firstValueFrom, map, tap, catchError, of } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import { finishInBackground } from '../../../../../core/utils/finish-in-background.util';
import {
  Booking,
  BookingStats,
  BookingQuery,
  CreateBookingDto,
  AddBookingChargeDto,
  CancelBookingInput,
  RegisterPrepayPaymentInput,
  RegisterBookingDepositInput,
  DepositDecisionAction,
  DepositDecisionInput,
  RescheduleBookingDto,
  AvailabilitySlot,
  ServiceProvider,
  ProviderSchedule,
  ProviderException,
  ProviderAvailabilityOverview,
  ProviderDateInfo,
  AvailabilityOverviewQuery,
  QueueEntry,
  QueueBoard,
  BusinessHoursRow,
  CreateRescheduleRequestDto,
  DecideRescheduleRequestDto,
} from '../interfaces/reservation.interface';
import { type LostCharge, SaleTicketAutoPrintService } from '../../pos/services/sale-ticket-auto-print.service';
import { AvailableProviderUser, BulkProviderServicesResult, FreeProvidersAtTime, ProviderConflictsAtTime, RescheduleRequest } from '../interfaces/reservation.interface';

// Re-export so consumers (reschedule-requests-page, reschedule-requests-panel)
// can import the type from the service module. The interface lives in
// `interfaces/reservation.interface.ts` to keep all reservation DTOs
// co-located; this re-export avoids forcing every component to import
// from two paths. Use `export type` for `isolatedModules: true` (TS 5+).
export type { RescheduleRequest };

/** Recurring bookings (S19): body of POST store/reservations/series[/preview]. */
export interface BookingSeriesInput {
  customer_id?: number;
  product_id: number;
  product_variant_id?: number;
  station_id?: number;
  provider_id?: number;
  frequency: 'daily' | 'weekly';
  interval_count?: number;
  /** First occurrence, YYYY-MM-DD. */
  start_date: string;
  start_time: string;
  /** end_time <= start_time ends the next day. */
  end_time: string;
  occurrences: number;
  skip_conflicts?: boolean;
  notes?: string;
  channel?: string;
}

export interface BookingSeriesPreviewRow {
  index: number;
  date: string;
  end_date: string | null;
  status: 'ok' | 'conflict';
  code?: string;
  message?: string;
}

export interface BookingSeriesResult {
  series_id: number;
  created: Array<{ index: number; booking_id: number; booking_number: string; date: string }>;
  conflicts: Array<{ index: number; date: string; code: string; message: string }>;
}

export interface PaginatedResponse<T> {
  data: T[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

@Injectable({
  providedIn: 'root',
})
export class ReservationsService {
  private apiUrl = `${environment.apiUrl}/store/reservations`;
  private readonly injector = inject(Injector);

  /**
   * Booking IDs that have been auto-archived by the today panel
   * (completed N minutes ago, so the operator can briefly see the
   * "Completada" badge before it slides off). Lives in the singleton
   * service so it survives the panel being destroyed/recreated by
   * the parent's periodic re-fetch (otherwise setTimeout would be
   * cleared in onDestroy and the timer would never fire).
   *
   * Wrapped in a signal so updates trigger the panel's
   * `displayedBookings` computed to re-evaluate. A bare Set would NOT
   * notify Angular on .add() — the booking would be archived in the
   * data but the template would keep showing it because no signal
   * dependency fired.
   *
   * Persisted to localStorage so the archive state survives a page
   * reload — otherwise a hard refresh would bring every "Completada"
   * row back, even ones the operator had already seen auto-archive.
   */
  private static readonly ARCHIVE_STORAGE_KEY = 'vendix.today-archived-bookings';
  private static readonly ARCHIVE_CHECK_INTERVAL_MS = 15_000;
  private readonly archivedTodayBookingIds = signal<Set<number>>(
    ReservationsService.loadArchivedFromStorage(),
  );
  /**
   * Timestamp (epoch ms) of when each completed booking was first
   * seen by the today panel. A single global setInterval in the
   * service polls this map every 15s and archives any booking whose
   * age exceeds `COMPLETED_VISIBLE_MS` (2 min by default). This is
   * more reliable than per-booking setTimeout, which kept failing
   * to fire under the parent's re-fetch pattern in this codebase.
   */
  private readonly completedAtByBookingId = new Map<number, number>();
  private archiveIntervalHandle: ReturnType<typeof setInterval> | null = null;

  constructor(private http: HttpClient) {
    // Persist the archived set to localStorage on every change so a
    // page reload doesn't lose the auto-archived state.
    effect(() => {
      this.saveArchivedToStorage(this.archivedTodayBookingIds());
    });

    // Global interval that polls the completedAt map and archives any
    // booking that's been "completed" for > 2 minutes. Started here
    // (in the service constructor) so it lives for the lifetime of
    // the app, not tied to any component lifecycle. Per-booking
    // setTimeout was unreliable in this codebase.
    this.archiveIntervalHandle = setInterval(
      () => this.archiveExpiredBookings(),
      ReservationsService.ARCHIVE_CHECK_INTERVAL_MS,
    );
  }

  private archiveExpiredBookings(): void {
    const now = Date.now();
    const visibleMs = 2 * 60 * 1000;
    for (const [bookingId, completedAt] of this.completedAtByBookingId.entries()) {
      if (now - completedAt >= visibleMs) {
        this.archivedTodayBookingIds.update((set) => {
          const next = new Set(set);
          next.add(bookingId);
          return next;
        });
        this.completedAtByBookingId.delete(bookingId);
      }
    }
  }

  private static loadArchivedFromStorage(): Set<number> {
    if (typeof localStorage === 'undefined') return new Set();
    try {
      const raw = localStorage.getItem(ReservationsService.ARCHIVE_STORAGE_KEY);
      if (!raw) return new Set();
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return new Set();
      return new Set(
        parsed.filter((x): x is number => typeof x === 'number'),
      );
    } catch {
      return new Set();
    }
  }

  private saveArchivedToStorage(ids: Set<number>): void {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(
        ReservationsService.ARCHIVE_STORAGE_KEY,
        JSON.stringify(Array.from(ids)),
      );
    } catch {
      // localStorage might be full or disabled (e.g., private mode)
    }
  }

  /**
   * Record that a booking is now "completed" so the auto-archive
   * interval can pick it up after the visibility window elapses.
   * The actual archive happens inside `archiveExpiredBookings()`,
   * driven by the service-level setInterval — NOT by a per-booking
   * setTimeout, which kept failing to fire in this environment.
   */
  scheduleTodayArchive(bookingId: number, _delayMs: number): void {
    if (!this.completedAtByBookingId.has(bookingId)) {
      this.completedAtByBookingId.set(bookingId, Date.now());
    }
  }

  isTodayBookingArchived(bookingId: number): boolean {
    return this.archivedTodayBookingIds().has(bookingId);
  }

  /**
   * Immediately archive a booking from the today panel (no visibility
   * window, no polling). Used by the manual "Descartar" action on an
   * overdue booking: the operator has decided to clear it right now.
   *
   * Must add `bookingId` to `archivedTodayBookingIds` in a way that
   * NOTIFIES the signal, so the panel's `displayedBookings` computed
   * re-evaluates and the row disappears. The persistence to
   * localStorage is handled automatically by the constructor effect
   * that watches this signal.
   */
  archiveTodayBookingNow(bookingId: number): void {
    if (this.archivedTodayBookingIds().has(bookingId)) return;
    this.archivedTodayBookingIds.update((set) => {
      const next = new Set(set);
      next.add(bookingId);
      return next;
    });
    this.completedAtByBookingId.delete(bookingId);
  }

  /**
   * Quita un booking del set de archivados del today-panel. Llamado
   * después de acciones que "resucitan" una reserva archivada:
   *   - reschedule (la reagendamos a un horario nuevo → vuelve a
   *     aplicar para hoy y debe salir del archivo)
   * Sin esto, una reserva que el operador descartó como "vencida" en
   * una sesión anterior quedaba oculta en el panel para siempre,
   * incluso después de moverla a un horario vigente — el siguiente
   * fetch de /today la trae, pero `displayedBookings` la filtra por
   * estar en `archivedTodayBookingIds` (persistido en localStorage).
   */
  unarchiveTodayBooking(bookingId: number): void {
    if (!this.archivedTodayBookingIds().has(bookingId)) return;
    this.archivedTodayBookingIds.update((set) => {
      const next = new Set(set);
      next.delete(bookingId);
      return next;
    });
  }

  getTodayArchivedCount(): number {
    return this.archivedTodayBookingIds().size;
  }

  getTodayArchiveTimerCount(): number {
    return this.completedAtByBookingId.size;
  }

  getReservations(query: BookingQuery = {}): Observable<PaginatedResponse<Booking>> {
    let params = new HttpParams();

    if (query.page) params = params.set('page', query.page.toString());
    if (query.limit) params = params.set('limit', query.limit.toString());
    if (query.search) params = params.set('search', query.search);
    if (query.status) params = params.set('status', query.status);
    if (query.customer_id) params = params.set('customer_id', query.customer_id.toString());
    if (query.product_id) params = params.set('product_id', query.product_id.toString());
    if (query.channel) params = params.set('channel', query.channel);
    if (query.date_from) params = params.set('date_from', query.date_from);
    if (query.date_to) params = params.set('date_to', query.date_to);
    if (query.sort_by) params = params.set('sort_by', query.sort_by);
    if (query.sort_order) params = params.set('sort_order', query.sort_order);

    return this.http.get<any>(this.apiUrl, { params }).pipe(
      map((response) => {
        const inner = response.data || response;
        return {
          data: inner.data || [],
          meta: inner.pagination || { total: 0, page: 1, limit: 10, totalPages: 0 },
        };
      }),
    );
  }

  getReservation(id: number): Observable<Booking> {
    return this.http.get<any>(`${this.apiUrl}/${id}`).pipe(
      map((response) => response.data || response),
    );
  }

  /** Adds a product/service line to the booking's order; answers the updated detail. */
  addCharge(id: number, dto: AddBookingChargeDto): Observable<Booking> {
    return this.http
      .post<any>(`${this.apiUrl}/${id}/charges`, dto)
      .pipe(map((response) => response.data || response));
  }

  createReservation(dto: CreateBookingDto): Observable<Booking> {
    return this.http.post<any>(this.apiUrl, dto).pipe(
      map((response) => response.data || response),
    );
  }

  previewBookingSeries(dto: BookingSeriesInput): Observable<BookingSeriesPreviewRow[]> {
    return this.http
      .post<any>(`${this.apiUrl}/series/preview`, dto)
      .pipe(map((response) => response.data || response));
  }

  createBookingSeries(dto: BookingSeriesInput): Observable<BookingSeriesResult> {
    return this.http.post<any>(`${this.apiUrl}/series`, dto).pipe(map((response) => response.data || response));
  }

  /** Each occurrence is a normal booking: this only cancels in bulk; one date cancels with cancelReservation. */
  cancelBookingSeries(seriesId: number, from = 0): Observable<unknown> {
    return this.http
      .post<any>(`${this.apiUrl}/series/${seriesId}/cancel`, { from })
      .pipe(map((response) => response.data || response));
  }

  confirmReservation(id: number): Observable<Booking> {
    return this.http.patch<any>(`${this.apiUrl}/${id}/confirm`, {}).pipe(
      map((response) => response.data || response),
    );
  }

  /** The optional body only matters for a booking with a deposit (A1); without it the booking is cancelled as always. */
  cancelReservation(id: number, body: CancelBookingInput = {}): Observable<Booking & { warnings?: string[] }> {
    return this.http.patch<any>(`${this.apiUrl}/${id}/cancel`, body).pipe(
      map((response) => response.data || response),
    );
  }

  /** Fresh payment link of a booking whose deposit request is still pending (S15). */
  rotateDepositLink(id: number): Observable<{ payment_path: string; payment_url: string | null; payment_request_id: number }> {
    return this.http
      .post<any>(`${this.apiUrl}/${id}/deposit-link`, {})
      .pipe(map((response) => response.data || response));
  }

  /** Payment link of the station's "cobro para reservar" (full or partial rental charge); errors are RENTAL_PREPAY_001..005. */
  openPrepayLink(id: number): Observable<{ payment_path: string; payment_url: string | null; payment_request_id: number; amount: number; expires_at: string | null }> {
    return this.http
      .post<any>(`${this.apiUrl}/${id}/prepay-link`, {})
      .pipe(map((response) => response.data || response));
  }

  /** "Registrar pago": the prepay collected in person (cash, card, transfer); errors are STATION_BOOKING_015/016 and the cash gate. */
  registerPrepayPayment(id: number, body: RegisterPrepayPaymentInput): Observable<{ paid_amount: number; fully_paid: boolean; order_id?: number; invoice?: boolean }> {
    const since = Date.now();
    return this.http
      .post<any>(`${this.apiUrl}/${id}/prepay-payment`, body)
      .pipe(
        map((response) => response.data || response),
        tap({
          next: (result) => this.printPrepaidOrderTicket(id, result?.order_id, result?.invoice),
          error: (error: unknown) =>
            void this.injector.get(SaleTicketAutoPrintService).recoverCharge(error, () => this.prepaidOrder(id), { since }),
        }),
        finishInBackground(),
      );
  }

  /** La orden que paga el cobro de una reserva. Antes de la visita, ese cobro no factura. */
  prepaidOrder(bookingId: number): Observable<LostCharge | null> {
    return this.getReservation(bookingId).pipe(
      map(({ order_id, status }) =>
        order_id
          ? {
              orderIds: [order_id],
              ...(['pending', 'confirmed', 'arriving'].includes(status) && { invoice: false }),
            }
          : null,
      ),
    );
  }

  /** Un cobro repetido responde sin la orden: se relee la reserva y, si falla, se avisa. */
  private printPrepaidOrderTicket(bookingId: number, orderId?: number, invoice?: boolean): void {
    const ticket = this.injector.get(SaleTicketAutoPrintService);
    // Antes de la visita este cobro no factura: no se espera la factura.
    if (orderId) return void ticket.afterCharge(orderId, invoice === false ? { invoice } : {});
    const reread = async () => ticket.afterCharge((await firstValueFrom(this.getReservation(bookingId))).order_id);
    reread().catch(() =>
      ticket.offer('Ticket de venta', 'El cobro quedó registrado, pero el ticket no se imprimió.', reread),
    );
  }

  /** QUI-1166 «Registrar anticipo»: the consumable deposit ($0 rental) received in person; answers the `deposit` block. */
  registerBookingDeposit(id: number, body: RegisterBookingDepositInput): Observable<unknown> {
    return this.http
      .post<any>(`${this.apiUrl}/${id}/deposit-payment`, body)
      .pipe(map((response) => response.data || response));
  }

  /** What happens with the deposit of a booking that did not show up (S17). */
  decideDeposit(id: number, body: DepositDecisionInput): Observable<{ action: DepositDecisionAction; warnings?: string[] }> {
    return this.http
      .post<any>(`${this.apiUrl}/${id}/deposit-decision`, body)
      .pipe(map((response) => response.data || response));
  }

  completeReservation(id: number): Observable<Booking> {
    const since = Date.now();
    return this.http.patch<any>(`${this.apiUrl}/${id}/complete`, {}).pipe(
      map((response) => response.data || response),
      // Solo viene si el anticipo recibido en caja pagó la orden.
      tap({
        next: (booking) => {
          if (booking?.deposit_order_id) {
            void this.injector.get(SaleTicketAutoPrintService).afterCharge(booking.deposit_order_id);
          }
        },
        error: (error: unknown) =>
          void this.injector.get(SaleTicketAutoPrintService).recoverCharge(
            error,
            () =>
              this.getReservation(id).pipe(
                // El anticipo pudo recibirse otro día: cuenta cuándo se completó.
                map(({ status, order_id, updated_at }) =>
                  status === 'completed' ? { orderIds: [order_id], doneAt: updated_at } : null,
                ),
              ),
            { deskDeposit: true, since },
          ),
      }),
      finishInBackground(),
    );
  }

  markNoShow(id: number): Observable<Booking> {
    return this.http.patch<any>(`${this.apiUrl}/${id}/no-show`, {}).pipe(
      map((response) => response.data || response),
    );
  }

  rescheduleReservation(id: number, dto: RescheduleBookingDto): Observable<Booking> {
    return this.http.patch<any>(`${this.apiUrl}/${id}/reschedule`, dto).pipe(
      map((response) => response.data || response),
      // Si el booking estaba archivado en el today-panel (operador lo
      // descartó como "vencida" en una sesión anterior), el reschedule
      // lo "resucita" → quitarlo del archivo para que vuelva a salir
      // cuando el panel haga el próximo refetch.
      tap((booking) => this.unarchiveTodayBooking(booking.id)),
    );
  }

  /**
   * Appointment redesign phase 2 — lista las solicitudes de reagendamiento
   * pendientes (la cola que ve el admin). Por defecto solo `pending`.
   */
  listRescheduleRequests(status?: string): Observable<any[]> {
    let params = new HttpParams();
    if (status) params = params.set('status', status);
    return this.http.get<any>(`${this.apiUrl}/reschedule-requests`, { params }).pipe(
      map((response) => response.data || response),
    );
  }

  /**
   * Stats cards for the reschedule-requests page header. Returns counts
   * by status, today/week buckets, and average response time.
   */
  getRescheduleRequestsStats(): Observable<{
    by_status: { pending: number; approved: number; rejected: number; cancelled: number; total: number };
    approved_last_24h: number;
    rejected_last_24h: number;
    approved_this_week: number;
    avg_response_minutes: number | null;
    pending_over_1h: number;
  }> {
    return this.http.get<any>(`${this.apiUrl}/reschedule-requests/stats`).pipe(
      map((response) => response.data),
    );
  }

  approveRescheduleRequest(reqId: number, dto: DecideRescheduleRequestDto): Observable<Booking> {
    return this.http
      .patch<any>(`${this.apiUrl}/reschedule-requests/${reqId}/approve`, dto)
      .pipe(
        map((response) => response.data || response),
        tap((booking: Booking) => this.unarchiveTodayBooking(booking.id)),
      );
  }

  rejectRescheduleRequest(reqId: number, dto: DecideRescheduleRequestDto): Observable<Booking> {
    return this.http
      .patch<any>(`${this.apiUrl}/reschedule-requests/${reqId}/reject`, dto)
      .pipe(map((response) => response.data || response));
  }

  cancelRescheduleRequest(reqId: number): Observable<Booking> {
    return this.http
      .delete<any>(`${this.apiUrl}/reschedule-requests/${reqId}`)
      .pipe(map((response) => response.data || response));
  }

  /**
   * Asigna (o reasigna) una mesa a una reserva. La mesa quedará
   * marcada como 'reserved' si estaba 'available'.
   */
  assignTable(bookingId: number, tableId: number): Observable<Booking> {
    return this.http
      .patch<any>(`${this.apiUrl}/${bookingId}/assign-table`, { table_id: tableId })
      .pipe(
        map((res) => res?.data ?? res),
      );
  }

  /**
   * Sienta la reserva en la mesa asignada (o en la que se pase).
   * Devuelve la table_session recién abierta.
   */
  seat(bookingId: number, tableId?: number): Observable<any> {
    const body = tableId ? { table_id: tableId } : {};
    return this.http
      .patch<any>(`${this.apiUrl}/${bookingId}/seat`, body)
      .pipe(
        map((res) => res?.data ?? res),
      );
  }


  getStats(): Observable<BookingStats> {
    return this.http.get<any>(`${this.apiUrl}/stats`).pipe(
      map((response) => response.data || response),
    );
  }

  getToday(): Observable<Booking[]> {
    return this.http.get<any>(`${this.apiUrl}/today`).pipe(
      map((response) => response.data || response),
    );
  }

  getAvailability(
    productId: number,
    dateFrom: string,
    dateTo: string,
    providerId?: number,
    productVariantId?: number,
    includeBooked?: boolean,
    /** QUI-1100: the booking being rescheduled; its own time is offered as free. */
    excludeBookingId?: number,
  ): Observable<AvailabilitySlot[]> {
    let params = new HttpParams()
      .set('date_from', dateFrom)
      .set('date_to', dateTo);

    if (providerId) {
      params = params.set('provider_id', providerId.toString());
    }
    if (productVariantId) {
      params = params.set('product_variant_id', productVariantId.toString());
    }
    // Forward `include_booked` explícito: tanto `true` como `false`
    // llegan al backend. Sin esto, pasar `false` se ignoraba y el
    // backend seguía devolviendo la franja completa con `is_booked`.
    if (includeBooked === true) {
      params = params.set('include_booked', 'true');
    } else if (includeBooked === false) {
      params = params.set('include_booked', 'false');
    }
    if (excludeBookingId) {
      params = params.set('exclude_booking_id', excludeBookingId.toString());
    }

    return this.http.get<any>(`${this.apiUrl}/availability/${productId}`, { params }).pipe(
      map((response) => response.data || response),
    );
  }

  /**
   * QUI-1157 — professionals free at this exact time (the calendar's quick
   * booking), read with the same rule the booking is saved with.
   */
  getFreeProvidersAt(
    productId: number,
    date: string,
    startTime: string,
    endTime: string,
    productVariantId?: number | null,
  ): Observable<FreeProvidersAtTime> {
    let params = new HttpParams()
      .set('date', date)
      .set('start_time', startTime)
      .set('end_time', endTime);
    // QUI-1123 pulido: the variant's duration decides the end of a service of N days.
    if (productVariantId) params = params.set('product_variant_id', String(productVariantId));
    return this.http
      .get<any>(`${this.apiUrl}/availability/${productId}/free-providers`, { params })
      .pipe(map((response) => response.data || response));
  }

  /**
   * QUI-1123 pulido — appointments of the professional that this booking would
   * overlap, read before saving without checking the agenda (to warn, not block).
   */
  getProviderConflictsAt(
    productId: number,
    providerId: number,
    date: string,
    startTime: string,
    endTime: string,
    productVariantId?: number | null,
  ): Observable<ProviderConflictsAtTime> {
    let params = new HttpParams()
      .set('provider_id', String(providerId))
      .set('date', date)
      .set('start_time', startTime)
      .set('end_time', endTime);
    if (productVariantId) params = params.set('product_variant_id', String(productVariantId));
    return this.http
      .get<any>(`${this.apiUrl}/availability/${productId}/provider-conflicts`, { params })
      .pipe(map((response) => response.data || response));
  }

  /**
   * Returns dates where the provider has active schedule blocks,
   * plus existing bookings per date. Used by the reschedule modal.
   */
  getProviderDates(
    providerId: number,
    dateFrom: string,
    dateTo: string,
    productId?: number,
    /** QUI-1100: the booking being rescheduled; its own day is not counted as full. */
    excludeBookingId?: number,
  ): Observable<ProviderDateInfo[]> {
    let params = new HttpParams()
      .set('date_from', dateFrom)
      .set('date_to', dateTo);

    if (productId) {
      params = params.set('product_id', productId.toString());
    }
    if (excludeBookingId) {
      params = params.set('exclude_booking_id', excludeBookingId.toString());
    }

    return this.http.get<any>(`${this.apiUrl}/provider-dates/${providerId}`, { params }).pipe(
      map((response) => response.data || response),
    );
  }

  /**
   * Aggregated per-provider × per-day availability overview for the
   * /admin/reservations/availability dashboard.
   *
   * @see `provider-availability.service.ts` on the backend.
   */
  getAvailabilityOverview(
    query: AvailabilityOverviewQuery,
  ): Observable<ProviderAvailabilityOverview> {
    let params = new HttpParams()
      .set('date_from', query.date_from)
      .set('date_to', query.date_to);

    if (query.provider_id)
      params = params.set('provider_id', query.provider_id.toString());
    if (query.product_id)
      params = params.set('product_id', query.product_id.toString());
    if (query.slot_minutes)
      params = params.set('slot_minutes', query.slot_minutes.toString());

    return this.http
      .get<any>(`${this.apiUrl}/providers/availability-overview`, { params })
      .pipe(map((response) => response.data || response));
  }

  getCalendar(dateFrom: string, dateTo: string, productId?: number): Observable<Record<string, Booking[]>> {
    let params = new HttpParams()
      .set('date_from', dateFrom)
      .set('date_to', dateTo);

    if (productId) params = params.set('product_id', productId.toString());

    return this.http.get<any>(`${this.apiUrl}/calendar`, { params }).pipe(
      map((response) => response.data || response),
    );
  }

  startReservation(id: number): Observable<Booking> {
    return this.http.patch<any>(`${this.apiUrl}/${id}/start`, {}).pipe(
      map((response) => response.data || response),
    );
  }

  /**
   * Check-in de cliente o staff. Acepta reservas en estado `confirmed` o
   * `arriving` (idempotente para cliente). Devuelve la reserva con
   * `arrival_at` set.
   */
  checkInReservation(id: number): Observable<Booking> {
    return this.http.patch<any>(`${this.apiUrl}/${id}/check-in`, {}).pipe(
      map((response) => response.data || response),
    );
  }

  /**
   * Marca una reserva como `arriving` sin pasar por el flujo de check-in
   * (cliente llegó a recepción sin abrir la app).
   */
  markArriving(id: number): Observable<Booking> {
    return this.http.patch<any>(`${this.apiUrl}/${id}/mark-arriving`, {}).pipe(
      map((response) => response.data || response),
    );
  }

  /**
   * Marca una reserva como `attending` (el staff está llamándola para
   * pasar a la silla). El listener de cola lo usa para enviar la
   * notificación `appointment_queued` al cliente.
   */
  markAttending(id: number): Observable<Booking> {
    return this.http.patch<any>(`${this.apiUrl}/${id}/mark-attending`, {}).pipe(
      map((response) => response.data || response),
    );
  }

  /**
   * Dispara manualmente el envío de la solicitud de confirmación al cliente.
   * El backend genera tokens de 48h y emite `booking.confirmation_request`.
   */
  sendConfirmation(id: number, source: 'staff' | 'system' = 'staff'): Observable<{ expires_at: string }> {
    return this.http
      .post<any>(`${this.apiUrl}/${id}/send-confirmation`, { source })
      .pipe(map((response) => response.data || response));
  }

  /**
   * Cola inteligente del día. Por defecto el día actual; se puede pasar
   * otra fecha ISO (YYYY-MM-DD) para revisar otro día.
   */
  getQueue(day?: string): Observable<QueueEntry[]> {
    let params = new HttpParams();
    if (day) params = params.set('day', day);
    return this.http.get<any>(`${this.apiUrl}/queue`, { params }).pipe(
      map((response) => response.data || response || []),
    );
  }

  /**
   * Tablero de la pestaña Cola: en atención, en sala (check-in) y la
   * programación confirmada que aún no empieza.
   */
  getQueueBoard(day?: string): Observable<QueueBoard> {
    let params = new HttpParams();
    if (day) params = params.set('day', day);
    return this.http.get<any>(`${this.apiUrl}/queue/board`, { params }).pipe(
      map((response) => response.data || response),
    );
  }

  // --- Business hours (master calendar) ---

  getBusinessHours(): Observable<BusinessHoursRow[]> {
    return this.http.get<any>(`${environment.apiUrl}/store/business-hours`).pipe(
      map((response) => response.data || response || []),
    );
  }

  upsertBusinessHours(items: BusinessHoursRow[]): Observable<BusinessHoursRow[]> {
    return this.http
      .put<any>(`${environment.apiUrl}/store/business-hours`, { items })
      .pipe(map((response) => response.data || response || []));
  }

  updateNotes(id: number, dto: { notes?: string; internal_notes?: string }): Observable<Booking> {
    return this.http.patch<any>(`${this.apiUrl}/${id}`, dto).pipe(
      map((response) => response.data || response),
    );
  }

  // --- Providers ---

  getProviders(): Observable<ServiceProvider[]> {
    return this.http.get<any>(`${this.apiUrl}/providers`).pipe(
      map((response) => response.data || response),
    );
  }

  /**
   * QUI-975 — download the reservations report (XLSX blob). The backend
   * generates the file; the caller only saves `body` with the filename
   * from the `Content-Disposition` header. Empty ranges answer 404 with
   * a JSON body (still delivered as a blob to parse).
   */
  exportBookingsReport(filters: {
    date_from?: string;
    date_to?: string;
    status?: string;
    provider_id?: number;
    product_id?: number;
  }): Observable<HttpResponse<Blob>> {
    let params = new HttpParams();
    if (filters.date_from) params = params.set('date_from', filters.date_from);
    if (filters.date_to) params = params.set('date_to', filters.date_to);
    if (filters.status) params = params.set('status', filters.status);
    if (filters.provider_id != null)
      params = params.set('provider_id', String(filters.provider_id));
    if (filters.product_id != null)
      params = params.set('product_id', String(filters.product_id));
    return this.http.get(`${this.apiUrl}/export`, {
      params,
      responseType: 'blob',
      observe: 'response',
    });
  }

  /**
   * QUI-976 — top customers by order volume for the "Clientes frecuentes"
   * suggestions (same backend source as the POS selector). Errors resolve
   * to an empty list so the suggestions block degrades gracefully.
   */
  getTopCustomers(limit = 3): Observable<any[]> {
    const params = new HttpParams().set('limit', String(limit));
    return this.http.get<any>(`${environment.apiUrl}/store/customers/top`, { params }).pipe(
      map((response) => {
        const list = response?.data || response || [];
        return (Array.isArray(list) ? list : []).slice(0, limit);
      }),
      catchError(() => of([])),
    );
  }

  getProvider(id: number): Observable<ServiceProvider> {
    return this.http.get<any>(`${this.apiUrl}/providers/${id}`).pipe(
      map((response) => response.data || response),
    );
  }

  createProvider(dto: { user_id: number; display_name?: string; avatar_url?: string; bio?: string }): Observable<ServiceProvider> {
    return this.http.post<any>(`${this.apiUrl}/providers`, dto).pipe(
      map((response) => response.data || response),
    );
  }

  updateProvider(id: number, dto: { display_name?: string; avatar_url?: string; bio?: string; is_active?: boolean; sort_order?: number; default_station_id?: number | null; uses_store_hours?: boolean; allows_concurrent_services?: boolean }): Observable<ServiceProvider> {
    return this.http.patch<any>(`${this.apiUrl}/providers/${id}`, dto).pipe(
      map((response) => response.data || response),
    );
  }

  getAvailableUsers(): Observable<AvailableProviderUser[]> {
    return this.http.get<any>(`${this.apiUrl}/providers/available-users`).pipe(
      map((response) => response.data || response),
    );
  }

  /**
   * Providers assigned to a service. Active only by default (booking flows);
   * `includeInactive` is for the product form, so a deactivated provider can
   * still be seen and removed.
   */
  getProvidersForService(
    productId: number,
    options: { includeInactive?: boolean } = {},
  ): Observable<ServiceProvider[]> {
    const query = options.includeInactive ? '?include_inactive=true' : '';
    return this.http.get<any>(`${this.apiUrl}/providers/for-service/${productId}${query}`).pipe(
      map((response) => response.data || response),
    );
  }

  assignServiceToProvider(providerId: number, productId: number): Observable<any> {
    return this.http.post<any>(`${this.apiUrl}/providers/${providerId}/services`, { product_id: productId }).pipe(
      map((response) => response.data || response),
    );
  }

  removeServiceFromProvider(providerId: number, productId: number): Observable<void> {
    return this.http.delete<any>(`${this.apiUrl}/providers/${providerId}/services/${productId}`);
  }

  /** QUI-1425: one request for the whole selection (max 100, same as `getBookableServices`). */
  bulkUpdateProviderServices(
    providerId: number,
    action: 'assign' | 'remove',
    productIds: number[],
  ): Observable<BulkProviderServicesResult> {
    return this.http
      .post<{ data: BulkProviderServicesResult }>(`${this.apiUrl}/providers/${providerId}/services/bulk`, {
        action,
        product_ids: productIds,
      })
      .pipe(map((response) => response.data));
  }

  getProviderSchedule(providerId: number): Observable<ProviderSchedule[]> {
    return this.http.get<any>(`${this.apiUrl}/providers/${providerId}/schedules`).pipe(
      map((response) => response.data || response),
    );
  }

  upsertProviderSchedule(providerId: number, items: Partial<ProviderSchedule>[]): Observable<ProviderSchedule[]> {
    return this.http.put<any>(`${this.apiUrl}/providers/${providerId}/schedules`, { items }).pipe(
      map((response) => response.data || response),
    );
  }

  getProviderExceptions(providerId: number, dateFrom?: string, dateTo?: string): Observable<ProviderException[]> {
    let params = new HttpParams();
    if (dateFrom) params = params.set('date_from', dateFrom);
    if (dateTo) params = params.set('date_to', dateTo);
    return this.http.get<any>(`${this.apiUrl}/providers/${providerId}/exceptions`, { params }).pipe(
      map((response) => response.data || response),
    );
  }

  createProviderException(providerId: number, dto: Partial<ProviderException>): Observable<ProviderException> {
    return this.http.post<any>(`${this.apiUrl}/providers/${providerId}/exceptions`, dto).pipe(
      map((response) => response.data || response),
    );
  }

  deleteProviderException(providerId: number, exceptionId: number): Observable<void> {
    return this.http.delete<any>(`${this.apiUrl}/providers/${providerId}/exceptions/${exceptionId}`);
  }

  // Provider service assignments
  getProviderServices(providerId: number): Observable<any[]> {
    return this.http.get<any>(`${this.apiUrl}/providers/${providerId}/services`).pipe(
      map((response) => response.data || response || []),
    );
  }

  // Bookable services (for assignment)
  getBookableServices(): Observable<{ id: number; name: string; base_price?: number; service_duration_minutes?: number; booking_mode?: string }[]> {
    const params = new HttpParams()
      .set('product_type', 'service')
      .set('requires_booking', 'true')
      .set('limit', '100');

    return this.http.get<any>(`${environment.apiUrl}/store/products`, { params }).pipe(
      map((response) => {
        const inner = response.data || response;
        return inner.data || inner || [];
      }),
    );
  }

  // Provider station assignments
  getProviderStations(providerId: number): Observable<number[]> {
    return this.http.get<any>(`${this.apiUrl}/providers/${providerId}/stations`).pipe(
      map((response) => response.data || response || []),
    );
  }

  setProviderStations(providerId: number, stationIds: number[]): Observable<number[]> {
    return this.http.put<any>(`${this.apiUrl}/providers/${providerId}/stations`, { station_ids: stationIds }).pipe(
      map((response) => response.data || response || []),
    );
  }

  assignStationToProvider(providerId: number, stationId: number): Observable<any> {
    return this.http.post<any>(`${this.apiUrl}/providers/${providerId}/stations/${stationId}`, {}).pipe(
      map((response) => response.data || response),
    );
  }

  removeStationFromProvider(providerId: number, stationId: number): Observable<any> {
    return this.http.delete<any>(`${this.apiUrl}/providers/${providerId}/stations/${stationId}`).pipe(
      map((response) => response.data || response),
    );
  }
}
