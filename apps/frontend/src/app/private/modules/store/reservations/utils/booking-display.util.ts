import { panelClock } from '../../../../../shared/utils/panel-reading.util';

/**
 * Absolute payment page to share with the customer. The backend answers
 * `payment_url` on the store's public domain (the admin app has no `/pagar`
 * route); the current origin is only a fallback for an older response.
 */
export function bookingPaymentUrl(link: { payment_url?: string | null; payment_path?: string | null } | null | undefined): string {
  if (link?.payment_url) return link.payment_url;
  return link?.payment_path ? `${window.location.origin}${link.payment_path}` : '';
}

/** "Serie 3/6" for an occurrence of a recurring series (S19); "Serie 3" when the size is unknown; '' otherwise. */
export function bookingSeriesLabel(
  item: { series_id?: number | null; series_index?: number | null; series?: { occurrences?: number | null } | null } | null | undefined,
): string {
  if (!item?.series_id) return '';
  const position = (item.series_index ?? 0) + 1;
  const size = item.series?.occurrences;
  return size ? `Serie ${position}/${size}` : `Serie ${position}`;
}

const SHORT_MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

/** «9:00 a. m.» from `HH:mm[:ss]`. */
function clockLabel(time: string): string {
  const [hours, minutes] = time.split(':').map(Number);
  const suffix = hours >= 12 ? 'p. m.' : 'a. m.';
  return panelClock(time, `${hours % 12 || 12}:${String(minutes).padStart(2, '0')} ${suffix}`);
}

/** «10 dic» from `YYYY-MM-DD[...]` (calendar day, no time zone shift). */
function shortDayLabel(day: string): string {
  const [, month, date] = day.slice(0, 10).split('-').map(Number);
  return `${date} ${SHORT_MONTHS[month - 1]}`;
}

/** «2 días», «1 día y 12 h», «3 días y 1 h 30 min». */
function spanDurationLabel(minutes: number): string {
  const days = Math.floor(minutes / 1440);
  const rest = minutes % 1440;
  const dayText = `${days} ${days === 1 ? 'día' : 'días'}`;
  if (!rest) return dayText;
  const hours = Math.floor(rest / 60);
  const mins = rest % 60;
  const restText = [hours ? `${hours} h` : '', mins ? `${mins} min` : ''].filter(Boolean).join(' ');
  return `${dayText} y ${restText}`;
}

export interface BookingMultiDaySpan {
  /** «10 dic 9:00 a. m. → 12 dic 9:00 a. m.» */
  range: string;
  /** «2 días» */
  duration: string;
  /** «12 dic 9:00 a. m.» */
  end: string;
}

/**
 * QUI-1123 pulido — a booking of 24 h or more read with its return day: a 2-day tour shows
 * «10 dic 9:00 a. m. → 12 dic 9:00 a. m. · 2 días», not «09:00 — 09:00 · 1440 min».
 * Null for a booking shorter than 24 h (also one that crosses midnight) or without
 * `end_date`: those screens stay as they are.
 */
export function bookingMultiDaySpan(
  b: { date?: string | null; end_date?: string | null; start_time?: string | null; end_time?: string | null } | null | undefined,
): BookingMultiDaySpan | null {
  if (!b?.date || !b.end_date || !b.start_time || !b.end_time) return null;
  const startDay = b.date.slice(0, 10);
  const endDay = b.end_date.slice(0, 10);
  const dayDiff = Math.round((Date.parse(`${endDay}T00:00:00Z`) - Date.parse(`${startDay}T00:00:00Z`)) / 86_400_000);
  const [sh, sm] = b.start_time.split(':').map(Number);
  const [eh, em] = b.end_time.split(':').map(Number);
  const minutes = dayDiff * 1440 + (eh * 60 + em) - (sh * 60 + sm);
  if (!Number.isFinite(minutes) || minutes < 1440) return null;
  const end = `${shortDayLabel(endDay)} ${clockLabel(b.end_time)}`;
  return {
    range: `${shortDayLabel(startDay)} ${clockLabel(b.start_time)} → ${end}`,
    duration: spanDurationLabel(minutes),
    end,
  };
}

/**
 * QUI-1123 pulido — warning shown before saving a booking without checking the agenda
 * when the professional already has appointments at that time; the booking is still
 * saved («Juan ya tiene una cita de 10:00 a. m. a 11:00 a. m.; se guardará igual.»).
 * Null when there is no collision (no warning).
 */
export function providerConflictWarning(
  result: {
    provider_name: string | null;
    conflicts: Array<{ date: string; end_date?: string | null; start_time: string; end_time: string; customer_name?: string | null }>;
  } | null | undefined,
  bookingDate: string,
): string | null {
  const conflicts = result?.conflicts ?? [];
  if (!conflicts.length) return null;
  const who = result?.provider_name || 'El profesional';
  const describe = (c: (typeof conflicts)[number]) => {
    const span = bookingMultiDaySpan(c);
    const when = span
      ? `del ${span.range.replace(' → ', ' al ')}`
      : `${c.date.slice(0, 10) === bookingDate.slice(0, 10) ? '' : `el ${shortDayLabel(c.date)} `}de ${clockLabel(c.start_time)} a ${clockLabel(c.end_time)}`;
    return c.customer_name ? `${when} con ${c.customer_name}` : when;
  };
  const list = conflicts.length === 1 ? `una cita ${describe(conflicts[0])}` : `${conflicts.length} citas en ese horario: ${conflicts.map(describe).join('; ')}`;
  return `${who} ya tiene ${list}; se guardará igual.`;
}
