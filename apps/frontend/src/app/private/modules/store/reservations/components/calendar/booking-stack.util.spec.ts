import {
  bookingCustomerName,
  bookingProviderName,
  groupBookingsByStart,
  layoutGroupColumn,
  placeGroups,
  stackRequiredPx,
} from './booking-stack.util';
import { bookingDaySpan } from './booking-day-span.util';

// QUI-971: same-hour stacking helpers. Pure functions — no TestBed.
describe('booking-stack.util (QUI-971)', () => {
  const booking = (overrides: any = {}) => ({
    id: 1,
    start_time: '08:00',
    end_time: '08:30',
    ...overrides,
  });

  it('groups bookings sharing the same start time, sorted by start', () => {
    const groups = groupBookingsByStart([
      booking({ id: 3, start_time: '09:00' }),
      booking({ id: 1, start_time: '08:00' }),
      booking({ id: 2, start_time: '08:00' }),
    ]);
    expect(groups.map((g) => g.startKey)).toEqual(['08:00', '09:00']);
    expect(groups[0].bookings.map((b) => b.id)).toEqual([1, 2]);
    expect(groups[1].bookings.map((b) => b.id)).toEqual([3]);
  });

  it('normalizes HH:mm:ss starts to the same group', () => {
    const groups = groupBookingsByStart([
      booking({ id: 1, start_time: '08:00' }),
      booking({ id: 2, start_time: '08:00:00' }),
    ]);
    expect(groups.length).toBe(1);
    expect(groups[0].bookings.map((b) => b.id)).toEqual([1, 2]);
  });

  it('groups by the start drawn on the day when given (overnight end day)', () => {
    const DAY = '2026-11-18';
    const groups = groupBookingsByStart(
      [
        booking({ id: 1, date: '2026-11-17', end_date: DAY, start_time: '22:00', end_time: '02:00' }),
        booking({ id: 2, date: DAY, start_time: '08:00', end_time: '09:00' }),
      ] as any,
      (b) => bookingDaySpan(b as any, DAY).start,
    );
    expect(groups.map((g) => g.startKey)).toEqual(['00:00', '08:00']);
    expect(groups[0].bookings.map((b) => b.id)).toEqual([1]);
  });

  it('returns [] for null/undefined input', () => {
    expect(groupBookingsByStart(null)).toEqual([]);
    expect(groupBookingsByStart(undefined)).toEqual([]);
  });

  it('resolves customer name with Sin cliente fallback', () => {
    expect(
      bookingCustomerName(booking({ customer: { first_name: 'Ana', last_name: 'Ruiz' } })),
    ).toBe('Ana Ruiz');
    expect(bookingCustomerName(booking({ customer: undefined }))).toBe('Sin cliente');
    expect(bookingCustomerName(booking({ customer: {} }))).toBe('Sin cliente');
    expect(bookingCustomerName(null)).toBe('Sin cliente');
  });

  it('resolves provider name with empty fallback', () => {
    expect(
      bookingProviderName(booking({ provider: { display_name: 'Juan Perez' } })),
    ).toBe('Juan Perez');
    expect(
      bookingProviderName(booking({ provider: { employee: { first_name: 'Juan' } } })),
    ).toBe('Juan');
    expect(bookingProviderName(booking({ provider: undefined }))).toBe('');
    expect(bookingProviderName(null)).toBe('');
  });

  describe('stackRequiredPx', () => {
    const metrics = { rowPx: 20, togglePx: 18, gapPx: 2 };

    it('sums rows, gaps and the toggle', () => {
      // 4 rows (80) + 3 gaps (6) + gap before toggle (2) + toggle (18)
      expect(stackRequiredPx(4, true, metrics)).toBe(106);
      expect(stackRequiredPx(3, false, metrics)).toBe(64);
      expect(stackRequiredPx(0, false, metrics)).toBe(0);
    });
  });

  describe('layoutGroupColumn', () => {
    it('keeps time-based geometry when groups do not overlap (spec 2)', () => {
      const boxes = layoutGroupColumn(
        [
          { top: 10, height: 5, requiredHeight: 0 },
          { top: 15, height: 5, requiredHeight: 0 },
          { top: 40, height: 10, requiredHeight: 8 },
        ],
        0.5,
      );
      expect(boxes).toEqual([
        { top: 10, height: 5, displaced: false },
        { top: 15, height: 5, displaced: false },
        { top: 40, height: 10, displaced: false },
      ]);
    });

    it('pushes a later booking below a stack taller than its duration (spec 1)', () => {
      // 3 bookings at 10:00 (30 min = 5%) need 12% of rows + "+N más";
      // the 10:30 booking (top 15%) used to paint over the third row.
      const boxes = layoutGroupColumn(
        [
          { top: 10, height: 5, requiredHeight: 12 },
          { top: 15, height: 5, requiredHeight: 0 },
        ],
        0.5,
      );
      expect(boxes[0]).toEqual({ top: 10, height: 12, displaced: false });
      expect(boxes[1]).toEqual({ top: 22.5, height: 5, displaced: true });
      expect(boxes[1].top).toBeGreaterThanOrEqual(boxes[0].top + boxes[0].height);
    });

    it('cascades so an expanded stack never gets covered (spec 3)', () => {
      const boxes = layoutGroupColumn([
        { top: 10, height: 5, requiredHeight: 30 },
        { top: 15, height: 5, requiredHeight: 12 },
        { top: 20, height: 5, requiredHeight: 0 },
      ]);
      expect(boxes).toEqual([
        { top: 10, height: 30, displaced: false },
        { top: 40, height: 12, displaced: true },
        { top: 52, height: 5, displaced: true },
      ]);
    });

    it('does not move back-to-back groups that only touch', () => {
      const boxes = layoutGroupColumn(
        [
          { top: 10, height: 5 + 1e-9, requiredHeight: 0 },
          { top: 15, height: 5, requiredHeight: 0 },
        ],
        0.5,
      );
      expect(boxes[1].top).toBe(15);
    });

    it('never moves a single booking that only overlaps by duration (P1-1)', () => {
      // Range 07:00–19:00 (720 min): A 09:00–13:00, B 10:00–10:30.
      const a = { top: (120 / 720) * 100, height: (240 / 720) * 100, requiredHeight: 0 };
      const b = { top: (180 / 720) * 100, height: (30 / 720) * 100, requiredHeight: 0 };
      const boxes = layoutGroupColumn([a, b], 0.5);
      expect(boxes[0]).toEqual({ top: a.top, height: a.height, displaced: false });
      expect(boxes[1]).toEqual({ top: b.top, height: b.height, displaced: false });
    });

    it('does not let a long single push a stack, nor the stack push past its content', () => {
      // A 09:00–13:00 single, then 3 at 10:00 (+N más), then 10:30 single.
      const boxes = layoutGroupColumn(
        [
          { top: 10, height: 40, requiredHeight: 0 },
          { top: 20, height: 5, requiredHeight: 12 },
          { top: 25, height: 5, requiredHeight: 0 },
        ],
        0.5,
      );
      expect(boxes[0]).toEqual({ top: 10, height: 40, displaced: false });
      expect(boxes[1]).toEqual({ top: 20, height: 12, displaced: false });
      expect(boxes[2]).toEqual({ top: 32.5, height: 5, displaced: true });
    });

    it('a stack whose rows fit its duration does not drag a later booking', () => {
      // 2 citas a las 09:00 (1 h) con filas que caben en su bloque, y una a las
      // 09:30: las filas terminan antes, así que la de 09:30 no se mueve.
      // Apilado de 09:00–10:00 cuyo contenido (filas) mide menos que su bloque:
      // el fondo de las filas queda por encima de la cita de 09:30.
      const boxes = layoutGroupColumn(
        [
          { top: 10, height: 20, requiredHeight: 6 },
          { top: 18, height: 5, requiredHeight: 0 },
        ],
        0.5,
      );
      expect(boxes[0]).toEqual({ top: 10, height: 20, displaced: false });
      expect(boxes[1]).toEqual({ top: 18, height: 5, displaced: false });
    });

    it('a displaced single booking does not drag every later booking (P1-A r2)', () => {
      // Día 07:00–19:00 (720 min), en porcentaje:
      // 3 a las 09:00 (40 min) que necesitan el doble de alto para sus filas,
      // A 09:30–13:30 (240 min) empujada justo debajo del apilado,
      // B 10:00–10:30 (30 min) que NO debe irse al final de A.
      const pct = (min: number) => (min / 720) * 100;
      const boxes = layoutGroupColumn(
        [
          { top: pct(120), height: pct(40), requiredHeight: pct(80) },
          { top: pct(150), height: pct(240), requiredHeight: 0 },
          { top: pct(180), height: pct(30), requiredHeight: 0 },
        ],
        0.5,
      );
      const stackBottom = pct(120) + pct(80);
      expect(boxes[0].height).toBeCloseTo(pct(80), 4);
      // A baja justo debajo del apilado…
      expect(boxes[1].top).toBeCloseTo(stackBottom + 0.5, 4);
      expect(boxes[1].displaced).toBeTrue();
      // …y B queda debajo del apilado, nunca al final de A (que es lo que pasaba
      // cuando el grupo desplazado propagaba toda su duración).
      expect(boxes[2].top).toBeCloseTo(stackBottom + 0.5, 4);
      expect(boxes[2].top).toBeLessThan(boxes[1].top + boxes[1].height);
    });

    it('lays out by computed top, whatever the input order (P1-2)', () => {
      // Overnight tail drawn 00:00–02:00 listed AFTER an 08:00 booking.
      const boxes = layoutGroupColumn([
        { top: 33, height: 4, requiredHeight: 0 },
        { top: 0, height: 8, requiredHeight: 0 },
      ]);
      expect(boxes).toEqual([
        { top: 33, height: 4, displaced: false },
        { top: 0, height: 8, displaced: false },
      ]);
    });

    it('keeps other bookings in place next to a full-day multi-day segment (P1-2)', () => {
      const boxes = layoutGroupColumn([
        { top: 20, height: 5, requiredHeight: 0 },
        { top: 0, height: 100, requiredHeight: 0 },
        { top: 50, height: 5, requiredHeight: 0 },
      ]);
      expect(boxes).toEqual([
        { top: 20, height: 5, displaced: false },
        { top: 0, height: 100, displaced: false },
        { top: 50, height: 5, displaced: false },
      ]);
    });

    it('keeps a booking pushed by a late stack inside the column (P2-1)', () => {
      // Range 07:00–24:00 (1020 min): 5 at 23:00 (+1 más) and one at 23:30.
      const slot = (30 / 1020) * 100;
      const boxes = layoutGroupColumn(
        [
          { top: (960 / 1020) * 100, height: slot, requiredHeight: 6 },
          { top: (990 / 1020) * 100, height: slot, requiredHeight: 0 },
        ],
        0.1,
      );
      for (const box of boxes) {
        expect(box.top).toBeGreaterThanOrEqual(0);
        expect(box.top + box.height).toBeLessThanOrEqual(100 + 1e-9);
      }
      expect(boxes[0].top + boxes[0].height).toBeCloseTo(100, 6);
      expect(boxes[1].top + boxes[1].height).toBeCloseTo(100, 6);
    });

    it('caps a stack taller than the column at 100%', () => {
      const [box] = layoutGroupColumn([{ top: 90, height: 5, requiredHeight: 140 }]);
      expect(box).toEqual({ top: 0, height: 100, displaced: false });
    });
  });

  describe('placeGroups', () => {
    const metrics = { rowPx: 20, togglePx: 18, gapPx: 2 };
    // Column of 1000px; 1 minute = 0.1% for easy numbers (range 1000 min).
    const boxOf = (b: any) => {
      const [sh, sm] = String(b.start_time).split(':').map(Number);
      const [eh, em] = String(b.end_time).split(':').map(Number);
      const s = sh * 60 + sm - 420;
      return { top: s / 10, height: (eh * 60 + em - 420 - s) / 10 };
    };
    const place = (bookings: any[]) =>
      placeGroups(groupBookingsByStart(bookings), {
        columnPx: 1000,
        metrics,
        boxOf,
        visibleRows: (g) => Math.min(g.bookings.length, 4),
        hasToggle: (g) => g.bookings.length > 4,
      });

    it('pushes the 10:30 booking below a 10:00 stack with "+N más" (ticket case)', () => {
      const placed = place([
        booking({ id: 1, start_time: '10:00', end_time: '10:30' }),
        booking({ id: 2, start_time: '10:00', end_time: '10:30' }),
        booking({ id: 3, start_time: '10:00', end_time: '10:30' }),
        booking({ id: 4, start_time: '10:00', end_time: '10:30' }),
        booking({ id: 5, start_time: '10:00', end_time: '10:30' }),
        booking({ id: 6, start_time: '10:30', end_time: '11:00' }),
      ]);
      const [stack, late] = placed;
      // 4 rows (80) + 3 gaps (6) + gap (2) + toggle (18) = 106px = 10.6%.
      expect(stack.group.startKey).toBe('10:00');
      expect(stack.height).toBeCloseTo(10.6, 6);
      expect(late.top).toBeCloseTo(stack.top + stack.height + 0.2, 6);
      expect(late.displaced).toBeTrue();
    });

    it('leaves A 09:00–13:00 and B 10:00–10:30 at their own hours (P1-1)', () => {
      const placed = place([
        booking({ id: 1, start_time: '09:00', end_time: '13:00' }),
        booking({ id: 2, start_time: '10:00', end_time: '10:30' }),
      ]);
      expect(placed.map((p) => [p.group.startKey, p.top, p.displaced])).toEqual([
        ['09:00', 12, false],
        ['10:00', 18, false],
      ]);
    });

    it('returns [] when there are no groups', () => {
      expect(place([])).toEqual([]);
    });
  });
});
