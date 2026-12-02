import {
  derivePlanDurationDays,
  dayLongServiceMinutes,
  findOverlappingTiers,
  isPlanProduct,
  planReturnDate,
  resolvePlanPrice,
} from './service-plan-pricing.util';

describe('service-plan-pricing.util (QUI-1060 modo Plan)', () => {
  const tiers = [
    { min_pax: 1, max_pax: 2, price: 1_200_000 },
    { min_pax: 3, max_pax: 4, price: 2_000_000 },
    { min_pax: 5, max_pax: 8, price: 3_500_000 },
  ];

  describe('isPlanProduct', () => {
    it('solo un servicio con precio tipo paquete y días es plan', () => {
      expect(isPlanProduct({ service_pricing_type: 'package', plan_duration_days: 3 })).toBe(true);
      expect(isPlanProduct({ service_pricing_type: 'package', plan_duration_days: null })).toBe(false);
      expect(isPlanProduct({ service_pricing_type: 'per_hour', plan_duration_days: 3 })).toBe(false);
      expect(isPlanProduct({ service_pricing_type: null, plan_duration_days: null })).toBe(false);
      expect(isPlanProduct(null)).toBe(false);
    });
  });

  describe('planReturnDate', () => {
    it('regreso = salida + días - 1', () => {
      expect(planReturnDate('2026-12-10', 3)).toBe('2026-12-12');
      expect(planReturnDate('2026-12-30', 4)).toBe('2027-01-02');
    });

    it('un plan de 1 día regresa el mismo día', () => {
      expect(planReturnDate('2026-12-10', 1)).toBe('2026-12-10');
    });
  });

  describe('findOverlappingTiers', () => {
    it('tramos contiguos no se solapan', () => {
      expect(findOverlappingTiers(tiers)).toBeNull();
    });

    it('detecta el par que se solapa aunque llegue desordenado', () => {
      expect(
        findOverlappingTiers([
          { min_pax: 5, max_pax: 8, price: 1 },
          { min_pax: 1, max_pax: 5, price: 1 },
        ]),
      ).toEqual([1, 0]);
    });
  });

  describe('resolvePlanPrice', () => {
    it('cobra el tramo que contiene el total de personas', () => {
      const result = resolvePlanPrice({ tiers, totalPax: 4 });
      expect(result).toEqual({ ok: true, price: 2_000_000, source: 'tier', tier: tiers[1] });
    });

    it('el precio de la salida reemplaza al tramo', () => {
      const result = resolvePlanPrice({ tiers, totalPax: 4, departureOverride: 1_800_000 });
      expect(result).toEqual({ ok: true, price: 1_800_000, source: 'departure_override', tier: null });
    });

    it('sin tramo que aplique responde no_tier', () => {
      expect(resolvePlanPrice({ tiers, totalPax: 9 })).toEqual({ ok: false, reason: 'no_tier' });
      // S5: tener precio base no tapa un tramo faltante cuando la tienda definió tramos.
      expect(resolvePlanPrice({ tiers, totalPax: 9, basePrice: 500_000 })).toEqual({ ok: false, reason: 'no_tier' });
    });

    it('QUI-1090 S5: sin tramos cobra el precio base; sin precio base sigue en no_tier', () => {
      expect(resolvePlanPrice({ tiers: [], totalPax: 2, basePrice: 500_000 })).toEqual({
        ok: true,
        price: 500_000,
        source: 'base',
        tier: null,
      });
      expect(resolvePlanPrice({ tiers: [], totalPax: 2 })).toEqual({ ok: false, reason: 'no_tier' });
      // P2-1: un base de 0 no vende el plan gratis.
      expect(resolvePlanPrice({ tiers: [], totalPax: 2, basePrice: 0 })).toEqual({ ok: false, reason: 'no_tier' });
      expect(resolvePlanPrice({ tiers: [], totalPax: 5, maxPax: 4, basePrice: 500_000 })).toEqual({
        ok: false,
        reason: 'above_max',
      });
    });

    it('respeta el mínimo y máximo del plan, también con override', () => {
      expect(resolvePlanPrice({ tiers, totalPax: 1, minPax: 2 })).toEqual({ ok: false, reason: 'below_min' });
      expect(
        resolvePlanPrice({ tiers, totalPax: 7, maxPax: 6, departureOverride: 100 }),
      ).toEqual({ ok: false, reason: 'above_max' });
    });

    it('un grupo vacío no tiene precio', () => {
      expect(resolvePlanPrice({ tiers, totalPax: 0 })).toEqual({ ok: false, reason: 'no_pax' });
    });
  });
});

describe('QUI-1090: reglas de servicios por días', () => {
  it('derivePlanDurationDays: ceil(minutos / 1440) solo para paquetes con duración en días', () => {
    expect(derivePlanDurationDays({ service_pricing_type: 'package', service_duration_minutes: 2880 })).toBe(2);
    expect(
      derivePlanDurationDays({ service_pricing_type: 'package', service_duration_minutes: 2880, service_duration_unit: 'day' }),
    ).toBe(2);
    // S8: un paquete de minutos u horas no se convierte en plan de 1 día.
    expect(derivePlanDurationDays({ service_pricing_type: 'package', service_duration_minutes: 60 })).toBeNull();
    expect(
      derivePlanDurationDays({ service_pricing_type: 'package', service_duration_minutes: 90, service_duration_unit: 'minute' }),
    ).toBeNull();
    expect(
      derivePlanDurationDays({ service_pricing_type: 'package', service_duration_minutes: 600, service_duration_unit: 'hour' }),
    ).toBeNull();
    expect(derivePlanDurationDays({ service_pricing_type: 'package', service_duration_minutes: 0 })).toBeNull();
    expect(derivePlanDurationDays({ service_pricing_type: 'per_hour', service_duration_minutes: 2880 })).toBeNull();
  });

  it('dayLongServiceMinutes: duración de un día o más, o los días de un paquete; null si dura horas', () => {
    expect(dayLongServiceMinutes({ service_duration_minutes: 2880 })).toBe(2880);
    expect(dayLongServiceMinutes({ service_pricing_type: 'package', service_duration_minutes: 60, plan_duration_days: 2 })).toBe(2880);
    // P2-2: un servicio que dejó de ser paquete no se reserva por días aunque conserve plan_duration_days.
    expect(dayLongServiceMinutes({ service_pricing_type: 'per_session', service_duration_minutes: 60, plan_duration_days: 2 })).toBeNull();
    expect(dayLongServiceMinutes({ service_duration_minutes: 60, plan_duration_days: null })).toBeNull();
    expect(dayLongServiceMinutes(null)).toBeNull();
  });
});
