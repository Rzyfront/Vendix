import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, catchError, forkJoin, map, of, tap } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import { CartItem, CartState } from '../models/cart.model';

/** localStorage key for the ids of station bookings this POS created for the open cart. */
const POS_CREATED_STATION_BOOKINGS_KEY = 'vendix_pos_station_bookings';

/**
 * Station-required bookings must exist (with a live allocation) BEFORE
 * the POS payment runs: the payments gate rejects station orders whose
 * bookings are missing or have no allocation (QUI-970). Regular
 * bookings are still created after payment; only `requires_station`
 * lines are persisted at schedule time.
 *
 * QUI-649 (option B): with a free cart the backend creates the booking
 * and its order together (state `created`, compensated if the order
 * fails) and the POS adopts that order. With an adopted cart the booking
 * is created without an order and the `PUT /store/orders/:id/items` that
 * adds its line links it, so cancelling it after a failed PUT never
 * touches the cashier's order. "Vaciar" cancels the booking and the
 * order; only closing the tab without charging leaves the order open
 * (visible in Orders), never an orphan booking.
 */
@Injectable({ providedIn: 'root' })
export class PosStationBookingService {
  private http = inject(HttpClient);
  private readonly apiUrl = environment.apiUrl;

  /**
   * Station bookings created by this POS for the current cart.
   * Only these may be cancelled when the cashier drops the line or
   * empties the cart: bookings adopted from an existing order or
   * reservation are real appointments and are never touched. Persisted
   * so a reload with the cart still in localStorage keeps the link.
   */
  private readonly posCreatedIds = new Set<number>(readStoredIds());

  /**
   * Creates (or reschedules, when the block already carries a booking
   * id) the reservation for a station line scheduled in the POS. Emits
   * the created/updated booking row.
   *
   * QUI-649 — `link` decides the order of a NEW booking:
   *  - nothing: the backend creates the booking's own order in the same
   *    request (its id comes back as `order_id`, see `createdOrderId`) and
   *    the caller adopts it (free cart).
   *  - `{ orderless: true }`: no order (`skip_order_creation`); the
   *    `PUT /items` that adds its line links it (adopted cart). If that PUT
   *    fails, cancelling the booking cannot cancel the adopted order.
   *  - `{ orderId }`: linked to that order now (an existing line of an
   *    adopted cart, no PUT follows).
   *
   * Update path uses PATCH `:id/reschedule` (there is no PUT route;
   * PATCH `:id` is notes-only). It moves date/time/station and the
   * specialist (`provider_id`, RescheduleBookingDto since QUI-972);
   * the customer stays create-only on this path.
   */
  persistScheduledStationBooking(
    block: Record<string, any>,
    fallbackCustomerId?: number | null,
    link: { orderId?: number | null; orderless?: boolean } = {},
  ): Observable<any> {
    const payload: Record<string, any> = {
      customer_id: block['customer_id'] ?? fallbackCustomerId ?? null,
      product_id: Number(block['product_id']),
      product_variant_id: block['product_variant_id'] ?? null,
      provider_id: block['provider_id'] ?? null,
      station_id: block['station_id'] ?? null,
      date: block['date'],
      start_time: block['start_time'],
      end_time: block['end_time'],
      channel: 'pos',
      notes: block['notes'] ?? '',
      service_location_type: block['service_location_type'] ?? 'shop',
      cart_item_id: block['cart_item_id'] ?? null,
    };
    const adoptedOrderId = Number(link.orderId ?? 0);
    if (link.orderless === true) {
      payload['skip_order_creation'] = true;
    } else if (Number.isFinite(adoptedOrderId) && adoptedOrderId > 0) {
      payload['order_id'] = adoptedOrderId;
    }
    const existingId = Number(block['booking_id'] ?? block['id'] ?? 0);
    if (Number.isFinite(existingId) && existingId > 0) {
      const reschedule: Record<string, any> = {
        station_id: block['station_id'] ?? null,
        date: block['date'],
        start_time: block['start_time'],
        end_time: block['end_time'],
      };
      // A specialist change must reach the booking, not only the cart.
      const providerId = Number(block['provider_id'] ?? 0);
      if (Number.isFinite(providerId) && providerId > 0) {
        reschedule['provider_id'] = providerId;
      }
      return this.http
        .patch<any>(
          `${this.apiUrl}/store/reservations/${existingId}/reschedule`,
          reschedule,
        )
        .pipe(map((resp: any) => resp?.data ?? resp));
    }
    return this.http
      .post<any>(`${this.apiUrl}/store/reservations`, payload)
      .pipe(
        map((resp: any) => resp?.data ?? resp),
        tap((created: any) => {
          const id = Number(created?.id ?? created?.booking_id ?? 0);
          if (Number.isFinite(id) && id > 0) {
            this.posCreatedIds.add(id);
            this.persistIds();
          }
        }),
      );
  }

