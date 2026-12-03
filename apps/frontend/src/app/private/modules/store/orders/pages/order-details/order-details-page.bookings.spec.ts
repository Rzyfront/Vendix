import { OrderDetailsPageComponent } from './order-details-page.component';

/** S15: booking rows of the order detail (date @db.Date in UTC, people of a plan booking). */
describe('OrderDetailsPageComponent — reservas del pedido (S15)', () => {
  // Pure helpers: they do not read instance state, so the prototype is enough.
  const page = OrderDetailsPageComponent.prototype;

  it('formats the booking date in UTC so it never shifts a day', () => {
    // 2026-12-15 is a Tuesday; midnight UTC would be the 14th in Colombia (UTC-5).
    const text = page.formatBookingDate('2026-12-15T00:00:00.000Z');
    expect(text).toContain('15');
    expect(text).toContain('dic');
    expect(text).toContain('2026');
    expect(text).toMatch(/mar/i);
    expect(text).not.toContain('T00:00');
  });

  it('shows a dash when the date is missing', () => {
    expect(page.formatBookingDate(undefined)).toBe('—');
  });

  it('describes the group of a plan booking and nothing for a normal booking', () => {
    expect(page.bookingPaxLabel({ pax_adults: 4, pax_children: 2 })).toBe('4 adultos y 2 niños');
    expect(page.bookingPaxLabel({ pax_adults: 1, pax_children: 0 })).toBe('1 adulto');
    expect(page.bookingPaxLabel({})).toBe('');
  });
});
