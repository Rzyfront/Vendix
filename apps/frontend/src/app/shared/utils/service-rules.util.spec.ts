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

/** Same case table as the backend spec (QUI-1090 parity); the backend checks the copies are identical. */
describe('service-rules (QUI-1090)', () => {
  for (const c of SERVICE_RULE_CASES) {
    it(`${c.name}: days, date-only booking and package days`, () => {
      expect(dayLongServiceMinutes(c.service)).toBe(c.dayLongMinutes);
      expect(isDayLongService(c.service)).toBe(c.dayLongMinutes != null);
      expect(isDateOnlyBooking(c.service)).toBe(c.dateOnly);
      expect(derivePlanDurationDays(c.service)).toBe(c.derivedPlanDays);
      expect(isGroupPackage(c.service)).toBe(c.groupPackage);
      expect(planDaysOf(c.service)).toBe(c.planDays);
      expect(isMultiDayPlan(c.service)).toBe(c.multiDay);
    });
  }

  for (const c of PLAN_SALE_CASES) {
    it(`plan sale: ${c.name}`, () => {
      expect(isPlanProduct(c.product)).toBe(c.planProduct);
      expect(isPlanSale(c.product, c.variant)).toBe(c.planSale);
      expect(isMultiDayPlanSale(c.product, c.variant)).toBe(c.multiDayWithVariant);
    });
  }

  for (const c of PRICE_FACTOR_CASES) {
    it(`price factor: ${c.name}`, () => {
      expect(resolveServicePriceFactor(c.product, c.variant)).toBe(c.factor);
      expect(applyServicePriceFactor(PRICE_FACTOR_BASE, c.product, c.variant)).toBe(c.applied);
    });
  }
  for (const c of PLAN_DAYS_CHANGE_CASES) {
    it(`plan days change: ${c.name}`, () => {
      expect(shouldDerivePlanDays(c.edit, c.current)).toBe(c.derive);
    });
  }
  for (const c of PACKAGE_DAYS_CASES) {
    it(`package days in any unit: ${c.name}`, () => {
      expect(derivePlanDurationDays(c.service)).toBe(c.days);
      expect(planDaysOf(c.service)).toBe(c.days);
    });
  }
});