  /**
   * Ids of the station bookings this POS created for the
   * given cart lines (the ones that would be orphaned if the lines
   * leave the cart without being charged).
   */
  posCreatedBookingIds(items: ReadonlyArray<CartItem>): number[] {
    const ids: number[] = [];
    for (const item of items) {
      if (item?.product?.requires_station !== true) continue;
      const id = Number(item?.booking?.booking_id ?? 0);
      if (Number.isFinite(id) && id > 0 && this.posCreatedIds.has(id)) {
        ids.push(id);
      }
    }
    return ids;
  }

  /**
   * Cancels POS-created station bookings whose line left the cart without
   * payment, so they stop holding the station and the specialist.
   * Failures are logged, never thrown: the cashier is not blocked and
   * the booking can still be cancelled from the agenda. `ids` must come
   * from `posCreatedBookingIds` (read before the cart reset, which may
   * already have forgotten them). Emits the ids it could not cancel
   * (QUI-649 P3-1), so a caller can tell the cashier.
   */
  cancelOrphanBookings(ids: ReadonlyArray<number>): Observable<number[]> {
    const targets = [...new Set(ids)].filter((id) => Number.isFinite(id) && id > 0);
    if (targets.length === 0) return of([]);
    for (const id of targets) this.posCreatedIds.delete(id);
    this.persistIds();
    return forkJoin(
      targets.map((id) =>
        this.http
          .patch<any>(`${this.apiUrl}/store/reservations/${id}/cancel`, {})
          .pipe(
            map((): number | null => null),
            catchError((err) => {
              // eslint-disable-next-line no-console
              console.warn('[pos-station-booking] cancel failed', {
                bookingId: id,
                error: err?.message ?? err,
              });
              return of(id);
            }),
          ),
      ),
    ).pipe(map((failed) => failed.filter((id): id is number => id != null)));
  }

  /**
   * QUI-649 (P3-1) — stops tracking bookings the server already cancelled
   * (the `PUT /items` without their line cancels them inside its
   * transaction), without a second, failing cancel request.
   */
  forget(ids: ReadonlyArray<number>): void {
    let changed = false;
    for (const id of ids) changed = this.posCreatedIds.delete(id) || changed;
    if (changed) this.persistIds();
  }

  /**
   * QUI-649 (r4 P2-1) — order the booking belongs to right now (`null`
   * when it has none). Lets the POS tell, after an ambiguous `PUT /items`,
   * whether the booking already reached the cashier's order before
   * cancelling it. Errors propagate: an unknown answer must not cancel.
   */
  bookingOrderId(id: number): Observable<number | null> {
    return this.http
      .get<any>(`${this.apiUrl}/store/reservations/${id}`)
      .pipe(
        map((response) => {
          const booking = response?.data ?? response;
          const orderId = Number(booking?.order_id ?? 0);
          return orderId > 0 ? orderId : null;
        }),
      );
  }

  /**
   * Stops tracking every POS-created booking: called whenever the cart
   * resets (sale charged, cart sent to a table/station, or abandoned
   * after its cancellations were issued). Charged bookings are linked
   * to their order and must never be cancelled later.
   */
  forgetAll(): void {
    if (this.posCreatedIds.size === 0) return;
    this.posCreatedIds.clear();
    this.persistIds();
  }

  private persistIds(): void {
    if (typeof localStorage === 'undefined') return;
    try {
      if (this.posCreatedIds.size === 0) {
        localStorage.removeItem(POS_CREATED_STATION_BOOKINGS_KEY);
      } else {
        localStorage.setItem(
          POS_CREATED_STATION_BOOKINGS_KEY,
          JSON.stringify([...this.posCreatedIds]),
        );
      }
    } catch {
      // Storage full or blocked: tracking stays in memory.
    }
  }
}

/**
 * QUI-649 — id of the order the backend created together with a station
 * booking (`order_id`, or the embedded `order`), or null when none came
 * back.
 */
export function createdOrderId(booking: any): number | null {
  const id = Number(booking?.order_id ?? booking?.order?.id ?? 0);
  return Number.isFinite(id) && id > 0 ? id : null;
}

function readStoredIds(): number[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = JSON.parse(
      localStorage.getItem(POS_CREATED_STATION_BOOKINGS_KEY) ?? '[]',
    );
    return Array.isArray(raw)
      ? raw.map(Number).filter((n) => Number.isFinite(n) && n > 0)
      : [];
  } catch {
    return [];
  }
}

/**
 * Pre-pay guard for station services (QUI-970, criterion 4). Returns
 * an actionable message when a `requires_station` line cannot be
 * charged yet, or null when every station line is scheduled with a
 * persisted booking. Pure: safe to call from any pay path.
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
    // A persisted booking for this line (scheduled here or adopted from
    // an existing reservation) satisfies the payments gate, which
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
    if (!booking || !booking.date || !booking.start_time) {
      return `Agenda "${name}" y elige una estación antes de cobrar.`;
    }
    if (booking.station_id == null) {
      return `"${name}" quedó agendado sin estación: reabre Agendar y elige una estación libre.`;
    }
    const bookingId = Number(booking.booking_id ?? booking.id ?? 0);
    if (!Number.isFinite(bookingId) || bookingId <= 0) {
      return `"${name}" aún no tiene reserva creada: reabre Agendar y confirma el horario con su estación.`;
    }
  }
  return null;
}
