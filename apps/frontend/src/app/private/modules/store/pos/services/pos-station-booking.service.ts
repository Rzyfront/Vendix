import { Injectable, Injector, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, catchError, defer, map, of } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import { CartItem, CartState, StationLineCharge } from '../models/cart.model';
import { ServiceStationsService } from '../../reservations/components/service-stations/service-stations.service';
import type { PlanQuote, PlanQuoteBody } from '../../../../../shared/utils/plan-quote.util';

/**
 * QUI-1089 — scheduling in the POS (service, date, time, professional,
 * station) only stores the schedule on the cart line. The reservation is
 * created by the backend together with the order (`items[].booking` of
 * `POST /store/payments/pos` or `PUT /store/orders/:id/items`), so the only
 * call this service makes is moving a booking that already exists.
 */
@Injectable({ providedIn: 'root' })
export class PosStationBookingService {
  private http = inject(HttpClient);
  // Resolved on demand: the agenda service pulls store facades that the sale paths never need.
  private injector = inject(Injector);
  private readonly apiUrl = environment.apiUrl;

  /**
   * QUI-1193 — what the station asks to reserve this schedule (the same server quote the agenda
   * uses, `GET store/service-stations/:id/rental-quote`). `{ mode: 'none' }` when it asks nothing;
   * `null` only when the quote cannot be read: the payment step then reads it again before the sale
   * is sent, so a station deposit is never skipped because its quote failed.
   */
  stationCharge(query: {
    stationId: number;
    productId: number;
    variantId?: number | null;
    date: string;
    startTime: string;
    /** Gross of the sale line (final unit price x quantity); the station deposit rule depends on it. */
    lineAmount?: number | null;
  }): Observable<StationLineCharge | null> {
    if (!(query.stationId > 0) || !(query.productId > 0) || !query.date || !query.startTime) {
      return of(null);
    }
    return defer(() =>
      this.injector.get(ServiceStationsService).getRentalQuote(query.stationId, {
        product_id: query.productId,
        variant_id: query.variantId ?? null,
        date: String(query.date).slice(0, 10),
        start_time: query.startTime,
        ...(query.lineAmount != null ? { line_amount: query.lineAmount } : {}),
      }),
    )
      .pipe(
        map((quote): StationLineCharge =>
          (quote.charge.mode === 'rental' || quote.charge.mode === 'consumable') &&
          quote.charge.min_amount > 0
            ? {
                mode: quote.charge.mode,
                min_amount: quote.charge.min_amount,
                ...(quote.charge.max_amount != null ? { total_amount: quote.charge.max_amount } : {}),
                ...(quote.charge.leftover_policy ? { leftover_policy: quote.charge.leftover_policy } : {}),
                ...(quote.charge.accumulates_consumption != null
                  ? { accumulates_consumption: quote.charge.accumulates_consumption }
                  : {}),
              }
            : { mode: 'none', min_amount: 0 },
        ),
        catchError(() => of(null)),
      );
  }

  /**
   * Moves an existing booking (the block carries its `booking_id`) with
   * `PATCH :id/reschedule`, for services with and without station (there is
   * no `PUT :id` route; `PATCH :id` is notes-only). It moves date/time, the
   * station when the block has one and the specialist (`provider_id`,
   * RescheduleBookingDto since QUI-972). Emits the updated booking row.
   */
  rescheduleBooking(block: Record<string, any>): Observable<any> {
    const bookingId = Number(block['booking_id'] ?? block['id'] ?? 0);
    // QUI-1090 (r3 P2-2): a date-only service is rescheduled without hours; the
    // server derives start/end with the same rule as on creation.
    const reschedule: Record<string, any> = {
      date: block['date'],
      ...(block['timeless']
        ? {}
        : { start_time: block['start_time'], end_time: block['end_time'] }),
    };
    const stationId = Number(block['station_id'] ?? 0);
    if (Number.isFinite(stationId) && stationId > 0) {
      reschedule['station_id'] = stationId;
    }
    // A specialist change must reach the booking, not only the cart.
    const providerId = Number(block['provider_id'] ?? 0);
    if (Number.isFinite(providerId) && providerId > 0) {
      reschedule['provider_id'] = providerId;
    }
    return this.http
      .patch<any>(
        `${this.apiUrl}/store/reservations/${bookingId}/reschedule`,
        reschedule,
      )
      .pipe(map((resp: any) => resp?.data ?? resp));
  }

