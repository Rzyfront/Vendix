import {
  bookingCustomerName,
  bookingProviderName,
  groupBookingsByStart,
  layoutGroupColumn,
  stackRequiredPx,
} from './booking-stack.util';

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
        { top: 10, height: 5 },
        { top: 15, height: 5 },
        { top: 40, height: 10 },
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
      expect(boxes[0]).toEqual({ top: 10, height: 12 });
      expect(boxes[1].top).toBe(22.5);
      expect(boxes[1].height).toBe(5);
      expect(boxes[1].top).toBeGreaterThanOrEqual(boxes[0].top + boxes[0].height);
    });

    it('cascades so an expanded stack never gets covered (spec 3)', () => {
      const boxes = layoutGroupColumn([
        { top: 10, height: 5, requiredHeight: 30 },
        { top: 15, height: 5, requiredHeight: 12 },
        { top: 20, height: 5, requiredHeight: 0 },
      ]);
      expect(boxes).toEqual([
        { top: 10, height: 30 },
        { top: 40, height: 12 },
        { top: 52, height: 5 },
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
  });
});
