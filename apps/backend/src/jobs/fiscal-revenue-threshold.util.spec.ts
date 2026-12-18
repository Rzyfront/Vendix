import {
  IVA_NON_RESPONSIBLE_UVT_CAP,
  MIN_PROJECTION_DAYS,
  bogotaYear,
  bogotaYearStart,
  evaluateRevenueOverUvt,
  projectAnnualRevenue,
  resolveUvtValue,
  revenueCapCop,
} from './fiscal-revenue-threshold.util';

describe('fiscal-revenue-threshold (QUI-1286)', () => {
  // 1 de marzo de 2026, 12:00 en Bogotá → 59,7 días desde el 1 de enero.
  const now = new Date('2026-03-01T17:00:00.000Z');
  const longAgo = new Date('2020-01-01T00:00:00.000Z');
  const cap2026 = 52374 * IVA_NON_RESPONSIBLE_UVT_CAP; // 183.309.000
  const cap2025 = 49799 * IVA_NON_RESPONSIBLE_UVT_CAP; // 174.296.500

  it('usa 3.500 UVT y los valores oficiales cuando la organización no registró UVT', () => {
    expect(resolveUvtValue(2026, null)).toBe(52374);
    expect(resolveUvtValue(2025, undefined)).toBe(49799);
    expect(resolveUvtValue(2026, 50000)).toBe(50000);
    expect(resolveUvtValue(2031, null)).toBeNull();
    expect(revenueCapCop(52374)).toBe(183_309_000);
    expect(revenueCapCop(null)).toBeNull();
  });

  it('calcula el año en hora de Bogotá', () => {
    expect(bogotaYearStart(2026).toISOString()).toBe('2026-01-01T05:00:00.000Z');
    expect(bogotaYear(new Date('2027-01-01T03:00:00.000Z'))).toBe(2026);
  });

  it('proyecta el promedio diario al año completo', () => {
    const projected = projectAnnualRevenue({
      revenueToDate: 20_000_000,
      observedFrom: longAgo,
      now,
    });
    // 20 M en ~59,5 días → ~122,7 M al año.
    expect(projected).toBeGreaterThan(120_000_000);
    expect(projected).toBeLessThan(125_000_000);
  });

  it('no proyecta con menos de 30 días observados (enero o tienda nueva)', () => {
    expect(
      projectAnnualRevenue({
        revenueToDate: 50_000_000,
        observedFrom: longAgo,
        now: new Date('2026-01-20T17:00:00.000Z'),
      }),
    ).toBeNull();
    expect(
      projectAnnualRevenue({
        revenueToDate: 50_000_000,
        observedFrom: new Date(now.getTime() - (MIN_PROJECTION_DAYS - 1) * 86_400_000),
        now,
      }),
    ).toBeNull();
  });

  it('20 M vendidos a 1 de marzo (≈123 M/año) no superan el tope de 183 M', () => {
    const result = evaluateRevenueOverUvt({
      now,
      currentYearRevenue: 20_000_000,
      previousYearRevenue: 90_000_000,
      observedFrom: longAgo,
      currentUvt: 52374,
      previousUvt: 49799,
    });
    expect(result.over).toBe(false);
    expect(result.currentCap).toBe(cap2026);
    expect(result.previousCap).toBe(cap2025);
  });

  it('40 M vendidos a 1 de marzo (≈245 M/año) sí superan el tope', () => {
    const result = evaluateRevenueOverUvt({
      now,
      currentYearRevenue: 40_000_000,
      previousYearRevenue: 0,
      observedFrom: longAgo,
      currentUvt: 52374,
      previousUvt: 49799,
    });
    expect(result.over).toBe(true);
    expect(result.projected).toBeGreaterThan(cap2026);
  });

  it('un año anterior completo sobre el tope basta (art. 437 par. 3: año anterior o en curso)', () => {
    const result = evaluateRevenueOverUvt({
      now,
      currentYearRevenue: 0,
      previousYearRevenue: 180_000_000,
      observedFrom: longAgo,
      currentUvt: 52374,
      previousUvt: 49799,
    });
    expect(result.over).toBe(true);
  });

  it('tienda nueva: proyecta desde su creación, no desde el 1 de enero', () => {
    // Creada el 15 de enero: 25 M en 45 días → ~203 M/año, supera el tope.
    // Desde el 1 de enero (60 días) daría ~153 M y no lo vería.
    const created = new Date('2026-01-15T17:00:00.000Z');
    const result = evaluateRevenueOverUvt({
      now,
      currentYearRevenue: 25_000_000,
      previousYearRevenue: 0,
      observedFrom: created,
      currentUvt: 52374,
      previousUvt: null,
    });
    expect(result.projected).toBeGreaterThan(cap2026);
    expect(result.over).toBe(true);
  });

  it('conservador: sin UVT conocida del año no marca obligación', () => {
    const result = evaluateRevenueOverUvt({
      now: new Date('2031-06-01T17:00:00.000Z'),
      currentYearRevenue: 900_000_000,
      previousYearRevenue: 0,
      observedFrom: longAgo,
      currentUvt: resolveUvtValue(2031, null),
      previousUvt: resolveUvtValue(2030, null),
    });
    expect(result.over).toBe(false);
  });

  it('lo ya vendido este año sobre el tope aplica aunque falten días para proyectar', () => {
    const result = evaluateRevenueOverUvt({
      now: new Date('2026-01-20T17:00:00.000Z'),
      currentYearRevenue: 190_000_000,
      previousYearRevenue: 0,
      observedFrom: longAgo,
      currentUvt: 52374,
      previousUvt: 49799,
    });
    expect(result.projected).toBeNull();
    expect(result.over).toBe(true);
  });
});
