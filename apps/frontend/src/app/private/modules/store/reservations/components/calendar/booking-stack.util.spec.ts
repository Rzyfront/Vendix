import { Booking } from '../../interfaces/reservation.interface';
import {
  BookingStackGroup,
  PlacedBookingGroup,
  bookingContactDifferences,
  bookingCustomerName,
  bookingCustomerPhone,
  bookingProviderName,
  groupBookingsBySpan,
  placeBookingGroups,
  placedOverflowPx,
  stackRequiredPx,
} from './booking-stack.util';
import { bookingDaySpan, bookingDurationMinutes } from './booking-day-span.util';
import { DEFAULT_CALENDAR_LAYOUT, fullyCoveredKeys } from './calendar-item-layout.util';

// QUI-971: helpers del calendario de reservas. Funciones puras, sin TestBed.
const DAY = '2026-11-17';

const booking = (overrides: Partial<Record<keyof Booking, unknown>> = {}): Booking =>
  ({
    id: 1,
    date: DAY,
    start_time: '08:00',
    end_time: '08:30',
    ...overrides,
  }) as unknown as Booking;

const minutes = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

// 24 h column of 1440 px: 1 px per minute, so px metrics read as minutes.
const COLUMN_PX = 1440;
const METRICS = { rowPx: 20, togglePx: 18, gapPx: 2, blockHeaderPx: 30 };
const pct = (min: number) => (min / COLUMN_PX) * 100;

function place(bookings: Booking[], day = DAY, visibleRows = 4): PlacedBookingGroup[] {
  const groups = groupBookingsBySpan(bookings, (b) => bookingDaySpan(b, day));
  return placeBookingGroups(groups, {
    columnPx: COLUMN_PX,
    metrics: METRICS,
    boxOf: (b) => {
      const span = bookingDaySpan(b, day);
      return { top: pct(minutes(span.start)), height: pct(minutes(span.end) - minutes(span.start)) };
    },
    durationOf: (b) => bookingDurationMinutes(b),
    visibleRows: (group) => Math.min(group.bookings.length, visibleRows),
    hasToggle: (group) => group.bookings.length > visibleRows,
  });
}

/** The placed groups as layout items, for the geometric "nothing hidden" check. */
const asItems = (placed: PlacedBookingGroup[]) =>
  placed.map((p) => ({ ...p, key: p.group.key, durationMinutes: 0, headerHeight: 0 }));

const groupOf = (placed: PlacedBookingGroup[], id: number) =>
  placed.find((p) => p.group.bookings.some((b) => b.id === id))!;

