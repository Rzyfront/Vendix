import {
  bookingMarkersOf,
  bookingSummaryOf,
  lineBookingSummary,
  lineLiveBooking,
  stripBookingMarker,
} from './booking-note-marker.util';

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

  it('a date-only schedule without a chosen time prints only the date, never 00:00', () => {
    expect(bookingSummaryOf(marker({ date: '2026-12-12', start_time: '00:00', end_time: '00:00' }))).toBe(
      'Reserva 12/12/2026',
    );
    // A real time stays, also at midnight with a different end.
    expect(bookingSummaryOf(marker({ date: '2026-12-12', start_time: '00:00', end_time: '02:00' }))).toBe(
      'Reserva 12/12/2026 00:00',
    );
  });

  describe('live booking of a line', () => {
    const live = (over: Record<string, unknown> = {}) => ({
      product_id: 5,
      product_variant_id: null,
      date: new Date('2026-12-13T00:00:00.000Z'),
      start_time: '10:00',
      end_time: '11:00',
      provider_name: 'Luis Pérez',
      ...over,
    });

    it('is the only booking of the same service when no other line fits it', () => {
      const line = { id: 1, product_id: 5 };
      const booking = live();
      expect(lineLiveBooking(line, [line, { id: 2, product_id: 9 }], [booking])).toBe(booking);
      expect(lineLiveBooking(line, [line], [booking, live({ product_id: 9 })])).toBe(booking);
    });

    it('is none when the service repeats in another line or has two bookings', () => {
      const line = { id: 1, product_id: 5 };
      expect(lineLiveBooking(line, [line, { id: 2, product_id: 5 }], [live()])).toBeUndefined();
      expect(lineLiveBooking(line, [line], [live(), live({ start_time: '12:00' })])).toBeUndefined();
      expect(lineLiveBooking(line, [line], [])).toBeUndefined();
      expect(lineLiveBooking({ id: 3, product_id: null }, [line], [live()])).toBeUndefined();
    });

    it('a different variant of the same service is not its booking', () => {
      const line = { id: 1, product_id: 5, product_variant_id: 71 };
      expect(lineLiveBooking(line, [line], [live({ product_variant_id: 72 })])).toBeUndefined();
      const own = live({ product_variant_id: 71 });
      expect(lineLiveBooking(line, [line], [own])).toBe(own);
    });

    it('the live booking wins over the sale saved in the note; the note is the fallback', () => {
      const sale = marker({ date: '2026-12-12', start_time: '09:00', provider_name: 'Ana Gómez' });
      expect(lineBookingSummary(sale, live())).toBe('Reserva 13/12/2026 10:00 · Luis Pérez');
      expect(lineBookingSummary(sale, undefined)).toBe('Reserva 12/12/2026 09:00 · Ana Gómez');
      expect(lineBookingSummary(null, live({ start_time: '00:00', end_time: '00:00', provider_name: '' }))).toBe(
        'Reserva 13/12/2026',
      );
    });
  });
});
