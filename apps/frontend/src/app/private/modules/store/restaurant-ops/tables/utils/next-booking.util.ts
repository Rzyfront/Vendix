import { formatTime12 } from '../../../../../../shared/components/weekly-hours-editor/weekly-hours.util';
import type { PendingBookingSummary } from '../interfaces';

const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

export interface NextBooking {
  /** «8:30 p. m.» */
  time: string;
  /** «Mañana» o «26 dic»; `null` si es hoy. */
  day: string | null;
  customer: string | null;
}

/** Día calendario de la reserva: `date` es solo fecha, sin conversión de zona. */
function dayOf(booking: PendingBookingSummary): string {
  return (booking.date instanceof Date ? booking.date.toISOString() : String(booking.date)).slice(0, 10);
}

function dayAfter(day: string): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

/**
 * Próxima reserva de la mesa. `nowWallClock` es la hora de la tienda
 * (`YYYY-MM-DDTHH:mm`). Una reserva de hoy que ya terminó cede su lugar a la
 * siguiente; si no hay otra, se conserva: la mesa sigue reservada por ella.
 */
export function nextBookingOf(
  bookings: readonly PendingBookingSummary[] | null | undefined,
  nowWallClock: string,
): NextBooking | null {
  if (!bookings?.length) return null;
  const endsAt = (b: PendingBookingSummary): string => {
    const day = dayOf(b);
    // Una reserva que cruza la medianoche termina al día siguiente.
    return `${b.end_time <= b.start_time ? dayAfter(day) : day}T${b.end_time}`;
  };
  const booking = bookings.find((b) => endsAt(b) > nowWallClock) ?? bookings[0];
  const day = dayOf(booking);
  const today = nowWallClock.slice(0, 10);
  const dayLabel =
    day === today
      ? null
      : day === dayAfter(today)
        ? 'Mañana'
        : `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1] ?? ''}`.trim();
  const customer =
    [booking.customer?.first_name, booking.customer?.last_name].filter(Boolean).join(' ').trim() || null;
  return {
    time: formatTime12(booking.start_time.slice(0, 5)),
    day: dayLabel,
    customer,
  };
}
