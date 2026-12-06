import {
  groupPricePreview,
  initialPlanPriceMode,
  isDayLongService,
  isPackageUnsaved,
  durationInUnit,
  DURATION_INTEGER_MESSAGE,
  variantDurationError,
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

  describe('duration in its saved unit (QUI-1122)', () => {
    it('shows the stored minutes as a whole number in the saved unit', () => {
      expect(durationInUnit(1080000, 'day')).toEqual({ amount: 750, unit: 'day' });
      expect(durationInUnit(60, 'hour')).toEqual({ amount: 1, unit: 'hour' });
      expect(durationInUnit(1440, 'hour')).toEqual({ amount: 24, unit: 'hour' });
      expect(durationInUnit(90, 'minute')).toEqual({ amount: 90, unit: 'minute' });
    });

    it('legacy minutes that are not exact in their unit fall back to minutes', () => {
      expect(durationInUnit(90, 'hour')).toEqual({ amount: 90, unit: 'minute' });
      expect(durationInUnit(720, 'day')).toEqual({ amount: 720, unit: 'minute' });
    });

    it('no duration or an unknown unit', () => {
      expect(durationInUnit(null, 'hour')).toEqual({ amount: null, unit: 'minute' });
      expect(durationInUnit(0, 'day')).toEqual({ amount: null, unit: 'minute' });
      expect(durationInUnit(45, 'week')).toEqual({ amount: 45, unit: 'minute' });
      expect(durationInUnit(45, null)).toEqual({ amount: 45, unit: 'minute' });
    });
  });

  describe('variant duration (QUI-1122)', () => {
    it('empty means «Igual al servicio» and is valid', () => {
      expect(variantDurationError(null)).toBeNull();
      expect(variantDurationError(undefined)).toBeNull();
      expect(variantDurationError('')).toBeNull();
    });

    it('whole numbers of at least 1 are valid', () => {
      expect(variantDurationError(1)).toBeNull();
      expect(variantDurationError(750)).toBeNull();
      expect(variantDurationError('24')).toBeNull();
    });

    it('0, negatives and decimals are rejected with a clear message', () => {
      expect(variantDurationError(0)).toBe(DURATION_INTEGER_MESSAGE);
      expect(variantDurationError(-2)).toBe(DURATION_INTEGER_MESSAGE);
      expect(variantDurationError(1.5)).toBe(DURATION_INTEGER_MESSAGE);
      expect(DURATION_INTEGER_MESSAGE).toBe('La duración debe ser un número entero mayor que 0');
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

    it('without base price (or 0) nothing is sold', () => {
      const rows = groupPricePreview({ basePrice: 0, priceMode: 'per_person', minPax: null, maxPax: 2 });
      expect(rows.every((r) => r.status === 'no_price')).toBeTrue();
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
