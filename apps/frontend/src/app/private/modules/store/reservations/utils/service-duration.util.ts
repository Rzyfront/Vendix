import { isDateOnlyBooking, isDayLongService } from '../../../../../shared/utils/service-rules.util';
import { panelClock } from '../../../../../shared/utils/panel-reading.util';

/** Minimal service shape needed to decide how a booking is asked (QUI-1090 F8/F9). */
export interface ServiceDurationInfo {
  service_duration_unit?: string | null;
  service_duration_minutes?: number | null;
  service_arrival_time?: string | null;
  service_pricing_type?: string | null;
  /** Days of the service package; a package with days lasts those days. */
  plan_duration_days?: number | null;
  booking_mode?: string | null;
  requires_station?: boolean | null;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * True when the service lasts one day or more (duration in days or a package with
 * days). Only describes the duration (e.g. to show the arrival time); whether the
 * time step is skipped is `isDateOnlyBookingService`.
 */
export function isDaySpanService(service: ServiceDurationInfo | null | undefined): boolean {
  return isDayLongService(service);
}

/**
 * QUI-1090 (P1-1/P1-2) — single rule of every booking screen, mirror of the backend
 * (`shared/utils/service-rules.util.ts`): «booked by date (no time)» = one day or more
 * AND free booking AND no station. Only then the time step and the slot check are
 * skipped; with a provider or a station the service keeps its slots.
 */
export function isDateOnlyBookingService(service: ServiceDurationInfo | null | undefined): boolean {
  return isDateOnlyBooking(service);
}

/** Arrival time (HH:mm) the customer is told about, or null when none is configured. */
export function arrivalTimeLabel(service: ServiceDurationInfo | null | undefined): string | null {
  const value = service?.service_arrival_time;
  return value && HHMM.test(value) ? value : null;
}

/** Arrival time as the customer reads it («6:00 a. m.»), or null when none is configured. */
export function formatArrivalTime(service: ServiceDurationInfo | null | undefined): string | null {
  const value = arrivalTimeLabel(service);
  if (!value) return null;
  const [hours, minutes] = value.split(':').map(Number);
  const suffix = hours >= 12 ? 'p. m.' : 'a. m.';
  return panelClock(value, `${hours % 12 || 12}:${String(minutes).padStart(2, '0')} ${suffix}`);
}

/**
 * Times the POS keeps internally on a day-long booking block, only because its order
 * editor still keys the block by time. They never reach the reservation endpoints: the
 * POS omits them (`timeless`) and the online store sends none at all (QUI-1090 F3-1).
 */
export function dayServiceFallbackTimes(
  service: ServiceDurationInfo | null | undefined,
): { start_time: string; end_time: string } {
  return { start_time: arrivalTimeLabel(service) ?? '00:00', end_time: '23:59' };
}

/**
 * Time fields of an online-store booking payload (hold, checkout, pending selection).
 * QUI-1090 F3-1: a day-long service has no time, so the fields are left out entirely
 * and the backend books whole days; an hourly service keeps its chosen slot.
 */
export function bookingTimes(
  startTime: string | null | undefined,
  endTime: string | null | undefined,
): { start_time?: string; end_time?: string } {
  return startTime && endTime ? { start_time: startTime, end_time: endTime } : {};
}

/**
 * In free booking the provider may stay unassigned until the service starts.
 * Ticket B: a hybrid service also books without a provider (or with one, validated).
 */
export function isProviderOptional(bookingMode: string | null | undefined): boolean {
  return bookingMode === 'free_booking' || bookingMode === 'hybrid';
}

/** Ticket B (agenda híbrida): the chosen provider is validated, none is also allowed. */
export function isHybridBooking(bookingMode: string | null | undefined): boolean {
  return bookingMode === 'hybrid';
}

/**
 * Ticket B: a service booked without a provider that still has a slot grid with
 * seats — hybrid, or free with a capacity. Its free hours come from the server
 * (a free service without capacity keeps the open time input, QUI-1090).
 */
export function usesServiceSlots(
  service: { booking_mode?: string | null; booking_slot_capacity?: number | null } | null | undefined,
): boolean {
  if (!service) return false;
  return (
    service.booking_mode === 'hybrid' ||
    (service.booking_mode === 'free_booking' && service.booking_slot_capacity != null)
  );
}

/**
 * Time shown on a scheduled POS cart line. QUI-1090 D / P1-2: a service booked by date has no
 * chosen time, so it reads «Inicio» (with the arrival time when the service has one).
 */
export function scheduledLineTimeLabel(
  product: ServiceDurationInfo | null | undefined,
  block: { start_time?: string | null; end_time?: string | null; timeless?: boolean } | null | undefined,
): string {
  if (block?.timeless || isDateOnlyBookingService(product)) {
    const arrival = formatArrivalTime(product);
    return arrival ? `Inicio · llegada ${arrival}` : 'Inicio';
  }
  return `${panelClock(block?.start_time ?? '')} – ${panelClock(block?.end_time ?? '')}`;
}
