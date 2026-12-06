import { stationBookingCharge, stationPrepayCents } from './station-booking-charge.util';

describe('stationBookingCharge (QUI-1166)', () => {
  it('rental $400.000 + required deposit $200.000: pay at least $200.000 and at most $400.000', () => {
    expect(stationBookingCharge({ deposit_policy: 'required', deposit_amount: 200000, booking_prepay_mode: 'none' }, 400000)).toEqual({
      mode: 'rental',
      min_cents: 20_000_000,
      max_cents: 40_000_000,
    });
  });

  it('rental $0 + required deposit $300.000: the deposit is consumable and has no cap', () => {
    expect(stationBookingCharge({ deposit_policy: 'required', deposit_amount: 300000 }, 0)).toEqual({
      mode: 'consumable',
      min_cents: 30_000_000,
      max_cents: null,
    });
    expect(stationBookingCharge({ deposit_policy: 'required', deposit_amount: '300000.00' }, null).mode).toBe('consumable');
  });

  it('a deposit above the rental asks the whole rental, never more', () => {
    expect(stationBookingCharge({ deposit_policy: 'required', deposit_amount: 500000 }, 400000)).toEqual({
      mode: 'rental',
      min_cents: 40_000_000,
      max_cents: 40_000_000,
    });
  });

  it('"cobro para reservar" alone keeps its amount as the minimum (full or partial)', () => {
    expect(stationBookingCharge({ booking_prepay_mode: 'full' }, 400000)).toEqual({ mode: 'rental', min_cents: 40_000_000, max_cents: 40_000_000 });
    expect(stationBookingCharge({ booking_prepay_mode: 'partial', booking_prepay_percent: 30 }, 400000)).toEqual({
      mode: 'rental',
      min_cents: 12_000_000,
      max_cents: 40_000_000,
    });
  });

  it('with both rules the larger minimum wins', () => {
    const station = { deposit_policy: 'required', deposit_amount: 200000, booking_prepay_mode: 'partial', booking_prepay_amount: 100000 };
    expect(stationBookingCharge(station, 400000).min_cents).toBe(20_000_000);
    expect(stationBookingCharge({ ...station, booking_prepay_amount: 300000 }, 400000).min_cents).toBe(30_000_000);
  });

  it('no regression: a station without deposit nor prepay, an optional deposit, or no station asks nothing', () => {
    const none = { mode: 'none', min_cents: 0, max_cents: null };
    expect(stationBookingCharge({ deposit_policy: 'none', booking_prepay_mode: 'none' }, 400000)).toEqual(none);
    expect(stationBookingCharge({ deposit_policy: 'optional', deposit_amount: 200000 }, 400000)).toEqual(none);
    expect(stationBookingCharge({ deposit_policy: 'optional', deposit_amount: 200000 }, 0)).toEqual(none);
    expect(stationBookingCharge({ deposit_policy: 'required', deposit_amount: null }, 0)).toEqual(none);
    expect(stationBookingCharge(null, 400000)).toEqual(none);
  });

  it('stationPrepayCents keeps the "cobro para reservar" arithmetic', () => {
    expect(stationPrepayCents({ booking_prepay_mode: 'partial', booking_prepay_percent: 33.335 }, 100)).toBe(3334);
    expect(stationPrepayCents({ booking_prepay_mode: 'partial', booking_prepay_amount: 900 }, 500)).toBe(50000);
    expect(stationPrepayCents({ booking_prepay_mode: 'partial' }, 500)).toBe(0);
    expect(stationPrepayCents({ booking_prepay_mode: 'full' }, 0)).toBe(0);
  });
});
