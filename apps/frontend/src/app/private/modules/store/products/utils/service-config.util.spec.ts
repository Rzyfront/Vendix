import {
  convertDurationAmount,
  groupPricePreview,
  initialPlanPriceMode,
  isDayLongService,
  isPackageUnsaved,
  packageDurationInDays,
  perHourPriceFromTotal,
  perHourTotal,
  serviceDurationMinutes,
  serviceHours,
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

  describe('unit conversion (S10)', () => {
    it('3 hours to minutes is 180', () => {
      expect(convertDurationAmount(3, 'hour', 'minute')).toEqual({ amount: 180, unit: 'minute' });
    });

    it('2 days to hours is 48 and back', () => {
      expect(convertDurationAmount(2, 'day', 'hour')).toEqual({ amount: 48, unit: 'hour' });
      expect(convertDurationAmount(48, 'hour', 'day')).toEqual({ amount: 2, unit: 'day' });
    });

    it('90 minutes to hours is 1.5', () => {
      expect(convertDurationAmount(90, 'minute', 'hour')).toEqual({ amount: 1.5, unit: 'hour' });
    });

    it('falls back to minutes when the value is not exact in the new unit', () => {
      expect(convertDurationAmount(20, 'minute', 'hour')).toEqual({ amount: 20, unit: 'minute' });
      expect(convertDurationAmount(7, 'minute', 'day')).toEqual({ amount: 7, unit: 'minute' });
    });

    it('keeps an empty amount as is', () => {
      expect(convertDurationAmount(null, 'hour', 'minute')).toEqual({ amount: null, unit: 'minute' });
      expect(convertDurationAmount('', 'hour', 'day')).toEqual({ amount: null, unit: 'day' });
    });
  });

  describe('package in exact days (#1510 P3-2)', () => {
    it('48 hours and 2880 minutes of a package become 2 days', () => {
      expect(packageDurationInDays(48, 'hour', 'package')).toEqual({ amount: 2, unit: 'day' });
      expect(packageDurationInDays(2880, 'minute', 'package')).toEqual({ amount: 2, unit: 'day' });
      expect(packageDurationInDays(24, 'hour', 'package')).toEqual({ amount: 1, unit: 'day' });
    });

    it('36 hours, an empty duration, a day unit or a non-package stay as typed', () => {
      expect(packageDurationInDays(36, 'hour', 'package')).toBeNull();
      expect(packageDurationInDays(null, 'hour', 'package')).toBeNull();
      expect(packageDurationInDays(2, 'day', 'package')).toBeNull();
      expect(packageDurationInDays(48, 'hour', 'per_session')).toBeNull();
    });
  });

  describe('day-long services (F8)', () => {
    it('detects day units and 24 h or more', () => {
      expect(isDayLongService(1440, 'day')).toBeTrue();
      expect(isDayLongService(1440, 'minute')).toBeTrue();
      expect(isDayLongService(180, 'hour')).toBeFalse();
    });
  });

  describe('group price preview (no tiers)', () => {
    it('per_person: base x people for 1, 2, 4 and the maximum', () => {
      const rows = groupPricePreview({ basePrice: 100000, priceMode: 'per_person', minPax: null, maxPax: 6 });
      expect(rows.map((r) => r.pax)).toEqual([1, 2, 4, 6]);
      expect(rows[2]).toEqual({ pax: 4, status: 'ok', total: 400000, perPerson: 100000 });
    });

    it('per_group: the base once whatever the group size', () => {
      const rows = groupPricePreview({ basePrice: 300000, priceMode: 'per_group', minPax: null, maxPax: null });
      expect(rows.map((r) => r.pax)).toEqual([1, 2, 4]);
      expect(rows[1]).toEqual({ pax: 2, status: 'ok', total: 300000, perPerson: 150000 });
    });

    it('flags groups outside the plan limits', () => {
      const rows = groupPricePreview({ basePrice: 10, priceMode: 'per_group', minPax: 2, maxPax: 3 });
      expect(rows.map((r) => [r.pax, r.status])).toEqual([
        [1, 'below_min'],
        [2, 'ok'],
        [3, 'ok'],
      ]);
    });

    it('without base price nothing is sold', () => {
      const rows = groupPricePreview({ basePrice: null, priceMode: 'per_person', minPax: null, maxPax: 2 });
      expect(rows.every((r) => r.status === 'no_price')).toBeTrue();
      const empty = groupPricePreview({ basePrice: '', priceMode: 'per_group', minPax: null, maxPax: 2 });
      expect(empty.every((r) => r.status === 'no_price')).toBeTrue();
    });

    it('QUI-1160: an explicit $0 base is a «Sin costo» plan: every group pays 0', () => {
      const rows = groupPricePreview({ basePrice: 0, priceMode: 'per_person', minPax: null, maxPax: 2 });
      expect(rows).toEqual([
        { pax: 1, status: 'ok', total: 0, perPerson: 0 },
        { pax: 2, status: 'ok', total: 0, perPerson: 0 },
      ]);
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

  describe('QUI-1163 — a new package charges per person', () => {
    it('a new product starts per person', () => {
      expect(initialPlanPriceMode()).toBe('per_person');
      expect(initialPlanPriceMode(null)).toBe('per_person');
    });

    it('a saved package keeps its mode, also «por paquete»', () => {
      expect(initialPlanPriceMode({ service_pricing_type: 'package', plan_price_mode: 'per_group' })).toBe('per_group');
      expect(initialPlanPriceMode({ service_pricing_type: 'package', plan_price_mode: 'per_person' })).toBe('per_person');
    });

    it('a saved package without a stored mode reads as «por paquete», the column default', () => {
      expect(initialPlanPriceMode({ service_pricing_type: 'package', plan_price_mode: null })).toBe('per_group');
    });

    it('a service that is not a package yet starts per person if it becomes one', () => {
      expect(initialPlanPriceMode({ service_pricing_type: 'per_session', plan_price_mode: 'per_group' })).toBe('per_person');
      expect(initialPlanPriceMode({ service_pricing_type: null, plan_price_mode: 'per_group' })).toBe('per_person');
    });
  });
});
