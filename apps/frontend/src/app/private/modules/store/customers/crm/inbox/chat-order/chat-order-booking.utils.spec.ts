import type { ChatBookingService, ChatOrderDraftReservation } from './chat-order.interface';
import {
  ChatBookingForm,
  bookingIssue,
  bookingPhrases,
  bookingRequest,
  dayLabel,
  editBooking,
  emptyBooking,
  hourLabel,
  nearestHours,
  needsCalendar,
  readBooking,
  scheduleBooking,
} from './chat-order-booking.utils';

const TODAY = '2026-12-23';
const table: ChatBookingService = {
  id: 10,
  name: 'Reserva de mesa',
  product_type: 'service',
  requires_booking: true,
  booking_mode: 'free_booking',
  service_duration_minutes: 90,
  product_variants: [],
};
const read: ChatOrderDraftReservation = {
  service: 'mesa', product_id: 10, date: '2026-12-25', time: '20:00', people: 4,
  place: null, table_id: 1, note: 'cumpleaños', phrase: 'una mesa para el viernes',
};
const filled = (): ChatBookingForm => readBooking(emptyBooking(), read);

describe('chat-order-booking.utils (QUI-1516)', () => {
  it('the messages fill the reservation, and another reading keeps what the person changed', () => {
    const form = editBooking(filled(), { time: '21:00' });
    const again = readBooking(form, { ...read, time: '19:00', people: 6 });
    expect([again.date, again.time, again.people]).toEqual(['2026-12-25', '21:00', 6]);
    expect(readBooking(again, null)).toBe(again);
  });

  it('says the first thing missing', () => {
    const issue = (change: Partial<ChatBookingForm>, service: ChatBookingService | null = table) =>
      bookingIssue({ ...filled(), ...change }, service, TODAY);
    expect(issue({})).toBeNull();
    expect(issue({}, null)).toContain('servicio');
    expect(issue({ date: '' })).toContain('fecha');
    expect(issue({ date: '2026-12-22' })).toContain('ya pasó');
    expect(issue({ time: '' })).toContain('hora');
    expect(issue({ note: 'x'.repeat(1001) })).toContain('Acorta la nota');
    expect(issue({}, { ...table, product_variants: [{ id: 1, name: 'VIP' }] })).toContain('opción');
    expect(issue({ variant_id: 1 }, { ...table, product_variants: [{ id: 1, name: 'VIP' }] })).toBeNull();
  });

  it('an hour without a free professional is not booked, unless the calendar chose one', () => {
    const cut = { ...table, booking_mode: 'provider_required', needs_provider: true };
    expect(bookingIssue(filled(), cut, TODAY, true)).toContain('Ningún profesional');
    expect(bookingIssue(filled(), cut, TODAY, false)).toBeNull();
    // Without professionals the agenda has no hours to offer, and it is still booked.
    expect(bookingIssue(filled(), { ...cut, needs_provider: false }, TODAY, true)).toBeNull();
    const chosen = scheduleBooking(filled(), { date: '2026-12-25', start_time: '19:00', end_time: '20:00', provider_id: 3 });
    expect(bookingIssue(chosen, cut, TODAY, true)).toBeNull();
  });

  it('a package or a station is chosen in the calendar, and another day asks for it again', () => {
    const station = { ...table, requires_station: true };
    expect(needsCalendar(filled(), station)).toBeTrue();
    expect(bookingIssue(filled(), station, TODAY)).toContain('calendario');
    const chosen = scheduleBooking(filled(), {
      date: '2026-12-26', start_time: '19:00', end_time: '20:30', provider_id: 3, station_id: 8, notes: 'ventana',
    });
    expect(bookingIssue(chosen, station, TODAY)).toBeNull();
    expect(bookingRequest(chosen, station, [])).toEqual({
      product_id: 10, date: '2026-12-26', start_time: '19:00', end_time: '20:30',
      provider_id: 3, station_id: 8, people: 4, table_id: 1, notes: 'ventana',
    });
    expect(editBooking(chosen, { date: '2026-12-27' }).scheduled).toBeNull();
    expect(editBooking(chosen, { note: 'otra' }).scheduled).not.toBeNull();
  });

  it('sends only what is chosen, with the notes of the window', () => {
    expect(bookingRequest({ ...filled(), table_id: null }, table, [null, 'Teléfono de contacto: 300'])).toEqual({
      product_id: 10, date: '2026-12-25', start_time: '20:00', people: 4,
      notes: 'cumpleaños · Teléfono de contacto: 300',
    });
  });

  it('says the phrase of each datum that came in another message', () => {
    expect(bookingPhrases(null)).toEqual([]);
    expect(
      bookingPhrases({
        ...read,
        phrases: { service: 'Quiero una mesa para el viernes', date: 'mejor el 2 a las 9', time: 'mejor el 2 a las 9', people: 'seremos 6' },
      }),
    ).toEqual([
      { label: 'Fecha, Hora', phrase: 'mejor el 2 a las 9' },
      { label: 'Personas', phrase: 'seremos 6' },
    ]);
  });

  it('reads the day without moving it and offers the closest free hours', () => {
    expect(dayLabel('2026-12-25')).toContain('viernes');
    expect(dayLabel('2026-12-25')).toContain('25');
    expect(dayLabel('')).toBe('');
    expect(hourLabel('20:00')).toMatch(/8:00|20:00/);
    expect(nearestHours(['18:00', '08:00', '19:30', '20:30', '19:30:00'], '20:00', 2)).toEqual(['19:30', '20:30']);
    expect(nearestHours(['18:00', '08:00'], '', 1)).toEqual(['08:00']);
  });
});
