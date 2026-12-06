import {
  derivePlanDurationDays,
  dayLongServiceMinutes,
  findOverlappingTiers,
  isMultiDayPlan,
  isPlanProduct,
  isPlanSale,
  planEndTime,
  planLineName,
  planShowsGroupSize,
  planUnitPriceOf,
  planReturnDate,
  planEndDate,
  resolvePlanPrice,
} from './service-plan-pricing.util';

describe('service-plan-pricing.util (QUI-1060 modo Plan)', () => {
  const tiers = [
    { min_pax: 1, max_pax: 2, price: 1_200_000 },
    { min_pax: 3, max_pax: 4, price: 2_000_000 },
    { min_pax: 5, max_pax: 8, price: 3_500_000 },
  ];

  describe('isPlanProduct', () => {
    it('todo paquete que se agenda es plan, en cualquier unidad de duración', () => {
      expect(isPlanProduct({ service_pricing_type: 'package', plan_duration_days: 3, requires_booking: true })).toBe(true);
      expect(isPlanProduct({ service_pricing_type: 'package', plan_duration_days: null, requires_booking: true })).toBe(true);
      expect(isPlanProduct({ service_pricing_type: 'per_hour', plan_duration_days: 3, requires_booking: true })).toBe(false);
      expect(isPlanProduct({ service_pricing_type: null, plan_duration_days: null, requires_booking: true })).toBe(false);
      expect(isPlanProduct(null)).toBe(false);
    });

    it('un paquete sin «Requiere reserva previa» no es plan', () => {
      expect(isPlanProduct({ service_pricing_type: 'package', plan_duration_days: 3, requires_booking: false })).toBe(false);
      expect(isPlanProduct({ service_pricing_type: 'package', plan_duration_days: 3 })).toBe(false);
    });
  });

  it('isPlanProduct: un paquete con estación a tarifa de la estación (station_rate) no es plan; a precio fijo sí (r2 P2-1)', () => {
    const pkg = { service_pricing_type: 'package', plan_duration_days: null, requires_booking: true };
    expect(isPlanProduct({ ...pkg, requires_station: true, rental_pricing_mode: 'station_rate' })).toBe(false);
    expect(isPlanSale({ ...pkg, requires_station: true, rental_pricing_mode: 'station_rate' })).toBe(false);
    expect(isPlanProduct({ ...pkg, requires_station: true, rental_pricing_mode: 'fixed_price' })).toBe(true);
    expect(isPlanProduct({ ...pkg, requires_station: false, rental_pricing_mode: 'station_rate' })).toBe(true);
  });

  describe('isPlanSale', () => {
    const pkg = { service_pricing_type: 'package', requires_booking: true };

    it('un paquete agendado sin variante, o con variante sin tipo propio, es plan', () => {
      expect(isPlanSale(pkg)).toBe(true);
      expect(isPlanSale(pkg, { service_pricing_type: null })).toBe(true);
      expect(isPlanSale(pkg, { service_pricing_type: 'package' })).toBe(true);
    });

    it('una variante por hora de un producto Paquete no entra al flujo de plan', () => {
      expect(isPlanSale(pkg, { service_pricing_type: 'per_hour' })).toBe(false);
    });

    it('un producto que no es plan nunca lo es por su variante', () => {
      expect(isPlanSale({ service_pricing_type: 'package', requires_booking: false }, { service_pricing_type: 'package' })).toBe(false);
    });
  });

  describe('planUnitPriceOf', () => {
    it('sin variante: precio de oferta del producto si está en oferta, si no el base', () => {
      expect(planUnitPriceOf({ base_price: '850000' })).toBe(850000);
      expect(planUnitPriceOf({ base_price: 850000, is_on_sale: true, sale_price: 700000 })).toBe(700000);
      expect(planUnitPriceOf({ base_price: 850000, is_on_sale: false, sale_price: 700000 })).toBe(850000);
    });

    it('con variante: manda el precio de la variante', () => {
      expect(planUnitPriceOf({ base_price: 0 }, { price_override: '1200000' })).toBe(1200000);
      expect(planUnitPriceOf({ base_price: 850000, is_on_sale: true, sale_price: 700000 }, { price_override: 1200000 })).toBe(1200000);
    });

    it('base 0 y sin variante con precio: 0 (el plan no se vende gratis)', () => {
      expect(planUnitPriceOf({ base_price: 0 }, { price_override: null })).toBe(0);
    });
  });

  describe('planEndTime', () => {
    it('suma la duración a la hora de inicio', () => {
      expect(planEndTime('09:00', 480)).toBe('17:00');
      expect(planEndTime('08:30', 90)).toBe('10:00');
    });

    it('pasa de medianoche', () => {
      expect(planEndTime('23:00', 120)).toBe('01:00');
    });

    it('sin inicio o sin duración no hay fin', () => {
      expect(planEndTime(null, 60)).toBeNull();
      expect(planEndTime('09:00', 0)).toBeNull();
      expect(planEndTime('09:00', null)).toBeNull();
    });
  });

  describe('isMultiDayPlan', () => {
    it('solo un paquete de uno o más días es de varios días', () => {
      expect(isMultiDayPlan({ service_pricing_type: 'package', service_duration_minutes: 2880, service_duration_unit: 'day' })).toBe(true);
      expect(isMultiDayPlan({ service_pricing_type: 'package', service_duration_minutes: 480, service_duration_unit: 'hour', plan_duration_days: 1 })).toBe(false);
      expect(isMultiDayPlan({ service_pricing_type: 'per_session', plan_duration_days: 3 })).toBe(false);
    });
  });

  describe('planEndDate (Ticket A: N días = N × 24 h)', () => {
    it('a 2-day package leaving the 10th ends the 12th (never the 13th)', () => {
      expect(planEndDate('2026-12-10', 2)).toBe('2026-12-12');
      expect(planEndDate('2026-12-10T00:00:00.000Z', 2)).toBe('2026-12-12');
    });
    it('1 day ends the next day; rolls the year', () => {
      expect(planEndDate('2026-12-10', 1)).toBe('2026-12-11');
      expect(planEndDate('2026-12-30', 4)).toBe('2027-01-03');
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
    it('per_group cobra el precio del paquete igual de N a M personas', () => {
      const base = { basePrice: 850_000, priceMode: 'per_group' as const, minPax: 2, maxPax: 10 };
      expect(resolvePlanPrice({ ...base, totalPax: 2 })).toEqual({
        ok: true, price: 850_000, unitPrice: 850_000, source: 'base', priceMode: 'per_group', totalPax: 2,
      });
      expect(resolvePlanPrice({ ...base, totalPax: 10 })).toMatchObject({ ok: true, price: 850_000 });
    });

    it('per_person multiplica por el total de personas (adultos + niños)', () => {
      expect(resolvePlanPrice({ basePrice: 850_000, priceMode: 'per_person', totalPax: 4 })).toEqual({
        ok: true, price: 3_400_000, unitPrice: 850_000, source: 'base', priceMode: 'per_person', totalPax: 4,
      });
    });

    it('sin modo cobra por paquete', () => {
      expect(resolvePlanPrice({ basePrice: 500_000, totalPax: 3 })).toMatchObject({ ok: true, price: 500_000, priceMode: 'per_group' });
    });

    it('el precio del evento reemplaza al base en ambos modos', () => {
      expect(resolvePlanPrice({ basePrice: 1, departureOverride: 900_000, priceMode: 'per_group', totalPax: 4 })).toMatchObject({
        ok: true, price: 900_000, unitPrice: 900_000, source: 'departure_override',
      });
      expect(resolvePlanPrice({ basePrice: 1, departureOverride: 900_000, priceMode: 'per_person', totalPax: 4 })).toMatchObject({
        ok: true, price: 3_600_000, source: 'departure_override',
      });
    });

    it('sin precio base (o en 0) responde no_price; nunca no_tier', () => {
      expect(resolvePlanPrice({ totalPax: 2 })).toEqual({ ok: false, reason: 'no_price' });
      expect(resolvePlanPrice({ totalPax: 2, basePrice: 0 })).toEqual({ ok: false, reason: 'no_price' });
    });

    it('r5 P3-3: un evento con precio especial negativo no vende el plan (no_price)', () => {
      expect(resolvePlanPrice({ totalPax: 2, basePrice: 500_000, departureOverride: -1, priceMode: 'per_person' })).toEqual({ ok: false, reason: 'no_price' });
    });

    it('QUI-1160: un evento con precio especial $0 explícito se reserva «Sin costo» en $0', () => {
      expect(resolvePlanPrice({ totalPax: 3, basePrice: 500_000, departureOverride: 0, priceMode: 'per_person' })).toEqual({
        ok: true, price: 0, unitPrice: 0, source: 'departure_override', priceMode: 'per_person', totalPax: 3,
      });
      // También en un plan con base 0: el evento es quien fija el $0.
      expect(resolvePlanPrice({ totalPax: 2, basePrice: 0, departureOverride: 0 })).toMatchObject({ ok: true, price: 0, source: 'departure_override' });
      // El grupo sigue validándose aunque el evento no cueste.
      expect(resolvePlanPrice({ totalPax: 1, minPax: 2, departureOverride: 0 })).toEqual({ ok: false, reason: 'below_min' });
    });

    it('QUI-1160: un evento sin precio especial en un plan con base 0 sigue sin precio (no_price)', () => {
      expect(resolvePlanPrice({ totalPax: 2, basePrice: 0, departureOverride: null })).toEqual({ ok: false, reason: 'no_price' });
    });

    it('respeta el mínimo y máximo del plan, también con override', () => {
      expect(resolvePlanPrice({ basePrice: 1, totalPax: 1, minPax: 2 })).toEqual({ ok: false, reason: 'below_min' });
      expect(resolvePlanPrice({ totalPax: 7, maxPax: 6, departureOverride: 100 })).toEqual({ ok: false, reason: 'above_max' });
    });

    it('un grupo vacío no tiene precio', () => {
      expect(resolvePlanPrice({ basePrice: 1, totalPax: 0 })).toEqual({ ok: false, reason: 'no_pax' });
    });
  });

  describe('planLineName', () => {
    it('por persona: «Plan (4 personas × $850.000)»', () => {
      expect(planLineName('Plan Cabo', { priceMode: 'per_person', totalPax: 4, unitPrice: 850_000 })).toBe('Plan Cabo (4 personas × $850.000)');
    });
    it('por paquete: «Plan (paquete para 4 personas)»', () => {
      expect(planLineName('Plan Cabo', { priceMode: 'per_group', totalPax: 4, unitPrice: 850_000 })).toBe('Plan Cabo (paquete para 4 personas)');
      expect(planLineName('Plan Cabo', { priceMode: 'per_group', totalPax: 1, unitPrice: 1 })).toBe('Plan Cabo (paquete para 1 persona)');
    });
    it('acepta un formateador de dinero propio', () => {
      expect(planLineName('P', { priceMode: 'per_person', totalPax: 2, unitPrice: 5 }, (v) => `COP ${v}`)).toBe('P (2 personas × COP 5)');
    });
    it('r5 P3-1: un paquete por horas común (sin mín/máx ni eventos) conserva su nombre', () => {
      expect(planLineName('Spa 2 horas', { priceMode: 'per_group', totalPax: 1, unitPrice: 1, groupSized: false })).toBe('Spa 2 horas');
      expect(planLineName('Spa 2 horas', { priceMode: 'per_group', totalPax: 4, unitPrice: 1, groupSized: true })).toBe('Spa 2 horas (paquete para 4 personas)');
      // Per person the people are the price: the suffix stays.
      expect(planLineName('Tour', { priceMode: 'per_person', totalPax: 2, unitPrice: 5, groupSized: false })).toBe('Tour (2 personas × $5)');
    });
  });

  describe('planShowsGroupSize (r5 P3-1)', () => {
    it('solo con mínimo/máximo de personas o con eventos', () => {
      expect(planShowsGroupSize({})).toBe(false);
      expect(planShowsGroupSize({ plan_departure_mode: 'on_demand' })).toBe(false);
      expect(planShowsGroupSize({ plan_min_pax: 2 })).toBe(true);
      expect(planShowsGroupSize({ plan_max_pax: 10 })).toBe(true);
      expect(planShowsGroupSize({ plan_departure_mode: 'fixed' })).toBe(true);
      expect(planShowsGroupSize({ plan_departure_mode: 'both' })).toBe(true);
      expect(planShowsGroupSize({}, 9)).toBe(true);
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
    // Un paquete con duración en horas ya no es de días aunque conserve plan_duration_days.
    expect(dayLongServiceMinutes({ service_pricing_type: 'package', service_duration_minutes: 60, plan_duration_days: 2 })).toBeNull();
    expect(dayLongServiceMinutes({ service_pricing_type: 'package', service_duration_minutes: null, plan_duration_days: 2 })).toBe(2880);
    // P2-2: un servicio que dejó de ser paquete no se reserva por días aunque conserve plan_duration_days.
    expect(dayLongServiceMinutes({ service_pricing_type: 'per_session', service_duration_minutes: 60, plan_duration_days: 2 })).toBeNull();
    expect(dayLongServiceMinutes({ service_duration_minutes: 60, plan_duration_days: null })).toBeNull();
    expect(dayLongServiceMinutes(null)).toBeNull();
  });
});
