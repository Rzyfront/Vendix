import {
  computePlanEndDate,
  planPriceFailureMessage,
  planPriceSummary,
  resolvePlanPackagePrice,
} from './plan-pricing.util';

describe('plan-pricing.util', () => {
  describe('computePlanEndDate', () => {
    it('1 day ends the next date (24 h from the entry)', () => {
      expect(computePlanEndDate('2027-03-10', 1)).toBe('2027-03-11');
    });

    it('2 days ends start + 2 (Ticket A: 10 -> 12, never the 13)', () => {
      expect(computePlanEndDate('2026-12-10', 2)).toBe('2026-12-12');
    });

    it('5 days rolls over the month', () => {
      expect(computePlanEndDate('2027-01-29', 5)).toBe('2027-02-03');
    });

    it('rolls over the year', () => {
      expect(computePlanEndDate('2026-12-30', 4)).toBe('2027-01-03');
    });

    it('handles leap day', () => {
      expect(computePlanEndDate('2028-02-28', 3)).toBe('2028-03-02');
    });
  });

  describe('resolvePlanPackagePrice', () => {
    it('per_group charges the base price once whatever the group size', () => {
      const r = resolvePlanPackagePrice({ adults: 3, children: 1, basePrice: 850000, priceMode: 'per_group' });
      expect(r).toEqual({
        ok: true,
        price: 850000,
        unitPrice: 850000,
        source: 'base',
        priceMode: 'per_group',
        totalPax: 4,
      });
    });

    it('per_person multiplies the base price by adults + children', () => {
      const r = resolvePlanPackagePrice({ adults: 3, children: 1, basePrice: '850000', priceMode: 'per_person' });
      expect(r).toEqual({
        ok: true,
        price: 3400000,
        unitPrice: 850000,
        source: 'base',
        priceMode: 'per_person',
        totalPax: 4,
      });
    });

    it('defaults to per_group when no mode is given', () => {
      const r = resolvePlanPackagePrice({ adults: 2, children: 0, basePrice: 1000 });
      expect(r.ok && r.priceMode).toBe('per_group');
    });

    it('departure override replaces the base price in both modes', () => {
      expect(
        resolvePlanPackagePrice({ adults: 2, children: 0, basePrice: 1000, departureOverride: 900, priceMode: 'per_group' }),
      ).toEqual({ ok: true, price: 900, unitPrice: 900, source: 'departure_override', priceMode: 'per_group', totalPax: 2 });
      expect(
        resolvePlanPackagePrice({ adults: 2, children: 1, basePrice: 1000, departureOverride: 900, priceMode: 'per_person' }),
      ).toEqual({ ok: true, price: 2700, unitPrice: 900, source: 'departure_override', priceMode: 'per_person', totalPax: 3 });
    });

    it('returns no_price without base price or override (never a tier reason)', () => {
      expect(resolvePlanPackagePrice({ adults: 2, children: 0, basePrice: null })).toEqual({ ok: false, reason: 'no_price' });
      expect(resolvePlanPackagePrice({ adults: 2, children: 0, basePrice: 0 })).toEqual({ ok: false, reason: 'no_price' });
    });

    it('QUI-1160: a departure explicitly priced at $0 books at $0 («Sin costo»)', () => {
      expect(resolvePlanPackagePrice({ adults: 2, children: 1, basePrice: 1000, departureOverride: 0, priceMode: 'per_person' })).toEqual({
        ok: true, price: 0, unitPrice: 0, source: 'departure_override', priceMode: 'per_person', totalPax: 3,
      });
      expect(resolvePlanPackagePrice({ adults: 2, children: 0, basePrice: 0, departureOverride: 0 })).toEqual({
        ok: true, price: 0, unitPrice: 0, source: 'departure_override', priceMode: 'per_group', totalPax: 2,
      });
    });

    it('QUI-1160: a negative override, or no override on a $0 base, still has no price', () => {
      expect(resolvePlanPackagePrice({ adults: 2, children: 0, basePrice: 1000, departureOverride: -1 })).toEqual({ ok: false, reason: 'no_price' });
      expect(resolvePlanPackagePrice({ adults: 2, children: 0, basePrice: 0, departureOverride: null })).toEqual({ ok: false, reason: 'no_price' });
    });

    it('returns below_min and above_max against the plan limits', () => {
      expect(resolvePlanPackagePrice({ adults: 1, children: 0, minPax: 2, basePrice: 1 })).toEqual({
        ok: false,
        reason: 'below_min',
      });
      expect(resolvePlanPackagePrice({ adults: 4, children: 2, maxPax: 5, basePrice: 1 })).toEqual({
        ok: false,
        reason: 'above_max',
      });
    });

    it('returns no_pax without adults', () => {
      expect(resolvePlanPackagePrice({ adults: 0, children: 2, basePrice: 1 })).toEqual({ ok: false, reason: 'no_pax' });
    });
  });

  describe('planPriceSummary', () => {
    const money = (v: number) => `$${v.toLocaleString('es-CO')}`;

    it('per person: «4 personas × $850.000 = $3.400.000»', () => {
      const r = resolvePlanPackagePrice({ adults: 4, children: 0, basePrice: 850000, priceMode: 'per_person' });
      expect(r.ok && planPriceSummary(r, money)).toBe('4 personas × $850.000 = $3.400.000');
    });

    it('per group: «Paquete para 4 personas: $850.000»', () => {
      const r = resolvePlanPackagePrice({ adults: 4, children: 0, basePrice: 850000, priceMode: 'per_group' });
      expect(r.ok && planPriceSummary(r, money)).toBe('Paquete para 4 personas: $850.000');
    });

    it('uses the singular for one person and the default formatter', () => {
      const r = resolvePlanPackagePrice({ adults: 1, children: 0, basePrice: 500, priceMode: 'per_person' });
      expect(r.ok && planPriceSummary(r)).toBe('1 persona × $500 = $500');
    });
  });

  describe('planPriceFailureMessage', () => {
    it('no_price never talks about tiers', () => {
      expect(planPriceFailureMessage('no_price', 4)).toBe('Este plan no tiene precio configurado.');
    });
  });
});
