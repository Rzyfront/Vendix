/** Booking fields the admin reschedule body carries (`PUT /store/reservations/:id/reschedule`). */
export interface RescheduleSource {
  date: string;
  start_time: string;
  end_time: string;
  provider_id?: number | null;
  notes?: string | null;
  service_location_type?: string | null;
}

/** Payload emitted by `app-booking-scheduler-modal` when it confirms. */
export interface RescheduleChoice {
  date: string;
  start_time: string;
  end_time: string;
  timeless?: boolean;
  provider_id?: number | null;
  notes?: string | null;
  service_location_type?: string | null;
}

/**
 * QUI-1100 — «Reprogramar» from the reservations list: true when the choice
 * changes nothing the reschedule body sends (day, time, professional, notes,
 * place). Sending it would notify the customer of a reschedule that never
 * happened. A date-only service sends no time, so only its day counts.
 */
export function isUnchangedReschedule(booking: RescheduleSource, choice: RescheduleChoice): boolean {
  if (String(booking.date ?? '').slice(0, 10) !== choice.date) return false;
  if (!choice.timeless && (booking.start_time !== choice.start_time || booking.end_time !== choice.end_time)) {
    return false;
  }
  return (
    (booking.provider_id ?? null) === (choice.provider_id ?? null) &&
    (booking.notes ?? '') === (choice.notes ?? '') &&
    (booking.service_location_type ?? 'shop') === (choice.service_location_type ?? 'shop')
  );
}