  /**
   * QUI-1164 — server quote of a group package (`POST /store/service-plans/:id/quote`,
   * the same one the scheduler uses). It checks the plan group limits and, with an
   * event, that its seats fit the group; a rejection carries the server message.
   */
  quotePlan(productId: number, body: PlanQuoteBody): Observable<PlanQuote> {
    return this.http
      .post<{ data?: PlanQuote }>(`${this.apiUrl}/store/service-plans/${productId}/quote`, body)
      .pipe(map((resp) => resp?.data ?? (resp as unknown as PlanQuote)));
  }
}

/**
 * QUI-1089 — the `booking` block a cart line sends with the order creation
 * (`items[].booking`) so the backend creates its reservation in the same
 * transaction. `undefined` when the line has no new schedule: no date/times,
 * or a booking that is already saved (it travels as `booking_id`).
 */
export function newBookingBlock(
  item: CartItem,
): Record<string, unknown> | undefined {
  const booking = item?.booking;
  if (!booking?.date || !booking.start_time || !booking.end_time) return undefined;
  if (Number(booking.booking_id ?? 0) > 0) return undefined;
  const stationId = Number(booking.station_id ?? 0);
  const providerId = Number(booking.provider_id ?? 0);
  return {
    ...(stationId > 0 ? { station_id: stationId } : {}),
    ...(providerId > 0 ? { provider_id: providerId } : {}),
    // The backend expects `YYYY-MM-DD` and `HH:mm`.
    date: String(booking.date).slice(0, 10),
    start_time: String(booking.start_time).slice(0, 5),
    end_time: String(booking.end_time).slice(0, 5),
    ...(booking.notes ? { notes: booking.notes } : {}),
    // QUI-1193: deposit collected for a station that asks one (free service).
    ...(booking.deposit ? { deposit: booking.deposit } : {}),
    // Group package: people and event reach the server, which prices the line.
    ...(booking.pax_adults != null ? { pax_adults: Number(booking.pax_adults) } : {}),
    ...(booking.pax_children != null ? { pax_children: Number(booking.pax_children) } : {}),
    ...(Number(booking.departure_id ?? 0) > 0 ? { departure_id: Number(booking.departure_id) } : {}),
    ...(booking.service_location_type
      ? { service_location_type: booking.service_location_type }
      : {}),
  };
}

/**
 * A cart line that carries a reservation (new schedule or saved booking) is a single
 * unit: the cart shows its fixed quantity instead of the +/- stepper.
 */
export function isBookedServiceLine(item: CartItem | null | undefined): boolean {
  return !!item?.booking && !!(item.booking.date || Number(item.booking.booking_id ?? 0) > 0);
}

/**
 * QUI-649 / QUI-1089 — business rule kept by Rafael: a station service is
 * not scheduled in the same sale as products with add-ons. Shared by the
 * scheduler (before adding the schedule) and every pay/draft path (so
 * scheduling first and adding add-ons afterwards is blocked too).
 */
export const STATION_BOOKING_WITH_OPTIONS_MESSAGE =
  'Un servicio con estación no se agenda en la misma venta que productos con adiciones. Cobra primero esos productos y agenda el servicio en una venta aparte.';

/** Whether the line carries a new (not yet saved) station schedule. */
function hasNewStationBooking(item: CartItem): boolean {
  return item?.product?.requires_station === true && newBookingBlock(item) !== undefined;
}

