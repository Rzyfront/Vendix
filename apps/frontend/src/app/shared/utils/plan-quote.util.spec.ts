import {
  isBookedPlan,
  isMultiDayBookedPlan,
  planBookingFields,
  planLineName,
  planNeedsBookingStep,
  planPaxError,
  planPaxLimits,
  planPaxRangeText,
  toPaxCount,
} from './plan-quote.util';

describe('plan-quote.util', () => {
  it('isBookedPlan: un paquete es plan solo si se agenda; el flag is_plan del servidor manda', () => {
    expect(isBookedPlan({ service_pricing_type: 'package', requires_booking: true })).toBe(true);
    expect(isBookedPlan({ service_pricing_type: 'package', requires_booking: false })).toBe(false);
    expect(isBookedPlan({ service_pricing_type: 'package' })).toBe(false);
    expect(isBookedPlan({ service_pricing_type: 'per_hour', requires_booking: true })).toBe(false);
    expect(isBookedPlan({ is_plan: true, service_pricing_type: null })).toBe(true);
    expect(isBookedPlan({ is_plan: false, service_pricing_type: 'package', requires_booking: true })).toBe(false);
    expect(isBookedPlan(null)).toBe(false);
    // r2 P2-1: misma regla que el servidor, una estación a tarifa propia no es plan.
    expect(
      isBookedPlan({ service_pricing_type: 'package', requires_booking: true, requires_station: true, rental_pricing_mode: 'station_rate' }),
    ).toBe(false);
    expect(
      isBookedPlan({ service_pricing_type: 'package', requires_booking: true, requires_station: true, rental_pricing_mode: 'fixed_price' }),
    ).toBe(true);
  });

  it('isBookedPlan: la variante elegida decide igual que el servidor (isPlanSale)', () => {
    const plan = { is_plan: true, service_pricing_type: 'package', requires_booking: true };
    expect(isBookedPlan(plan, { service_pricing_type: 'per_hour' })).toBe(false);
    expect(isBookedPlan(plan, { service_pricing_type: 'package' })).toBe(true);
    expect(isBookedPlan(plan, { service_pricing_type: null })).toBe(true);
    expect(isBookedPlan(plan, null)).toBe(true);
    // The server says «not a plan» (e.g. station_rate): a package variant never turns it into one.
    expect(isBookedPlan({ ...plan, is_plan: false }, { service_pricing_type: 'package' })).toBe(false);
    // Without the server flag, the shared rule decides with the variant too.
    expect(isBookedPlan({ service_pricing_type: 'package', requires_booking: true }, { service_pricing_type: 'per_session' })).toBe(false);
    expect(isBookedPlan({ service_pricing_type: 'per_hour', requires_booking: true }, { service_pricing_type: 'package' })).toBe(false);
  });

  it('isMultiDayBookedPlan: la regla multi-día del servidor (duración del producto) solo si es plan con esa variante', () => {
    const plan = { is_plan: true, service_pricing_type: 'package', requires_booking: true, service_duration_minutes: 2880, service_duration_unit: 'day' };
    expect(isMultiDayBookedPlan(plan)).toBe(true);
    expect(isMultiDayBookedPlan(plan, { service_pricing_type: 'per_hour' })).toBe(false);
    expect(isMultiDayBookedPlan(plan, { service_pricing_type: 'package' })).toBe(true);
    expect(isMultiDayBookedPlan({ ...plan, is_plan: false })).toBe(false);
    expect(isMultiDayBookedPlan({ ...plan, service_duration_minutes: 180, service_duration_unit: 'hour' })).toBe(false);
  });

  it('normaliza los límites del plan', () => {
    expect(planPaxLimits(null, null)).toEqual({ min: 1, max: null });
    expect(planPaxLimits(2, 10)).toEqual({ min: 2, max: 10 });
    expect(planPaxLimits(0, 0)).toEqual({ min: 1, max: null });
  });

  it('cuenta personas como entero no negativo', () => {
    expect(toPaxCount('4')).toBe(4);
    expect(toPaxCount(-2)).toBe(0);
    expect(toPaxCount('')).toBe(0);
    expect(toPaxCount(2.9)).toBe(2);
  });

  it('valida adultos, mínimo y máximo', () => {
    expect(planPaxError(0, 3, 2, 10)).toBe('Debe haber al menos 1 adulto.');
    expect(planPaxError(1, 0, 2, 10)).toBe('El plan requiere mínimo 2 personas.');
    expect(planPaxError(8, 3, 2, 10)).toBe('El plan admite máximo 10 personas.');
    expect(planPaxError(4, 0, 2, 10)).toBeNull();
    expect(planPaxError(1, 0, null, null)).toBeNull();
  });

  it('describe el rango de personas', () => {
    expect(planPaxRangeText(2, 10)).toBe('de 2 a 10 personas');
    expect(planPaxRangeText(1, 10)).toBe('hasta 10 personas');
    expect(planPaxRangeText(3, null)).toBe('mínimo 3 personas');
    expect(planPaxRangeText(4, 4)).toBe('4 personas');
    expect(planPaxRangeText(null, null)).toBe('');
  });

  it('nombra la línea como el servidor', () => {
    const fmt = (v: number) => `$${v}`;
    expect(planLineName('Plan', { priceMode: 'per_person', totalPax: 4, unitPrice: 850000 }, fmt)).toBe(
      'Plan (4 personas × $850000)',
    );
    expect(planLineName('Plan', { priceMode: 'per_group', totalPax: 1, unitPrice: 850000 }, fmt)).toBe(
      'Plan (paquete para 1 persona)',
    );
  });

  it('r5 P3-1: un paquete por horas común (group_sized false) conserva su nombre', () => {
    const fmt = (v: number) => String(v);
    expect(planLineName('Spa', { priceMode: 'per_group', totalPax: 1, unitPrice: 1, groupSized: false }, fmt)).toBe('Spa');
    expect(planLineName('Spa', { priceMode: 'per_group', totalPax: 2, unitPrice: 1, groupSized: true }, fmt)).toBe(
      'Spa (paquete para 2 personas)',
    );
  });

  it('conserva personas y evento de la selección guardada', () => {
    expect(planBookingFields({ pax_adults: 3, pax_children: 1, departure_id: 8, date: 'x' })).toEqual({
      pax_adults: 3,
      pax_children: 1,
      departure_id: 8,
    });
    expect(planBookingFields({ date: '2030-01-15' })).toEqual({});
    expect(planBookingFields(null)).toEqual({});
    expect(planBookingFields({ pax_adults: 2, departure_id: 0 })).toEqual({ pax_adults: 2 });
  });
});

