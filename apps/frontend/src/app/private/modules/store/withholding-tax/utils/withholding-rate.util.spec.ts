import { formatRatePercent } from './withholding-rate.util';

describe('formatRatePercent (RQ5.4 ReteICA precision)', () => {
  it('keeps three decimals: 0.00414 -> 0,414%', () => {
    expect(formatRatePercent(0.00414)).toBe('0,414%');
  });

  it('does not add useless zeros', () => {
    expect(formatRatePercent(0.025)).toBe('2,5%');
    expect(formatRatePercent('0.11')).toBe('11%');
  });

  it('treats empty values as 0%', () => {
    expect(formatRatePercent(null)).toBe('0%');
  });
});
