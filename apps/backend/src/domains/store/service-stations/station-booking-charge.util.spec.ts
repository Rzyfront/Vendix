import {
  depositCoveredValueCents,
  stationBookingCharge,
  stationDepositMinimumCents,
  stationDepositTerms,
  stationPrepayCents,
} from './station-booking-charge.util';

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

describe('stationDepositMinimumCents (paquete estaciones: anticipo mínimo)', () => {
  it('fixed (default) keeps the configured amount, whatever the base', () => {
    expect(stationDepositMinimumCents({ deposit_amount: 100000 }, 500000)).toBe(10_000_000);
    expect(stationDepositMinimumCents({ deposit_amount: 100000, deposit_amount_mode: 'fixed', deposit_percent: 50 }, 500000)).toBe(10_000_000);
  });

  it('percent takes that share of the base, half-up', () => {
    expect(stationDepositMinimumCents({ deposit_amount_mode: 'percent', deposit_percent: 30, deposit_amount: null }, 333333)).toBe(10_000_000 - 10);
  });

  it('percent never goes below the fixed floor', () => {
    expect(stationDepositMinimumCents({ deposit_amount_mode: 'percent', deposit_percent: 10, deposit_amount: 50000 }, 100000)).toBe(5_000_000);
  });

  it('a booking with a percent deposit asks that share of the quote as its minimum', () => {
    expect(stationBookingCharge({ deposit_policy: 'required', deposit_amount_mode: 'percent', deposit_percent: 50 }, 400000)).toEqual({
      mode: 'rental',
      min_cents: 20_000_000,
      max_cents: 40_000_000,
    });
  });
});

describe('QUI-1283: datos para explicar el anticipo', () => {
  it('stationDepositTerms exposes the leftover and the consumption flag only, with the session defaults', () => {
    const station = { leftover_policy: 'minimum_spend', accumulates_consumption: false, deposit_exhausted_policy: 'recharge' };
    expect(stationDepositTerms(station)).toEqual({ leftover_policy: 'minimum_spend', accumulates_consumption: false });
    expect(stationDepositTerms(null)).toEqual({ leftover_policy: 'refund_or_credit', accumulates_consumption: true });
  });

  it('with minimum spend the rental never counts as paid by the deposit', () => {
    const base = { leftover_policy: 'minimum_spend', rental_on_own_order: false };
    expect(depositCoveredValueCents({ ...base, product_cents: 0, product_is_rental: false, rental_cents: 10000 })).toBe(0);
    expect(depositCoveredValueCents({ ...base, product_cents: 8000, product_is_rental: true, rental_cents: 0 })).toBe(0);
    expect(depositCoveredValueCents({ ...base, product_cents: 8000, product_is_rental: false, rental_cents: 10000 })).toBe(8000);
  });

  it('with a refundable leftover the rental counts unless it is charged on its own order', () => {
    const base = { leftover_policy: 'refund_or_credit', product_cents: 8000, product_is_rental: false, rental_cents: 10000 };
    expect(depositCoveredValueCents({ ...base, rental_on_own_order: false })).toBe(18000);
    expect(depositCoveredValueCents({ ...base, rental_on_own_order: true })).toBe(8000);
  });
});
