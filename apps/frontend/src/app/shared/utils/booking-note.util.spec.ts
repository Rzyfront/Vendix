import {
  bookingNotePills,
  bookingNoteText,
  currentBookingNote,
  isTimelessBooking,
  parseBookingNote,
} from './booking-note.util';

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

  describe('reserva vigente (P2): manda sobre la copia guardada en la nota', () => {
    const live = {
      date: '2026-12-19',
      end_date: null,
      start_time: '08:00:00',
      end_time: '16:00',
      provider_name: 'Luis Pérez',
      status_label: 'Confirmada',
      pax_adults: null,
      pax_children: null,
    };

    it('fecha, hora, profesional y estado de la cita; personas de la nota si la cita no las guarda', () => {
      const note = currentBookingNote(live, parseBookingNote(marker(tourBooking)));
      const pills = bookingNotePills(note, formatDate);
      expect(pills.map((p) => p.label)).toEqual(['F(2026-12-19)', '08:00 – 16:00', 'Luis Pérez', '4 personas']);
      expect(pills[0].hint).toBe('Fecha de la reserva: F(2026-12-19). Estado: Confirmada');
    });

    it('sin cita vigente queda la nota; sin nota ni cita, nada', () => {
      const fromNote = parseBookingNote(marker(tourBooking));
      expect(currentBookingNote(null, fromNote)).toBe(fromNote);
      expect(currentBookingNote(null, null)).toBeNull();
    });

    it('cita sin profesional: no recupera el de la nota', () => {
      const note = currentBookingNote({ ...live, provider_name: '' }, parseBookingNote(marker(tourBooking)));
      expect(note?.provider_name).toBeNull();
    });

    it('con el inicio ya visible en la fila: sin fecha ni hora, salvo un rango de varios días', () => {
      const oneDay = currentBookingNote(live, null);
      expect(bookingNotePills(oneDay, formatDate, { startShown: true }).map((p) => p.key)).toEqual(['provider']);
      const multiDay = currentBookingNote({ ...live, end_date: '2026-12-21T00:00:00.000Z' }, null);
      const pills = bookingNotePills(multiDay, formatDate, { startShown: true });
      expect(pills.map((p) => p.key)).toEqual(['date', 'provider']);
      expect(pills[0].label).toBe('F(2026-12-19) – F(2026-12-21T00:00:00.000Z)');
    });

    it('tour «solo fecha» sin hora elegida (00:00 a 00:00): sin píldora de hora ni «00:00»', () => {
      const note = currentBookingNote(
        { ...live, end_date: '2026-12-21', start_time: '00:00', end_time: '00:00' },
        null,
      );
      const pills = bookingNotePills(note, formatDate);
      expect(pills.map((p) => p.key)).toEqual(['date', 'provider']);
      expect(pills.some((p) => p.label.includes('00:00'))).toBeFalse();
    });

    it('con hora de llegada o una hora real a medianoche, la píldora de hora sigue', () => {
      const arrival = currentBookingNote({ ...live, start_time: '08:00', end_time: '08:00' }, null);
      expect(bookingNotePills(arrival, formatDate).find((p) => p.key === 'time')?.label).toBe('08:00 – 08:00');
      const midnight = currentBookingNote({ ...live, start_time: '00:00', end_time: '02:00' }, null);
      expect(bookingNotePills(midnight, formatDate).find((p) => p.key === 'time')?.label).toBe('00:00 – 02:00');
    });
  });

  it('isTimelessBooking: 00:00 sin fin o con fin 00:00 es «sin hora»; cualquier otra hora no', () => {
    expect(isTimelessBooking('00:00', '00:00')).toBeTrue();
    expect(isTimelessBooking('00:00:00', null)).toBeTrue();
    expect(isTimelessBooking('00:00', '01:00')).toBeFalse();
    expect(isTimelessBooking('09:00', '09:00')).toBeFalse();
    expect(isTimelessBooking(null, null)).toBeFalse();
  });
});