describe('booking-stack.util (QUI-971)', () => {
  describe('groupBookingsBySpan', () => {
    it('groups bookings with the same start AND end; other spans stay apart', () => {
      const groups = groupBookingsBySpan([
        booking({ id: 3, start_time: '09:00', end_time: '10:00' }),
        booking({ id: 1, start_time: '08:00', end_time: '08:30' }),
        booking({ id: 4, start_time: '08:00', end_time: '09:00' }),
        booking({ id: 2, start_time: '08:00', end_time: '08:30' }),
      ]);
      expect(groups.map((g) => g.key)).toEqual(['08:00-08:30', '08:00-09:00', '09:00-10:00']);
      expect(groups.map((g) => g.bookings.map((b) => b.id))).toEqual([[1, 2], [4], [3]]);
      expect(groups[0].startKey).toBe('08:00');
      expect(groups[0].endKey).toBe('08:30');
    });

    it('normalizes HH:mm:ss times to the same group', () => {
      const groups = groupBookingsBySpan([
        booking({ id: 1, start_time: '08:00', end_time: '08:30' }),
        booking({ id: 2, start_time: '08:00:00', end_time: '08:30:00' }),
      ]);
      expect(groups.length).toBe(1);
      expect(groups[0].bookings.map((b) => b.id)).toEqual([1, 2]);
    });

    it('groups by the span drawn on the day (overnight end day)', () => {
      const END_DAY = '2026-11-18';
      const groups = groupBookingsBySpan(
        [
          booking({ id: 1, date: DAY, end_date: END_DAY, start_time: '22:00', end_time: '02:00' }),
          booking({ id: 2, date: END_DAY, start_time: '08:00', end_time: '09:00' }),
        ],
        (b) => bookingDaySpan(b, END_DAY),
      );
      expect(groups.map((g) => g.key)).toEqual(['00:00-02:00', '08:00-09:00']);
    });

    it('returns [] for null/undefined input', () => {
      expect(groupBookingsBySpan(null)).toEqual([]);
      expect(groupBookingsBySpan(undefined)).toEqual([]);
    });
  });

  it('resolves customer name with Sin cliente fallback', () => {
    expect(bookingCustomerName(booking({ customer: { first_name: 'Ana', last_name: 'Ruiz' } }))).toBe(
      'Ana Ruiz',
    );
    expect(bookingCustomerName(booking({ customer: undefined }))).toBe('Sin cliente');
    expect(bookingCustomerName(booking({ customer: {} }))).toBe('Sin cliente');
    expect(bookingCustomerName(null)).toBe('Sin cliente');
  });

  it('shows the contact typed at a guest booking before the profile', () => {
    const typed = booking({
      customer: { first_name: 'Ana', last_name: 'Ruiz', email: 'ana@x.co' },
      contact_name: 'Otra Persona',
      contact_phone: '311 000 0000',
    });
    expect(bookingCustomerName(typed)).toBe('Otra Persona');
    expect(bookingCustomerPhone(typed)).toBe('311 000 0000');
    expect(bookingCustomerPhone(booking({ customer: { phone: '3001' } }))).toBe('3001');
    expect(bookingCustomerPhone(booking({ customer: {} }))).toBe('');
  });

  it('lists the profile data that differs from the typed contact', () => {
    expect(
      bookingContactDifferences(
        booking({
          customer: { first_name: 'Ana', last_name: 'Ruiz', email: 'ana@x.co' },
          contact_name: 'Otra Persona',
          contact_phone: '3110000000',
          contact_email: 'ANA@x.co',
        }),
      ),
    ).toEqual(['Nombre en la ficha: Ana Ruiz', 'Teléfono en la ficha: sin teléfono']);
    expect(
      bookingContactDifferences(
        booking({
          customer: { first_name: 'Ana', last_name: 'Ruiz', phone: '300 111 2233' },
          contact_name: ' ana  ruiz ',
          contact_phone: '3001112233',
        }),
      ),
    ).toEqual([]);
    expect(bookingContactDifferences(booking({ customer: { first_name: 'Ana' } }))).toEqual([]);
  });

  it('resolves provider name with empty fallback', () => {
    expect(bookingProviderName(booking({ provider: { display_name: 'Juan Perez' } }))).toBe('Juan Perez');
    expect(bookingProviderName(booking({ provider: { employee: { first_name: 'Juan' } } }))).toBe('Juan');
    expect(bookingProviderName(booking({ provider: undefined }))).toBe('');
    expect(bookingProviderName(null)).toBe('');
  });

  it('stackRequiredPx sums rows, gaps and the toggle', () => {
    // 4 rows (80) + 3 gaps (6) + gap before toggle (2) + toggle (18)
    expect(stackRequiredPx(4, true, METRICS)).toBe(106);
    expect(stackRequiredPx(3, false, METRICS)).toBe(64);
    expect(stackRequiredPx(0, false, METRICS)).toBe(0);
  });

  describe('placeBookingGroups', () => {
    it('una reserva de 2 días con cortas encima: la larga abajo, las cortas a su hora', () => {
      const long = booking({ id: 1, date: '2026-11-16', end_date: '2026-11-18', start_time: '10:00', end_time: '10:00' });
      const morning = booking({ id: 2, start_time: '09:00', end_time: '10:00' });
      const afternoon = booking({ id: 3, start_time: '15:00', end_time: '15:30' });
      const placed = place([long, morning, afternoon]);

      const longBox = groupOf(placed, 1);
      expect(longBox.top).toBe(0);
      expect(longBox.height).toBe(100);
      expect(longBox.layer).toBe(1);
      expect(longBox.left).toBe(0);
      for (const id of [2, 3]) {
        const box = groupOf(placed, id);
        expect(box.layer).toBeGreaterThan(longBox.layer);
        expect(box.left).toBeGreaterThan(0);
      }
      expect(groupOf(placed, 2).top).toBe(pct(9 * 60));
      expect(groupOf(placed, 3).top).toBe(pct(15 * 60));
      expect(fullyCoveredKeys(asItems(placed))).toEqual([]);
    });

    it('on the start day of the 2-day booking a short one at its start leaves its text readable', () => {
      const long = booking({ id: 1, date: DAY, end_date: '2026-11-18', start_time: '10:00', end_time: '10:00' });
      const sameStart = booking({ id: 2, start_time: '10:00', end_time: '10:30' });
      const placed = place([long, sameStart]);

      expect(groupOf(placed, 1).top).toBe(pct(10 * 60));
      expect(groupOf(placed, 2).left).toBe(DEFAULT_CALENDAR_LAYOUT.headerIndentPercent);
      expect(fullyCoveredKeys(asItems(placed))).toEqual([]);
    });

    it('P1: 3 a las 9:00 + 9:15 + 9:30 — cada una a su hora, ninguna tapada', () => {
      const placed = place([
        booking({ id: 1, start_time: '09:00', end_time: '10:00' }),
        booking({ id: 2, start_time: '09:00', end_time: '10:00' }),
        booking({ id: 3, start_time: '09:00', end_time: '10:00' }),
        booking({ id: 4, start_time: '09:15', end_time: '10:15' }),
        booking({ id: 5, start_time: '09:30', end_time: '10:30' }),
      ]);
      const stack = groupOf(placed, 1);
      const at0915 = groupOf(placed, 4);
      const at0930 = groupOf(placed, 5);

      expect(stack.group.bookings.map((b) => b.id)).toEqual([1, 2, 3]);
      expect(stack.top).toBe(pct(9 * 60));
      // The stack's 3 rows (64 px) need more than its 60 min: it grows, it is not moved.
      expect(stack.height).toBe(pct(64));
      expect(at0915.top).toBe(pct(9 * 60 + 15));
      expect(at0930.top).toBe(pct(9 * 60 + 30));
      expect(at0915.top).not.toBe(at0930.top);
      expect(at0915.left).toBeGreaterThan(stack.left);
      expect(at0930.left).toBeGreaterThan(at0915.left);
      expect(fullyCoveredKeys(asItems(placed))).toEqual([]);
    });

    it('cruces parciales: la más corta queda encima y todas se ven', () => {
      const placed = place([
        booking({ id: 1, start_time: '09:00', end_time: '11:00' }),
        booking({ id: 2, start_time: '10:00', end_time: '10:30' }),
        booking({ id: 3, start_time: '10:15', end_time: '12:00' }),
      ]);
      expect(placed.map((p) => p.group.bookings[0].id)).toEqual([1, 3, 2]); // bottom to top
      expect(placed.map((p) => p.top)).toEqual([pct(540), pct(615), pct(600)]);
      expect(fullyCoveredKeys(asItems(placed))).toEqual([]);
    });

    it('nocturna: el tramo de madrugada queda abajo de una cita corta que la cruza', () => {
      const END_DAY = '2026-11-18';
      const overnight = booking({ id: 1, date: DAY, end_date: END_DAY, start_time: '22:00', end_time: '02:00' });
      const short = booking({ id: 2, date: END_DAY, start_time: '01:00', end_time: '01:30' });
      const placed = place([overnight, short], END_DAY);

      expect(groupOf(placed, 1).top).toBe(0);
      expect(groupOf(placed, 1).height).toBe(pct(120));
      expect(groupOf(placed, 2).layer).toBeGreaterThan(groupOf(placed, 1).layer);
      expect(groupOf(placed, 2).left).toBeGreaterThan(0);
      expect(fullyCoveredKeys(asItems(placed))).toEqual([]);
    });

    // QUI-971 r5 P1-1: en la última franja nada se esconde en un scroll
    // interno; el apilado sigue por debajo y la grilla crece lo que sobra.
    for (const [count, rows, toggle] of [
      [4, 4, false],
      [5, 4, true],
    ] as const) {
      it(`última franja con ${count} citas: el apilado no se recorta y la grilla crece`, () => {
        const late = Array.from({ length: count }, (_, i) =>
          booking({ id: i + 1, start_time: '23:30', end_time: '00:00' }),
        );
        const placed = place(late);
        const [stack] = placed;
        const neededPx = stackRequiredPx(rows, toggle, METRICS);

        expect(stack.top).toBe(pct(23 * 60 + 30));
        expect(stack.height).toBe(pct(neededPx));
        expect(stack.top + stack.height).toBeGreaterThan(100);
        expect(placedOverflowPx(placed, COLUMN_PX)).toBe(Math.ceil(neededPx - 30));
      });
    }

    it('placedOverflowPx is 0 when every box fits in the column', () => {
      const placed = place([booking({ id: 1, start_time: '10:00', end_time: '11:00' })]);
      expect(placedOverflowPx(placed, COLUMN_PX)).toBe(0);
      expect(placedOverflowPx([], COLUMN_PX)).toBe(0);
    });

    it('keeps time geometry and full width when nothing overlaps', () => {
      const placed = place([
        booking({ id: 1, start_time: '10:00', end_time: '10:30' }),
        booking({ id: 2, start_time: '11:00', end_time: '12:00' }),
      ]);
      // Output is in paint order (longest at the bottom), so look up by id.
      expect([1, 2].map((id) => groupOf(placed, id)).map((p) => [p.top, p.height, p.left, p.width])).toEqual([
        [pct(600), pct(30), 0, 100],
        [pct(660), pct(60), 0, 100],
      ]);
    });

    it('a stack box is as tall as its visible rows plus the "+N más" toggle', () => {
      const five = Array.from({ length: 5 }, (_, i) =>
        booking({ id: i + 1, start_time: '10:00', end_time: '10:30' }),
      );
      const collapsed = place(five);
      const expanded = place(five, DAY, 5);
      expect(collapsed[0].height).toBe(pct(stackRequiredPx(4, true, METRICS)));
      expect(expanded[0].height).toBe(pct(stackRequiredPx(5, false, METRICS)));
      const group: BookingStackGroup = collapsed[0].group;
      expect(group.bookings.length).toBe(5);
    });
  });
});