/**
 * Message of the rule above, or null. Only a free cart: an adopted order
 * schedules through `PUT /items`, which carries no add-ons.
 *  - `scheduling`: the scheduler is about to add a station schedule
 *    (`excludeItemId` = the line being scheduled, which does not count).
 *  - otherwise (pay/draft): the cart already holds a new station schedule.
 */
export function stationBookingWithOptionsBlocker(
  cartState: CartState | null | undefined,
  opts: { scheduling?: boolean; excludeItemId?: string } = {},
): string | null {
  if (!cartState || cartState.linkedOrderId != null) return null;
  const items = cartState.items ?? [];
  if (!opts.scheduling && !items.some(hasNewStationBooking)) return null;
  const withOptions = items.some(
    (item) =>
      item.id !== opts.excludeItemId &&
      !hasNewStationBooking(item) &&
      (item.option_ids?.length ?? 0) > 0,
  );
  return withOptions ? STATION_BOOKING_WITH_OPTIONS_MESSAGE : null;
}

/**
 * QUI-1089 r2 (P2-3) — an order already in progress (adopted cart) is charged
 * with `order_id` and carries no `booking` blocks: its schedules are saved by
 * `PUT /items`. A line that still holds an unsaved schedule (e.g. a draft
 * saved with `allow_bookings_without_payment` off) would lose it silently at
 * charge time, so the charge is stopped with a message instead.
 */
export function findUnsavedScheduleOnLinkedOrder(
  cartState: CartState | null | undefined,
): string | null {
  if (cartState?.linkedOrderId == null) return null;
  const unsaved = (cartState.items ?? []).find((item) => newBookingBlock(item) !== undefined);
  if (!unsaved) return null;
  const name = unsaved?.product?.name || 'el servicio';
  return `La agenda de ${name} aún no está guardada en la orden. Vuelve a agendar el servicio para guardarla y luego cobra.`;
}

/**
 * Pre-pay guard for station services (QUI-970, criterion 4). Returns
 * an actionable message when a `requires_station` line cannot be
 * charged yet, or null when every station line is ready: it has a saved
 * booking, or a full schedule with its station (QUI-1089: the booking is
 * born with the order). Pure: safe to call from any pay path.
 */
export function findUnscheduledStationLine(
  cartState: CartState | null | undefined,
): string | null {
  const items = cartState?.items ?? [];
  const pending = cartState?.pendingBookings ?? [];
  // Each persisted pending booking satisfies exactly one cart line
  // (two lines of the same product need two bookings).
  const consumedPending = new Set<object>();
  for (const item of items) {
    if (item?.product?.requires_station !== true) continue;
    const name = item?.product?.name || 'El servicio';
    const productId = Number(item?.product?.id ?? 0);
    const variantId = (item as any)?.variant_id ?? null;
    const quantity = Number(item?.quantity ?? 1);
    if (Number.isFinite(quantity) && quantity > 1) {
      return `${name} usa estación y se cobra por unidad: déjalo en cantidad 1 por línea y agenda cada línea.`;
    }
    // A persisted booking for this line (adopted from an existing
    // reservation or order) satisfies the payments gate, which
    // matches bookings to lines by product+variant units.
    const persisted = pending.find(
      (pb: any) =>
        !consumedPending.has(pb) &&
        Number(pb?.id ?? 0) > 0 &&
        Number(pb?.product_id ?? 0) === productId &&
        (pb?.product_variant_id ?? null) === (variantId ?? null),
    );
    if (persisted) {
      consumedPending.add(persisted);
      continue;
    }
    const booking: any = (item as any)?.booking;
    if (!booking || !booking.date || !booking.start_time || !booking.end_time) {
      return `Agenda "${name}" y elige una estación antes de cobrar.`;
    }
    if (booking.station_id == null) {
      return `"${name}" quedó agendado sin estación: reabre Agendar y elige una estación libre.`;
    }
  }
  return stationBookingWithOptionsBlocker(cartState);
}
