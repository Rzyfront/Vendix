import { readFileSync } from 'fs';
import { join } from 'path';
import {
  applyServicePriceFactor,
  dayLongServiceMinutes,
  derivePlanDurationDays,
  isDateOnlyBooking,
  isDayLongService,
  isGroupPackage,
  isMultiDayPlan,
  isMultiDayPlanSale,
  isPlanProduct,
  isPlanSale,
  planDaysOf,
  resolveServicePriceFactor,
  shouldDerivePlanDays,
} from './service-rules.util';
import { PACKAGE_DAYS_CASES, PLAN_DAYS_CHANGE_CASES, PLAN_SALE_CASES, PRICE_FACTOR_BASE, PRICE_FACTOR_CASES, SERVICE_RULE_CASES } from './service-rules.cases';

describe('service-rules (QUI-1090)', () => {
  describe.each(SERVICE_RULE_CASES)('$name', (c) => {
    it('decides days, date-only booking and package days', () => {
      expect(dayLongServiceMinutes(c.service)).toBe(c.dayLongMinutes);
      expect(isDayLongService(c.service)).toBe(c.dayLongMinutes != null);
      expect(isDateOnlyBooking(c.service)).toBe(c.dateOnly);
      expect(derivePlanDurationDays(c.service)).toBe(c.derivedPlanDays);
      expect(isGroupPackage(c.service)).toBe(c.groupPackage);
      expect(planDaysOf(c.service)).toBe(c.planDays);
      expect(isMultiDayPlan(c.service)).toBe(c.multiDay);
    });
  });

  describe.each(PRICE_FACTOR_CASES)('price factor: $name', (c) => {
    it('multiplies the net price', () => {
      expect(resolveServicePriceFactor(c.product, c.variant)).toBe(c.factor);
      expect(applyServicePriceFactor(PRICE_FACTOR_BASE, c.product, c.variant)).toBe(c.applied);
    });
  });
  describe.each(PLAN_SALE_CASES)('plan sale: $name', (c) => {
    it('decides plan / not plan per variant like the server', () => {
      expect(isPlanProduct(c.product)).toBe(c.planProduct);
      expect(isPlanSale(c.product, c.variant)).toBe(c.planSale);
      expect(isMultiDayPlanSale(c.product, c.variant)).toBe(c.multiDayWithVariant);
    });
  });
  describe.each(PLAN_DAYS_CHANGE_CASES)('plan days change: $name', (c) => {
    it('decides whether the package days are re-derived', () => {
      expect(shouldDerivePlanDays(c.edit, c.current)).toBe(c.derive);
    });
  });
  describe.each(PACKAGE_DAYS_CASES)('package days in any unit: $name', (c) => {
    it('derives the package days from the minutes, whatever the saved unit', () => {
      expect(derivePlanDurationDays(c.service)).toBe(c.days);
      expect(planDaysOf(c.service)).toBe(c.days);
    });
  });
});

/**
 * There is no runtime package shared by Nest and Angular. The frontend copy must be
 * byte-identical; otherwise a screen asks for a time the backend ignores (or rejects
 * a booking without one) and the POS shows a price the backend charges differently.
 */
describe('service-rules — frontend mirror', () => {
  const frontendDir = join(__dirname, '../../../../frontend/src/app/shared/utils');
  it.each(['service-rules.util.ts', 'service-rules.cases.ts'])('%s is identical', (file) => {
    expect(readFileSync(join(frontendDir, file), 'utf8')).toBe(readFileSync(join(__dirname, file), 'utf8'));
  });
});
