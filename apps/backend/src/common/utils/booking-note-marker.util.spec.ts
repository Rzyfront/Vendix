import { bookingMarkersOf, bookingSummaryOf, stripBookingMarker } from './booking-note-marker.util';

describe('booking-note-marker.util (QUI-1152)', () => {
  const marker = (data: Record<string, unknown>) => `[BOOKING:${JSON.stringify(data)}]`;

  it('keeps only the text a person wrote and returns the marker apart', () => {
    const booking = marker({ booking_id: 7, date: '2026-12-17', start_time: '08:00' });
    const notes = `Llevar bloqueador ${booking}`;

    expect(stripBookingMarker(notes)).toBe('Llevar bloqueador');
    expect(bookingMarkersOf(notes)).toEqual([booking]);
  });

  it('returns undefined and no markers for an empty note or a marker alone', () => {
    expect(stripBookingMarker(null)).toBeUndefined();
    expect(stripBookingMarker('   ')).toBeUndefined();
    expect(stripBookingMarker(marker({ booking_id: 7 }))).toBeUndefined();
    expect(bookingMarkersOf(undefined)).toEqual([]);
  });

  it('leaves a note without a schedule untouched', () => {
    expect(stripBookingMarker('  Sin cebolla  ')).toBe('Sin cebolla');
    expect(bookingMarkersOf('Sin cebolla')).toEqual([]);
  });

  it('does not cut the marker when free text inside the JSON carries }] or quotes', () => {
    const booking = marker({ booking_id: 7, notes: 'Grupo "A" }] llega tarde', pax: [{ age: 9 }] });
    const notes = `${booking} Llevar gorra`;

    expect(stripBookingMarker(notes)).toBe('Llevar gorra');
    expect(bookingMarkersOf(notes)).toEqual([booking]);
  });

  it('strips every marker of the note, in order', () => {
    const first = marker({ booking_id: 1 });
    const second = marker({ booking_id: 2 });

    expect(stripBookingMarker(`${first} a ${second} b`)).toBe('a  b');
    expect(bookingMarkersOf(`${first} a ${second} b`)).toEqual([first, second]);
  });

  it('still strips a legacy marker whose JSON is not balanced', () => {
    const notes = 'Nota [BOOKING:{"notes":"sin cierre}]';

    expect(stripBookingMarker(notes)).toBe('Nota');
    expect(bookingMarkersOf(notes)).toEqual(['[BOOKING:{"notes":"sin cierre}]']);
  });

  it('keeps text that only looks like the start of a marker', () => {
    expect(stripBookingMarker('Ver [BOOKING: mañana')).toBe('Ver [BOOKING: mañana');
    expect(bookingMarkersOf('Ver [BOOKING: mañana')).toEqual([]);
  });

  it('summarizes the schedule for print: date, start time and professional', () => {
    const booking = marker({ booking_id: 7, date: '2026-12-12', start_time: '09:00', end_time: '17:00', provider_name: 'Ana Gómez', notes: 'a}]b' });

    expect(bookingSummaryOf(`Llevar gorra ${booking}`)).toBe('Reserva 12/12/2026 09:00 · Ana Gómez');
    expect(bookingSummaryOf(marker({ date: '2026-11-10', start_time: '09:00', provider_name: null }))).toBe('Reserva 10/11/2026 09:00');
    expect(bookingSummaryOf(marker({ provider_name: 'Ana Gómez' }))).toBe('Reserva · Ana Gómez');
  });

  it('has no summary without a readable schedule', () => {
    expect(bookingSummaryOf('Sin cebolla')).toBeUndefined();
    expect(bookingSummaryOf(null)).toBeUndefined();
    expect(bookingSummaryOf(marker({ booking_id: 7, notes: '' }))).toBeUndefined();
    expect(bookingSummaryOf('Nota [BOOKING:{"notes":"sin cierre}]')).toBeUndefined();
  });
});
