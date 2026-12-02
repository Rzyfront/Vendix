import {
  groupPricePreview,
  isDayLongService,
  isPackageUnsaved,
  packageDaysFromMinutes,
  packageDaysToApply,
  perHourPriceFromTotal,
  perHourTotal,
  serviceDurationMinutes,
  serviceHours,
  tierPricePerPerson,
} from './service-config.util';

describe('service-config.util (QUI-1090)', () => {
  describe('per-hour price (F2)', () => {
    it('3 h at 50.000 per hour totals 150.000', () => {
      const hours = serviceHours(serviceDurationMinutes(3, 'hour'));
      expect(hours).toBe(3);
      expect(perHourTotal(50000, hours)).toBe(150000);
    });

    it('editing the total to 120.000 sets the price per hour to 40.000', () => {
      expect(perHourPriceFromTotal(120000, 3)).toBe(40000);
    });

    it('rounds to 2 decimals', () => {
      expect(perHourPriceFromTotal(100, 3)).toBe(33.33);
      expect(perHourTotal(33.333, 1.5)).toBe(50);
    });

    it('day units count 24 hours per day', () => {
      expect(serviceHours(serviceDurationMinutes(2, 'day'))).toBe(48);
    });

    it('returns null without duration or price', () => {
      expect(serviceHours(serviceDurationMinutes(null, 'hour'))).toBeNull();
      expect(perHourTotal(50000, null)).toBeNull();
      expect(perHourTotal('', 3)).toBeNull();
      expect(perHourPriceFromTotal(1000, null)).toBeNull();
    });
  });

  describe('package days (F3)', () => {
    it('derives ceil(minutes / 1440)', () => {
      expect(packageDaysFromMinutes(serviceDurationMinutes(2, 'day'), 'day')).toBe(2);
      expect(packageDaysFromMinutes(serviceDurationMinutes(30, 'hour'), 'hour')).toBe(2);
    });

    it('P1-3: a 60- or 90-minute package is not a 1-day plan (same rule as the backend)', () => {
      expect(packageDaysFromMinutes(serviceDurationMinutes(90, 'minute'), 'minute')).toBeNull();
      expect(packageDaysFromMinutes(serviceDurationMinutes(1, 'hour'), 'hour')).toBeNull();
    });

    it('P1-3: editing the name of a 60-min plan with 3 days keeps its days (nothing derived)', () => {
      const saved = { minutes: 60, unit: 'minute', pricingType: 'package' };
      expect(packageDaysToApply({ ...saved }, saved)).toBeNull();
    });

    it('P1-3: editing the name of a 2880-min plan (3 days / 2 nights) keeps its 3 days', () => {
      const saved = { minutes: 2880, unit: 'day', pricingType: 'package' };
      expect(packageDaysToApply({ ...saved }, saved)).toBeNull();
    });

    it('P1-3: changing the duration to 2 days derives 2; while loading nothing is derived', () => {
      const saved = { minutes: 4320, unit: 'day', pricingType: 'package' };
      expect(packageDaysToApply({ ...saved, minutes: 2880 }, saved)).toBe(2);
      expect(packageDaysToApply({ ...saved, minutes: 2880 }, null)).toBeNull();
    });

    it('P1-3: while creating the days follow a duration in days only', () => {
      expect(packageDaysToApply({ minutes: 2880, unit: 'day', pricingType: 'package' }, undefined)).toBe(2);
      expect(packageDaysToApply({ minutes: 60, unit: 'minute', pricingType: 'package' }, undefined)).toBeNull();
    });

    it('is null without service duration', () => {
      expect(packageDaysFromMinutes(serviceDurationMinutes(0, 'day'))).toBeNull();
    });
  });

  describe('day-long services (F8)', () => {
    it('detects day units and 24 h or more', () => {
      expect(isDayLongService(1440, 'day')).toBeTrue();
      expect(isDayLongService(1440, 'minute')).toBeTrue();
      expect(isDayLongService(180, 'hour')).toBeFalse();
    });
  });

  describe('group-size price (F5)', () => {
    const tiers = [
      { min_pax: 1, max_pax: 2, price: 400000 },
      { min_pax: 3, max_pax: 6, price: 900000 },
    ];

    it('price per person is tier price ÷ tier max', () => {
      expect(tierPricePerPerson(tiers[0])).toBe(200000);
      expect(tierPricePerPerson(tiers[1])).toBe(150000);
      expect(tierPricePerPerson({ min_pax: 1, max_pax: null, price: 10 })).toBeNull();
    });

    it('previews totals for 1, 2, 4 and the maximum', () => {
      const rows = groupPricePreview({ tiers, basePrice: 100, minPax: null, maxPax: 6 });
      expect(rows.map((r) => r.pax)).toEqual([1, 2, 4, 6]);
      expect(rows[0]).toEqual({ pax: 1, status: 'ok', total: 400000, perPerson: 400000, source: 'tier' });
      expect(rows[2]).toEqual({ pax: 4, status: 'ok', total: 900000, perPerson: 225000, source: 'tier' });
    });

    it('uses the base price when there are no tiers', () => {
      const rows = groupPricePreview({ tiers: [], basePrice: 300000, minPax: null, maxPax: null });
      expect(rows.map((r) => r.pax)).toEqual([1, 2, 4]);
      expect(rows[1]).toEqual({ pax: 2, status: 'ok', total: 300000, perPerson: 150000, source: 'base' });
    });

    it('flags groups outside the plan or without tier', () => {
      const rows = groupPricePreview({
        tiers: [{ min_pax: 2, max_pax: 3, price: 10 }],
        basePrice: 1,
        minPax: 2,
        maxPax: 3,
      });
      expect(rows.map((r) => [r.pax, r.status])).toEqual([
        [1, 'below_min'],
        [2, 'ok'],
        [3, 'ok'],
      ]);
      const gap = groupPricePreview({ tiers: [{ min_pax: 1, max_pax: 1, price: 5 }], basePrice: 1, minPax: null, maxPax: 4 });
      expect(gap.find((r) => r.pax === 2)?.status).toBe('no_tier');
    });

    it('r2-P3-1: without tiers and a base of 0 nothing is sold (no «total 0»)', () => {
      const rows = groupPricePreview({ tiers: [], basePrice: 0, minPax: null, maxPax: 2 });
      expect(rows.every((r) => r.status === 'no_tier')).toBeTrue();
    });
  });

  describe('unsaved package (F6)', () => {
    it('blocks when the form says package but the saved service does not', () => {
      expect(isPackageUnsaved('package', 'per_session')).toBeTrue();
      expect(isPackageUnsaved('package', null)).toBeTrue();
      expect(isPackageUnsaved('package', 'package')).toBeFalse();
      expect(isPackageUnsaved('per_hour', 'package')).toBeFalse();
    });
  });
});
