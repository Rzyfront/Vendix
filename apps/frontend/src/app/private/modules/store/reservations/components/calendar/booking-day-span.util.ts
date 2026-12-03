import {
  bookingEndDateFor,
  clipBookingToDay,
  toMinutes,
} from '../../../../../../shared/utils/schedule-window.util';

type DaySpanBooking = {
  date: string;
  end_date?: string | null;
  start_time: string;
  end_time: string;
};

const pad = (n: number) => String(n).padStart(2, '0');
const hhmm = (min: number) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;

/** `YYYY-MM-DD` of a local `Date` (the calendar works with local civil days). */
export function localDayKey(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Part of a booking drawn on `day` (A14): an overnight booking is clipped on
 * both days (start day until 24:00, end day from 00:00). A daytime booking
 * returns its own times unchanged.
 */
export function bookingDaySpan(
  booking: DaySpanBooking,
  day: string,
): { start: string; end: string } {
  const start = String(booking.start_time).slice(0, 5);
  const end = String(booking.end_time).slice(0, 5);
  const clipped = clipBookingToDay(
    { ...booking, date: String(booking.date), start_time: start, end_time: end },
    day,
  );
  if (!clipped) return { start, end };
  return {
    start: hhmm(clipped.startMin),
    end: clipped.endMin >= 1440 ? '24:00' : hhmm(clipped.endMin),
  };
}

/**
 * Full duration of a booking in minutes, across days: an overnight booking
 * or a multi-day plan counts every minute from its start to its end. Used to
 * paint shorter items on top of longer ones (QUI-971). 0 when unreadable.
 */
export function bookingDurationMinutes(booking: DaySpanBooking): number {
  const startDay = String(booking.date).slice(0, 10);
  const start = String(booking.start_time).slice(0, 5);
  const end = String(booking.end_time).slice(0, 5);
  const endDay = booking.end_date
    ? String(booking.end_date).slice(0, 10)
    : (bookingEndDateFor(startDay, start, end) ?? startDay);
  const days = Math.round(
    (Date.parse(`${endDay}T00:00:00Z`) - Date.parse(`${startDay}T00:00:00Z`)) / 86_400_000,
  );
  const minutes = days * 1440 + toMinutes(end) - toMinutes(start);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : 0;
}
