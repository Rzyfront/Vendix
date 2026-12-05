import { bookingNotePills, bookingNoteText, parseBookingNote } from './booking-note.util';

/** Same shape the POS writes (`pos-payment.service`). */
const marker = (data: Record<string, unknown>) => `[BOOKING:${JSON.stringify(data)}]`;
const tourBooking = {
  booking_id: null,
  product_id: 77,
  product_variant_id: null,
  provider_id: 5,
  provider_name: 'Ana Gómez',
  station_id: null,
  station_name: null,
  date: '2026-12-12',
  start_time: '09:00',
  end_time: '17:00',
  service_location_type: 'shop',
  notes: '',
  pax_adults: 3,
  pax_children: 1,
};
const formatDate = (date: string) => `F(${date})`;

describe('booking-note.util (QUI-1152)', () => {
  it('la nota que escribió la persona queda sin el JSON de la reserva', () => {
    const notes = `Llevar bloqueador ${marker(tourBooking)}`;
    expect(bookingNoteText(notes)).toBe('Llevar bloqueador');
    expect(bookingNoteText(notes)).not.toContain('{');
  });

  it('una nota que solo trae la reserva no muestra texto', () => {
    expect(bookingNoteText(marker(tourBooking))).toBeNull();
    expect(bookingNoteText(null)).toBeNull();
  });

  it('una nota sin reserva queda igual', () => {
    expect(bookingNoteText('Sin cebolla')).toBe('Sin cebolla');
    expect(parseBookingNote('Sin cebolla')).toBeNull();
  });

  it('fecha, hora, profesional y personas como píldoras cortas con tooltip', () => {
    const pills = bookingNotePills(parseBookingNote(`Nota ${marker(tourBooking)}`), formatDate);
    expect(pills.map((p) => p.key)).toEqual(['date', 'time', 'provider', 'people']);
    expect(pills.map((p) => p.label)).toEqual(['F(2026-12-12)', '09:00 – 17:00', 'Ana Gómez', '4 personas']);
    expect(pills.map((p) => p.hint)).toEqual([
      'Fecha de la reserva: F(2026-12-12)',
      'Hora de la reserva: de 09:00 a 17:00',
      'Profesional: Ana Gómez',
      'Personas: 3 adultos y 1 niño',
    ]);
    for (const pill of pills) {
      expect(pill.label).not.toContain('{');
      expect(pill.hint).not.toContain('{');
    }
  });

  it('cita sin profesional ni personas: solo fecha y hora; con estación, la estación', () => {
    const pills = bookingNotePills(
      parseBookingNote(
        marker({ ...tourBooking, provider_name: null, pax_adults: undefined, pax_children: undefined, station_name: 'Silla 2', start_time: '10:30:00', end_time: null }),
      ),
      formatDate,
    );
    expect(pills.map((p) => p.key)).toEqual(['date', 'time', 'station']);
    expect(pills[1].label).toBe('10:30');
    expect(pills[1].hint).toBe('Hora de la reserva: 10:30');
    expect(pills[2].label).toBe('Silla 2');
  });

  it('un marcador ilegible no rompe: sin píldoras y el texto se conserva', () => {
    const notes = 'Hola [BOOKING:{no es json}]';
    expect(parseBookingNote(notes)).toBeNull();
    expect(bookingNotePills(parseBookingNote(notes), formatDate)).toEqual([]);
    expect(bookingNoteText(notes)).toBe('Hola');
  });

  it('no corta el marcador si el texto interno trae }] o comillas escapadas ni deja JSON visible', () => {
    const tricky = {
      ...tourBooking,
      notes: 'Grupo "A" }] llega tarde',
      pax: [{ age: 9 }],
    };
    const notes = `Llevar gorra ${marker(tricky)}`;
    const parsed = parseBookingNote(notes);

    expect(bookingNoteText(notes)).toBe('Llevar gorra');
    expect(bookingNoteText(notes)).not.toContain('[');
    expect(bookingNoteText(notes)).not.toContain('}');
    expect(parsed?.provider_name).toBe('Ana Gómez');
    expect(parsed?.pax_adults).toBe(3);
    expect(bookingNotePills(parsed, formatDate).map((p) => p.key)).toEqual([
      'date',
      'time',
      'provider',
      'people',
    ]);
  });

  it('ignora booleanos en personas y fechas inválidas sin emitir "Invalid Date"', () => {
    const notes = marker({
      ...tourBooking,
      date: 'no-es-fecha',
      pax_adults: true,
      pax_children: false,
    });
    const parsed = parseBookingNote(notes);
    expect(parsed?.date).toBeNull();
    expect(parsed?.pax_adults).toBeNull();
    expect(parsed?.pax_children).toBeNull();

    const pills = bookingNotePills(
      {
        date: '2026-02-30',
        start_time: '09:00',
        end_time: null,
        provider_name: null,
        station_name: null,
        pax_adults: null,
        pax_children: null,
      },
      formatDate,
    );
    expect(pills.map((p) => p.key)).toEqual(['time']);
  });
});
