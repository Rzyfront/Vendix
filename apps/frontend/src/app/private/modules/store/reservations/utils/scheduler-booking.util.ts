/**
 * QUI-1165 — the agenda books a group package with the same configurator the POS uses
 * (`app-booking-scheduler-modal`): people by type, event, server quote, professional,
 * notes and location. These helpers decide when the calendar hands off to it and turn
 * what it confirms into `POST /store/reservations`.
 *
 * The server prices the booking's order with the same plan resolution the POS line uses
 * (`ServicePlansService.resolveBooking`), from the same people, event, date and variant.
 * Only an authorized price edit travels (`final_unit_price`, QUI-1158 rule, checked again
 * by the server); without one the body carries no price.
 */
import { isBookedPlan, type BookedPlanProductFields } from '../../../../../shared/utils/plan-quote.util';
import type { CreateBookingDto } from '../interfaces/reservation.interface';
import { bookingPriceEditFields } from '../../../../../shared/utils/booking-price-edit.util';

/** What the POS scheduler emits on confirm (`BookingSchedulerModalComponent.scheduled`). */
export interface SchedulerBookingPayload {
  product_id?: number;
  product_variant_id?: number | null;
  date: string;
  start_time?: string;
  end_time?: string;
  /** Day-long service: no chosen time, the backend derives it. */
  timeless?: boolean;
  provider_id?: number | null;
  station_id?: number | null;
  service_location_type?: 'shop' | 'home';
  notes?: string;
  customer_id?: number | null;
  pax_adults?: number;
  pax_children?: number;
  departure_id?: number | null;
  /** Authorized edited price (POS rule); only a host that allows the edit emits it. */
  final_unit_price?: number;
  price_override_reason?: string;
}

/**
 * A service the calendar books with the POS configurator: a bookable group package
 * (`isBookedPlan`, the same rule the POS and the server use). Any other service keeps
 * the quick steps of today.
 */
export function needsPosConfigurator<T extends BookedPlanProductFields>(service: T | null | undefined): boolean {
  return isBookedPlan(service ?? null);
}

const positiveId = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * Booking body for what the POS scheduler confirmed, with the fields the POS sends for
 * the same schedule (`newBookingBlock`). Null without a customer or a service.
 */
export function schedulerPayloadToCreateBooking(
  payload: SchedulerBookingPayload,
  channel = 'pos',
): CreateBookingDto | null {
  const customerId = positiveId(payload.customer_id);
  const productId = positiveId(payload.product_id);
  if (customerId == null || productId == null) return null;

  const variantId = positiveId(payload.product_variant_id);
  const providerId = positiveId(payload.provider_id);
  const stationId = positiveId(payload.station_id);
  const departureId = positiveId(payload.departure_id);
  return {
    customer_id: customerId,
    product_id: productId,
    ...(variantId != null ? { product_variant_id: variantId } : {}),
    date: String(payload.date).slice(0, 10),
    // A day-long service carries no chosen time: the backend derives it (QUI-1090 B6).
    ...(payload.timeless
      ? {}
      : {
          start_time: String(payload.start_time ?? '').slice(0, 5),
          end_time: String(payload.end_time ?? '').slice(0, 5),
        }),
    channel,
    ...(payload.notes ? { notes: payload.notes } : {}),
    ...(providerId != null ? { provider_id: providerId } : {}),
    ...(stationId != null ? { station_id: stationId } : {}),
    ...(payload.service_location_type ? { service_location_type: payload.service_location_type } : {}),
    // Group package: people and event reach the server, which prices the order line.
    ...(payload.pax_adults != null ? { pax_adults: Number(payload.pax_adults) } : {}),
    ...(payload.pax_children != null ? { pax_children: Number(payload.pax_children) } : {}),
    ...(departureId != null ? { departure_id: departureId } : {}),
    // QUI-1165: authorized edited price, as the POS line sends it (server re-checks the rule).
    ...bookingPriceEditFields(
      payload.final_unit_price != null && Number.isFinite(Number(payload.final_unit_price))
        ? {
            final_unit_price: Number(payload.final_unit_price),
            ...(payload.price_override_reason ? { price_override_reason: payload.price_override_reason } : {}),
          }
        : null,
    ),
  };
}