describe('planNeedsBookingStep (PR #1510 r5 P1-2)', () => {
  const plan = { service_pricing_type: 'package', requires_booking: true };
  it('un plan sin personas necesita /book', () => {
    expect(planNeedsBookingStep(plan, null, undefined)).toBeTrue();
    expect(planNeedsBookingStep(plan, null, { departure_id: 3 })).toBeTrue();
  });
  it('un plan solo de eventos sin evento necesita /book; con evento y personas no', () => {
    const fixed = { ...plan, plan_departure_mode: 'fixed' };
    expect(planNeedsBookingStep(fixed, null, { pax_adults: 4 })).toBeTrue();
    expect(planNeedsBookingStep(fixed, null, { pax_adults: 4, departure_id: 3 })).toBeFalse();
  });
  it('un plan a fecha libre con personas está listo', () => {
    expect(planNeedsBookingStep(plan, null, { pax_adults: 4 })).toBeFalse();
  });
  it('un servicio normal o la variante por horas de un paquete no pasan por /book', () => {
    expect(planNeedsBookingStep({ service_pricing_type: 'per_hour', requires_booking: true }, null, undefined)).toBeFalse();
    expect(planNeedsBookingStep(plan, { service_pricing_type: 'per_hour' }, undefined)).toBeFalse();
  });
});
