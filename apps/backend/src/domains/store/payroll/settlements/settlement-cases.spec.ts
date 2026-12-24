import { COLOMBIAN_PAYROLL_DEFAULTS_2026 } from '../calculation/colombian-rules';
import { SettlementCalculationService } from './settlement-calculation.service';
import { monthsBefore, SalaryPeriod } from './settlement-salary-base';

/**
 * QUI-1126 — banco de casos de la liquidación definitiva.
 *
 * Cada resultado se calculó a mano (la operación está en el comentario) y se
 * contrastó con las calculadoras públicas de Softland y Gerencie.com. Datos
 * inventados. Cifras legales 2026: SMMLV 1.750.905 y auxilio 249.095.
 * Días en calendario comercial 30/360, contando ambas fechas.
 */
describe('Liquidación definitiva — banco de casos (QUI-1126)', () => {
  const service = new SettlementCalculationService();
  const SMMLV = 1_750_905;
  const date = (value: string) => new Date(value);

  const settle = (
    hire: string,
    end: string,
    base_salary: number,
    extra: Partial<
      Parameters<SettlementCalculationService['calculateSettlement']>[0]
    > = {},
  ) =>
    service.calculateSettlement({
      base_salary,
      hire_date: date(hire),
      termination_date: date(end),
      termination_reason: 'voluntary_resignation',
      contract_type: 'indefinite',
      // Las reglas guardadas siguen con las cifras de 2025: la liquidación
      // debe usar las legales de 2026.
      rules: COLOMBIAN_PAYROLL_DEFAULTS_2026,
      ...extra,
    });

  /** Los avisos por datos, sin el de la prima que sale en junio y diciembre. */
  const dataWarnings = (calc: ReturnType<typeof settle>) =>
    calc.detail.warnings.filter(
      (warning) => !warning.startsWith('La prima de este semestre'),
    );

  const month = (
    year: number,
    index: number,
    base_salary: number,
    extra: Partial<SalaryPeriod> = {},
  ): SalaryPeriod => ({
    start: new Date(Date.UTC(year, index, 1)),
    end: new Date(Date.UTC(year, index + 1, 0)),
    base_salary,
    overtime: 0,
    commissions: 0,
    ...extra,
  });
  const months = (from: number, to: number, base_salary: number, extra = {}) =>
    Array.from({ length: to - from + 1 }, (_, i) =>
      month(2026, from - 1 + i, base_salary, extra),
    );

  it('1. salario mínimo con auxilio, renuncia: la base es 2.000.000', () => {
    const calc = settle('2026-01-01', '2026-06-30', SMMLV);
    expect(calc.severance).toBe(1_000_000); // 2.000.000 × 180 ÷ 360
    expect(calc.severance_interest).toBe(60_000); // 1.000.000 × 12 % × 180 ÷ 360
    expect(calc.bonus).toBe(1_000_000);
    expect(calc.vacation).toBe(437_726.25); // sin auxilio: 1.750.905 × 180 ÷ 720
    expect(calc.indemnification).toBe(0);
    expect(calc.net_settlement).toBe(2_497_726.25);
  });

  it('2. más de dos salarios mínimos: sin auxilio', () => {
    const calc = settle('2026-01-01', '2026-09-30', 5_000_000);
    expect(calc.severance).toBe(3_750_000); // 5.000.000 × 270 ÷ 360
    expect(calc.severance_interest).toBe(337_500); // × 12 % × 270 ÷ 360
    expect(calc.bonus).toBe(1_250_000); // semestre: 90 días
    expect(calc.vacation).toBe(1_875_000); // × 270 ÷ 720
  });

  it('3. salario integral: sin cesantías, intereses ni prima; sí vacaciones e indemnización', () => {
    const calc = settle('2024-07-01', '2026-06-30', 25_000_000, {
      salary_type: 'integral',
      termination_reason: 'without_just_cause',
      pending_salary_days: 10,
    });
    expect([calc.severance, calc.severance_interest, calc.bonus]).toEqual([
      0, 0, 0,
    ]);
    expect(calc.vacation).toBe(25_000_000); // 720 días = 30 días hábiles
    expect(calc.indemnification).toBe(29_166_666.67); // 20 + 15 = 35 días
    expect(calc.pending_salary).toBe(8_333_333.33);
    // Aportes sobre el 70 %: 5.833.333,33 × 4 %
    expect(calc.health_deduction).toBe(233_333.33);
    expect(calc.pension_deduction).toBe(233_333.33);
  });

  it('4. salario variable: promedia las comisiones', () => {
    const calc = settle('2026-01-01', '2026-06-30', 2_000_000, {
      termination_reason: 'without_just_cause',
      salary_history: months(1, 6, 2_000_000).map((period, i) => ({
        ...period,
        commissions: [300_000, 900_000, 600_000, 600_000, 500_000, 700_000][i],
      })),
    });
    // Promedio 2.600.000 + auxilio 249.095 = 2.849.095
    expect(calc.severance).toBe(1_424_547.5);
    expect(calc.severance_interest).toBe(85_472.85);
    expect(calc.bonus).toBe(1_424_547.5);
    expect(calc.vacation).toBe(650_000); // 2.600.000 × 180 ÷ 720
    expect(calc.indemnification).toBe(2_600_000); // 30 días
  });

  it('4b. las horas extras entran a cesantías, prima e indemnización, no a vacaciones', () => {
    const calc = settle('2026-01-01', '2026-06-30', 2_000_000, {
      termination_reason: 'without_just_cause',
      salary_history: months(1, 6, 2_000_000, { overtime: 600_000 }),
    });
    expect(calc.severance).toBe(1_424_547.5);
    expect(calc.vacation).toBe(500_000); // 2.000.000 × 180 ÷ 720
    expect(calc.indemnification).toBe(2_600_000);
  });

  it('5. menos de un año, despido sin justa causa: 30 días completos', () => {
    const calc = settle('2026-03-16', '2026-08-15', 3_000_000, {
      termination_reason: 'without_just_cause',
    });
    expect(calc.days_worked).toBe(150);
    expect(calc.severance).toBe(1_353_789.58); // 3.249.095 × 150 ÷ 360
    expect(calc.severance_interest).toBe(67_689.48);
    expect(calc.bonus).toBe(406_136.88); // 45 días desde el 1 de julio
    expect(calc.vacation).toBe(625_000);
    expect(calc.indemnification).toBe(3_000_000);
  });

  it('6. varios años con fracción: la fracción se paga en proporción', () => {
    const calc = settle('2022-04-01', '2026-06-30', 3_000_000, {
      termination_reason: 'without_just_cause',
    });
    expect(calc.days_worked).toBe(1530); // 4 años y 3 meses
    // 30 + 20 × 3,25 = 95 días × 100.000 (antes: 110 días = 11.000.000)
    expect(calc.indemnification).toBe(9_500_000);
    expect(calc.vacation).toBe(6_375_000); // 63,75 días
  });

  it('7. vacaciones ya disfrutadas: solo paga los días pendientes', () => {
    const calc = settle('2022-04-01', '2026-06-30', 3_000_000, {
      vacation_days_taken: 45,
    });
    expect(calc.vacation).toBe(1_875_000); // 63,75 − 45 = 18,75 días
    expect(calc.detail.vacation_days_pending).toBe(18.75);
  });

  it('8. término fijo sin justa causa: paga el tiempo que faltaba', () => {
    const calc = settle('2026-01-15', '2026-07-31', 2_500_000, {
      contract_type: 'fixed_term',
      contract_end_date: date('2026-12-31'),
      termination_reason: 'without_just_cause',
    });
    expect(calc.severance).toBe(1_496_729.5); // 2.749.095 × 196 ÷ 360
    expect(calc.severance_interest).toBe(97_786.33);
    expect(calc.bonus).toBe(229_091.25); // 30 días
    expect(calc.vacation).toBe(680_555.56);
    // Agosto a diciembre = 150 días, sin contar el día del retiro
    expect(calc.indemnification).toBe(12_500_000);
  });

  it('9. término fijo que vence en su fecha: sin indemnización', () => {
    const calc = settle('2026-01-01', '2026-12-31', 2_500_000, {
      contract_type: 'fixed_term',
      contract_end_date: date('2026-12-31'),
      termination_reason: 'contract_expiry',
    });
    expect(calc.indemnification).toBe(0);
    expect(calc.severance).toBe(2_749_095); // año completo
    expect(calc.severance_interest).toBe(329_891.4);
  });

  it('10. despido con justa causa: prestaciones completas, sin indemnización', () => {
    const calc = settle('2022-04-01', '2026-06-30', 3_000_000, {
      termination_reason: 'just_cause',
    });
    expect(calc.indemnification).toBe(0);
    expect(calc.severance).toBe(1_624_547.5);
    expect(calc.bonus).toBe(1_624_547.5);
  });

  it('11. año bisiesto: febrero completo cuenta 30 días', () => {
    const calc = settle('2024-02-29', '2026-02-28', 3_000_000);
    expect(calc.days_worked).toBe(721);
    expect(calc.vacation).toBe(3_004_166.67);
    expect(calc.severance).toBe(541_515.83); // 3.249.095 × 60 ÷ 360

    const leap = settle('2028-01-01', '2028-02-29', 5_000_000);
    expect(leap.days_worked).toBe(60);
  });

  it('12. aumento en los últimos tres meses: promedia cesantías y prima', () => {
    const calc = settle('2025-01-01', '2026-09-30', 2_600_000, {
      salary_history: [
        ...Array.from({ length: 12 }, (_, i) => month(2025, i, 1_800_000)),
        ...months(1, 7, 2_000_000),
        ...months(8, 8, 2_600_000), // septiembre aún sin nómina
      ],
    });
    // (7 × 2.000.000 + 2 × 2.600.000) ÷ 9 = 2.133.333,33 + 249.095
    expect(calc.severance).toBe(1_786_821.25);
    expect(calc.severance_interest).toBe(160_813.91);
    // (2.000.000 + 2 × 2.600.000) ÷ 3 = 2.400.000 + 249.095, 90 días
    expect(calc.bonus).toBe(662_273.75);
    expect(calc.vacation).toBe(2_275_000); // último salario
  });

  it('13. aumento de hace más de tres meses: cesantías con el último salario', () => {
    const calc = settle('2025-01-01', '2026-09-30', 2_600_000, {
      salary_history: [...months(1, 3, 2_000_000), ...months(4, 9, 2_600_000)],
    });
    expect(calc.severance).toBe(2_136_821.25); // 2.849.095 × 270 ÷ 360
    expect(calc.detail.severance_base).toBe(2_849_095);
  });

  // El aumento cumple tres meses completos el día del retiro: no se promedia.
  it.each([
    ['30-abr', '2026-04-30', 2, 4, 949_698.33], // 2.849.095 × 120 ÷ 360
    ['30-jun', '2026-06-30', 4, 6, 1_424_547.5], // × 180 ÷ 360
    ['30-nov', '2026-11-30', 9, 11, 2_611_670.42], // × 330 ÷ 360
  ])(
    '13a. retiro el %s con un aumento de tres meses exactos: último salario',
    (_name, end, raise, last, severance) => {
      const calc = settle('2025-01-01', end, 2_600_000, {
        salary_history: [
          ...months(1, raise - 1, 2_000_000),
          ...months(raise, last, 2_600_000),
        ],
      });
      expect(calc.detail.severance_base).toBe(2_849_095);
      expect(calc.severance).toBe(severance);
    },
  );

  it('13a. un aumento un mes más reciente sí se promedia', () => {
    const calc = settle('2025-01-01', '2026-06-30', 2_600_000, {
      salary_history: [...months(1, 4, 2_000_000), ...months(5, 6, 2_600_000)],
    });
    // (4 × 2.000.000 + 2 × 2.600.000) ÷ 6 = 2.200.000 + 249.095
    expect(calc.detail.severance_base).toBe(2_449_095);
  });

  it.each([
    ['2026-02-28', 3, '2025-12-01'],
    ['2028-02-29', 3, '2027-12-01'],
    ['2028-02-28', 3, '2027-11-29'], // bisiesto: aún no es fin de mes
    ['2026-01-30', 3, '2025-11-01'], // el día 30 cierra el mes comercial
    ['2026-05-31', 3, '2026-03-01'],
    ['2026-09-30', 3, '2026-07-01'],
    ['2026-06-15', 3, '2026-03-16'],
    ['2026-02-28', 12, '2025-03-01'],
    ['2026-06-30', 12, '2025-07-01'],
  ])(
    '13a. los últimos meses hasta el %s (%i) empiezan el %s',
    (end, n, start) => {
      expect(monthsBefore(date(end), n).toISOString().slice(0, 10)).toBe(start);
    },
  );

  it('13b. el aumento de enero no rebaja la liquidación del año nuevo', () => {
    const calc = settle('2025-01-01', '2026-01-31', SMMLV, {
      salary_history: [
        month(2025, 10, 1_423_500),
        month(2025, 11, 1_423_500),
        month(2026, 0, SMMLV),
      ],
    });
    expect(calc.detail.severance_base).toBe(2_000_000);
    expect(calc.detail.bonus_base).toBe(2_000_000);
  });

  it('14. tope del auxilio: dos salarios mínimos exactos sí, un peso más no', () => {
    expect(settle('2026-01-01', '2026-06-30', 2 * SMMLV).severance).toBe(
      1_875_452.5,
    );
    expect(settle('2026-01-01', '2026-06-30', 2 * SMMLV + 1).severance).toBe(
      1_750_905.5,
    );
  });

  it('15. indemnización con diez salarios mínimos exactos: tabla de 20 y 15 días', () => {
    const fired = { termination_reason: 'without_just_cause' };
    expect(
      settle('2024-07-01', '2026-06-30', 10 * SMMLV, fired).indemnification,
    ).toBe(20_427_225); // 35 días
    const below = settle('2024-07-01', '2026-06-30', 10 * SMMLV - 1, fired);
    expect(below.detail.indemnification_days).toBe(50); // 30 + 20
  });

  it('16. obra o labor: tiempo que falta, mínimo 15 días', () => {
    const obra = {
      contract_type: 'obra_labor',
      termination_reason: 'without_just_cause',
    };
    const without_date = settle('2026-01-01', '2026-06-30', 2_000_000, obra);
    expect(without_date.indemnification).toBe(1_000_000);
    const with_date = settle('2026-01-01', '2026-06-30', 3_000_000, {
      ...obra,
      contract_end_date: date('2026-08-10'),
    });
    expect(with_date.indemnification).toBe(4_000_000); // 40 días
  });

  it('17. salario pendiente: incluye su auxilio, que no paga salud ni pensión', () => {
    const calc = settle('2026-01-01', '2026-06-15', SMMLV, {
      pending_salary_days: 15,
    });
    expect(calc.pending_salary).toBe(1_000_000); // 875.452,50 + 124.547,50
    expect(calc.detail.pending_transport_subsidy).toBe(124_547.5);
    expect(calc.detail.deductible_base).toBe(875_452.5);
    expect(calc.health_deduction).toBe(35_018.1);
    expect(calc.severance).toBe(916_666.67); // 165 días
  });

  it('18. más vacaciones disfrutadas que causadas: cero y aviso, nunca negativo', () => {
    const calc = settle('2026-01-01', '2026-06-30', 3_000_000, {
      vacation_days_taken: 15,
    });
    expect(calc.vacation).toBe(0);
    expect(calc.detail.warnings.join(' ')).toContain(
      'Hay más vacaciones disfrutadas',
    );
  });

  it('19. un día después del primer año: solo ese día de más', () => {
    const calc = settle('2025-07-01', '2026-07-01', 3_000_000, {
      termination_reason: 'without_just_cause',
    });
    expect(calc.days_worked).toBe(361);
    expect(calc.indemnification).toBe(3_005_555.56); // 30 + 20 ÷ 360 días
  });

  it('avisa cuando falta la fecha de fin de un contrato a término fijo', () => {
    const calc = settle('2026-01-01', '2026-06-30', 2_500_000, {
      contract_type: 'fixed_term',
      termination_reason: 'without_just_cause',
    });
    expect(calc.indemnification).toBe(0);
    expect(calc.detail.warnings.join(' ')).toContain('Falta la fecha de fin');
  });

  it('un fin de contrato anterior al retiro no paga días (antes pagaba uno)', () => {
    const calc = settle('2025-01-01', '2026-06-30', 2_500_000, {
      contract_type: 'fixed_term',
      contract_end_date: date('2025-12-31'),
      termination_reason: 'without_just_cause',
    });
    expect(calc.indemnification).toBe(0);
    expect(calc.detail.warnings.join(' ')).toContain('no quedaban días');
  });

  it('20. ingreso a mitad de mes: la comisión del primer mes cuenta entera', () => {
    const calc = settle('2026-06-16', '2026-06-30', 2_000_000, {
      salary_history: [month(2026, 5, 2_000_000, { commissions: 1_000_000 })],
    });
    // 1.000.000 ÷ 15 días × 30 = 2.000.000; base 4.000.000, sin auxilio.
    expect(calc.detail.severance_base).toBe(4_000_000);
    expect(calc.severance).toBe(166_666.67); // 4.000.000 × 15 ÷ 360
    expect(calc.vacation).toBe(83_333.33); // 4.000.000 × 15 ÷ 720
  });

  it('21. retiro a mitad de mes con la nómina del mes completo ya aprobada', () => {
    const calc = settle('2026-01-01', '2026-06-15', 2_000_000, {
      termination_reason: 'without_just_cause',
      salary_history: months(1, 6, 2_000_000, { commissions: 1_000_000 }),
    });
    // 6.000.000 ÷ 165 días × 30 = 1.090.909,09 de promedio variable.
    expect(calc.indemnification).toBe(3_090_909.09);
  });

  // Revisión r2 · M1: la tienda empezó a usar la nómina de Vendix en junio.
  const bonus_in_june = {
    ...month(2026, 5, 2_000_000, { commissions: 3_000_000 }),
  };
  const fired_after_two_years = (salary_history: SalaryPeriod[]) =>
    settle('2024-07-01', '2026-06-30', 2_000_000, {
      termination_reason: 'without_just_cause',
      vacation_days_taken: 15,
      salary_history,
    });
  const explanations = (calc: ReturnType<typeof settle>) =>
    calc.detail.steps.map((step) => step.explanation).join(' ');

  it('22. un bono con un solo mes de nómina: avisa y no lo llama anual', () => {
    const calc = fired_after_two_years([bonus_in_june]);
    expect(calc.net_settlement).toBe(15_983_333.33);
    expect(dataWarnings(calc)).toHaveLength(1);
    expect(calc.detail.warnings[0]).toContain(
      'usa solo 30 de los 360 días del período',
    );
    expect(explanations(calc)).not.toContain('último año');
    expect(explanations(calc)).toContain(
      'promedio variable de 30 de 360 días $3.000.000',
    );
    expect(explanations(calc)).toContain(
      'Salario promedio de 30 de 180 días $5.000.000',
    );
  });

  it('22b. el mismo bono con las doce nóminas: promedio anual, y avisa que las cesantías usan el de este año', () => {
    const calc = fired_after_two_years([
      ...Array.from({ length: 6 }, (_, i) => month(2025, i + 6, 2_000_000)),
      ...months(1, 5, 2_000_000),
      bonus_in_june,
    ]);
    expect(calc.net_settlement).toBe(7_706_567.85);
    expect(dataWarnings(calc)).toEqual([
      expect.stringContaining(
        'promedian $250.000 al mes en los últimos 12 meses, pero en las cesantías se usó $500.000',
      ),
    ]);
    expect(explanations(calc)).toContain(
      'promedio variable del último año $250.000',
    );
    expect(explanations(calc)).toContain('(Salario promedio $2.500.000');
  });

  it('22c. un aumento reciente con nóminas faltantes también avisa', () => {
    // Enero a abril sin nómina: el salario anterior solo pesa un mes.
    const partial = settle('2026-01-01', '2026-06-30', 2_600_000, {
      salary_history: [month(2026, 4, 2_000_000), month(2026, 5, 2_600_000)],
    });
    expect(partial.detail.warnings.join(' ')).toContain('60 de los 180 días');

    // Solo falta la nómina del mes del retiro: ese salario sí se conoce.
    const last_month = settle('2026-01-01', '2026-06-30', 2_600_000, {
      salary_history: [...months(1, 4, 2_000_000), month(2026, 4, 2_600_000)],
    });
    expect(last_month.detail.severance_base).toBe(2_449_095);
    expect(dataWarnings(last_month)).toEqual([]);
  });

  it('22d. pocas nóminas con salario fijo: avisa que lo que falta pudo ser variable', () => {
    // Revisión r3: las otras once traían 1.000.000 de comisión.
    const calc = fired_after_two_years([month(2026, 5, 2_000_000)]);
    expect(calc.gross_settlement).toBe(6_649_901.18); // el valor no cambia
    expect(dataWarnings(calc)).toHaveLength(1);
    expect(calc.detail.warnings[0]).toContain('Solo 0 de los 330 días');

    const none = fired_after_two_years([]);
    expect(dataWarnings(none)).toHaveLength(1);
    expect(none.detail.warnings[0]).toContain('Solo 0 de los 330 días');

    const half = fired_after_two_years(months(1, 6, 2_000_000));
    expect(half.detail.warnings[0]).toContain('Solo 150 de los 330 días');
    expect(half.detail.warnings[0]).toContain('si hubo un aumento reciente');

    // El integral no paga cesantías ni prima: un aumento no las rebaja.
    const integral = settle('2024-07-01', '2026-06-30', 25_000_000, {
      salary_type: 'integral',
    });
    expect(integral.detail.warnings[0]).toContain('Solo 0 de los 330 días');
    expect(integral.detail.warnings[0]).not.toContain('aumento reciente');
  });

  it('22e. sin aviso si solo falta la nómina del mes de retiro o no hay meses anteriores', () => {
    const only_last_missing = fired_after_two_years([
      ...Array.from({ length: 6 }, (_, i) => month(2025, i + 6, 2_000_000)),
      ...months(1, 5, 2_000_000),
    ]);
    expect(dataWarnings(only_last_missing)).toEqual([]);
    expect(dataWarnings(settle('2026-06-10', '2026-06-25', 2_000_000))).toEqual(
      [],
    );
  });

  it.each([
    ['2026-01-15', '2024-01-01', 'ordinary', true],
    ['2026-02-14', '2024-01-01', 'ordinary', true],
    ['2026-02-15', '2024-01-01', 'ordinary', false],
    ['2026-01-15', '2026-01-02', 'ordinary', false], // sin año anterior
    ['2026-01-15', '2024-01-01', 'integral', false], // no causa cesantías
  ])(
    '23. retiro el %s (ingreso %s, %s): aviso de cesantías del año anterior = %s',
    (end, hire, salary_type, expected) => {
      const calc = settle(hire, end, 25_000_000, { salary_type });
      expect(
        calc.detail.warnings.join(' ').includes('Las cesantías de 2025'),
      ).toBe(expected);
    },
  );

  it.each([
    ['2026-06-01', 'ordinary', true],
    ['2026-12-31', 'ordinary', true],
    ['2026-05-31', 'ordinary', false],
    ['2026-07-01', 'ordinary', false],
    ['2026-11-30', 'ordinary', false],
    ['2026-12-31', 'integral', false], // no causa prima
  ])(
    '24. retiro el %s (%s): aviso de que la prima pudo pagarse ya = %s',
    (end, salary_type, expected) => {
      const calc = settle('2024-01-01', end, 25_000_000, { salary_type });
      expect(
        calc.detail.warnings.join(' ').includes('La prima de este semestre'),
      ).toBe(expected);
      expect(explanations(calc).includes('no se ha pagado')).toBe(
        salary_type === 'ordinary',
      );
    },
  );

  it('25. bonificaciones en el promedio: avisa cuánto suman sin cambiar valores', () => {
    const history = (extra: Partial<SalaryPeriod>) => [
      ...months(1, 5, 2_000_000),
      month(2026, 5, 2_000_000, { commissions: 1_100_000, ...extra }),
    ];
    const with_bonus = fired_after_two_years(history({ bonuses: 1_000_000 }));
    const commission_only = fired_after_two_years(history({}));
    expect(with_bonus.detail.warnings.join(' ')).toContain(
      'incluye $1.000.000 pagados como bonificación',
    );
    expect(commission_only.detail.warnings.join(' ')).not.toContain(
      'bonificación',
    );
    expect(with_bonus.net_settlement).toBe(commission_only.net_settlement);
  });

  it('25b. un bono anterior al último año no se promedia ni se avisa', () => {
    const calc = fired_after_two_years([
      month(2025, 4, 2_000_000, { commissions: 900_000, bonuses: 900_000 }),
      ...months(1, 6, 2_000_000),
    ]);
    expect(calc.detail.warnings.join(' ')).not.toContain('bonificación');
  });

  it.each([
    ['2026-07-30', '2026-07-31', 'terminaba el día 31', 'se renovó'],
    ['2026-07-31', '2026-07-31', 'se renovó', 'terminaba el día 31'],
  ])(
    '26. término fijo, retiro el %s y fin el %s: cero días con su motivo',
    (end, contract_end, expected, unexpected) => {
      const calc = settle('2026-01-01', end, 2_500_000, {
        contract_type: 'fixed_term',
        contract_end_date: date(contract_end),
        termination_reason: 'without_just_cause',
      });
      expect(calc.indemnification).toBe(0);
      expect(calc.detail.warnings.join(' ')).toContain(expected);
      expect(calc.detail.warnings.join(' ')).not.toContain(unexpected);
    },
  );

  // Revisión r5: el período de cesantías o prima empieza en el mes del retiro,
  // que suele estar sin aprobar, y las comisiones del último año se perdían.
  const year_before = (
    end_year: number,
    end_month: number,
    extra: Partial<SalaryPeriod>,
    count = 11,
  ) =>
    Array.from({ length: count }, (_, i) =>
      month(end_year, end_month - 1 - count + i, 2_000_000, extra),
    );
  const commission = { commissions: 3_000_000 };

  it('27. retiro el 31-jul sin la nómina de julio: la prima usa las comisiones del último año', () => {
    const history = year_before(2026, 7, commission);
    const calc = settle('2024-07-01', '2026-07-31', 2_000_000, {
      salary_history: history,
    });
    // 2.000.000 + 3.000.000 = 5.000.000, sin auxilio, × 30 ÷ 360
    expect(calc.bonus).toBe(416_666.67);
    expect(calc.detail.bonus_base).toBe(5_000_000);
    const bonus_step = calc.detail.steps.find((s) => s.concept === 'bonus');
    expect(bonus_step?.explanation).toContain(
      '(Salario $2.000.000 + promedio variable de 330 de 360 días $3.000.000)',
    );
    expect(bonus_step?.explanation).toContain(
      'No hay nómina aprobada de este semestre',
    );
    // Las cesantías sí tienen nóminas del año: conservan su propio promedio.
    expect(
      calc.detail.steps.find((s) => s.concept === 'severance')?.explanation,
    ).not.toContain('No hay nómina aprobada');

    const approved = settle('2024-07-01', '2026-07-31', 2_000_000, {
      salary_history: [...history, month(2026, 6, 2_000_000, commission)],
    });
    expect(approved.bonus).toBe(calc.bonus);
    expect(explanations(approved)).not.toContain('No hay nómina aprobada');
  });

  it('27b. retiro el 31-ene sin la nómina de enero: también cesantías e intereses', () => {
    const calc = settle('2024-07-01', '2026-01-31', 2_000_000, {
      salary_history: year_before(2026, 1, commission),
    });
    expect(calc.severance).toBe(416_666.67);
    expect(calc.severance_interest).toBe(4_166.67);
    expect(calc.bonus).toBe(416_666.67);
    expect(explanations(calc)).toContain('No hay nómina aprobada de este año');
  });

  it('27c. las horas extras del último año entran y el auxilio sigue si no pasa el tope', () => {
    const calc = settle('2024-07-01', '2026-07-31', 2_000_000, {
      salary_history: year_before(2026, 7, { overtime: 600_000 }),
    });
    expect(calc.detail.bonus_base).toBe(2_849_095); // 2.600.000 + 249.095
  });

  it('27d. salario fijo sin nómina en el período: sigue el último salario', () => {
    const calc = settle('2024-07-01', '2026-07-31', 2_000_000, {
      salary_history: year_before(2026, 7, {}),
    });
    expect(calc.bonus).toBe(187_424.58); // 2.249.095 × 30 ÷ 360
    expect(explanations(calc)).not.toContain('No hay nómina aprobada');
  });

  it('27e. solo la primera quincena aprobada y sin comisión: avisa que la prima no la incluye', () => {
    const first_half = {
      ...month(2026, 6, 2_000_000),
      end: date('2026-07-15'),
    };
    const variable = settle('2024-07-01', '2026-07-31', 2_000_000, {
      salary_history: [...year_before(2026, 7, commission), first_half],
    });
    expect(variable.bonus).toBe(187_424.58);
    expect(variable.detail.warnings.join(' ')).toContain(
      'La prima se calculó sin pagos variables',
    );
    const fixed = settle('2024-07-01', '2026-07-31', 2_000_000, {
      salary_history: [...year_before(2026, 7, {}), first_half],
    });
    expect(fixed.detail.warnings.join(' ')).not.toContain(
      'sin pagos variables',
    );
  });

  it.each([
    [3, false, true], // 75 causados: se pagarían 72
    [45, false, false], // quedan 30: hasta dos años no se avisa
    [3, true, false], // los escribió la persona
  ])(
    '28. cinco años con %i días disfrutados (escritos: %s): aviso de registro parcial = %s',
    (vacation_days_taken, vacation_days_confirmed, expected) => {
      const calc = settle('2021-07-01', '2026-06-30', 3_000_000, {
        vacation_days_taken,
        vacation_days_confirmed,
      });
      expect(
        calc.detail.warnings
          .join(' ')
          .includes('de vacaciones disfrutadas y se'),
      ).toBe(expected);
    },
  );

  it('29. ingreso alto por comisiones: avisa de retención y solidaridad sin cambiar valores', () => {
    const notice = 'No se descuentan retención en la fuente';
    const with_commission = (commissions: number) =>
      settle('2024-07-01', '2026-06-30', 3_000_000, {
        termination_reason: 'without_just_cause',
        salary_history: [
          ...Array.from({ length: 6 }, (_, i) =>
            month(2025, i + 6, 3_000_000, { commissions }),
          ),
          ...months(1, 6, 3_000_000, { commissions }),
        ],
      });
    const high = with_commission(12_000_000);
    expect(high.indemnification).toBe(25_000_000); // 15.000.000 ÷ 30 × 50 días
    expect(high.total_deductions).toBe(0);
    expect(high.detail.warnings.join(' ')).toContain(notice);

    // Tope: 4 × 1.750.905 = 7.003.620
    expect(with_commission(4_003_619).detail.warnings.join(' ')).not.toContain(
      notice,
    );
    expect(with_commission(4_003_620).detail.warnings.join(' ')).toContain(
      notice,
    );
  });

  it('29b. comisiones altas solo en el semestre: también avisa', () => {
    // Año: 3.000.000 + 3.900.000 = 6.900.000; semestre: 10.800.000
    const calc = settle('2024-07-01', '2026-06-30', 3_000_000, {
      salary_history: [
        ...Array.from({ length: 6 }, (_, i) => month(2025, i + 6, 3_000_000)),
        ...months(1, 6, 3_000_000, { commissions: 7_800_000 }),
      ],
    });
    expect(calc.detail.indemnification_base).toBe(6_900_000);
    expect(calc.detail.warnings.join(' ')).toContain(
      'No se descuentan retención en la fuente',
    );
  });

  // Revisión r7: el cambio de fin de año no entra al promedio de las cesantías.
  const year_end_notice = 'El salario cambió a finales de 2025';
  it.each([
    ['aumento en diciembre', '2026-01-31', [2, 2, 2, 3], 3, true],
    ['rebaja en diciembre', '2026-01-31', [3, 3, 3, 2], 2, true],
    ['tres meses completos', '2026-01-31', [2, 2, 3, 3], 3, false], // como 13a
    ['un día antes de los tres meses', '2026-01-29', [2, 2, 3, 3], 3, true],
    ['aumento de enero', '2026-01-31', [2, 2, 2, 2], 3, false], // como 13b
    ['sin cambio', '2026-01-31', [3, 3, 3, 3], 3, false],
    ['retiro en abril', '2026-04-30', [2, 2, 2, 3], 3, false],
  ])(
    '30. %s, retiro el %s: aviso de cambio de fin de año',
    (_name, end, last_months, current, expected) => {
      const calc = settle('2024-01-01', end, current * 1_000_000, {
        salary_history: last_months.map((salary, i) =>
          month(2025, 8 + i, salary * 1_000_000),
        ),
      });
      expect(calc.detail.severance_base).toBe(current * 1_000_000 + 249_095);
      expect(calc.detail.warnings.join(' ').includes(year_end_notice)).toBe(
        expected,
      );
    },
  );

  it('30b. sin la nómina de diciembre: avisa, y el integral nunca', () => {
    const extra = { salary_history: [month(2025, 10, 20_000_000)] };
    const notice = (salary_type: string) =>
      settle('2024-01-01', '2026-01-31', 25_000_000, { ...extra, salary_type })
        .detail.warnings.join(' ')
        .includes(year_end_notice);
    expect(notice('ordinary')).toBe(true);
    expect(notice('integral')).toBe(false);
  });

  // Revisión r8: qué promedio aplica lo decide el contador; el valor no cambia.
  const variable_notice = 'en las cesantías se usó';
  const two_halves = (
    before: Partial<SalaryPeriod>,
    after: Partial<SalaryPeriod>,
    extra = {},
  ) =>
    settle('2024-07-01', '2026-06-30', 2_000_000, {
      salary_history: [
        ...Array.from({ length: 6 }, (_, i) =>
          month(2025, i + 6, 2_000_000, before),
        ),
        ...months(1, 6, 2_000_000, after),
      ],
      ...extra,
    });

  it('32. comisiones solo en el año anterior: avisa con los dos promedios', () => {
    const calc = two_halves(
      { commissions: 6_000_000 },
      {},
      { termination_reason: 'without_just_cause' },
    );
    expect(calc.severance).toBe(1_124_547.5); // 2.249.095 × 180 ÷ 360
    expect(calc.detail.indemnification_base).toBe(5_000_000);
    expect(calc.detail.warnings).toContain(
      'Las comisiones y horas extra promedian $3.000.000 al mes en los últimos 12 meses, pero en las cesantías se usó $0, el promedio de este año. Confirma con tu contador cuál corresponde (CST art. 253): el valor puede cambiar.',
    );
  });

  it.each([
    ['más este año', {}, { commissions: 1_000_000 }, true],
    ['horas extra del año anterior', { overtime: 900_000 }, {}, true],
    ['iguales', { commissions: 900_000 }, { commissions: 900_000 }, false],
    ['salario fijo', {}, {}, false],
    // Base 2.000.000 × 5 % = 100.000 de diferencia entre promedios
    ['justo en el 5 %', { commissions: 200_000 }, {}, true],
    ['por debajo del 5 %', { commissions: 199_990 }, {}, false],
  ])(
    '32b. variable %s: aviso según la diferencia',
    (_name, before, after, expected) => {
      const { warnings } = two_halves(before, after).detail;
      expect(warnings.join(' ').includes(variable_notice)).toBe(expected);
    },
  );

  it('32c. integral, o cesantías que ya usan el promedio del último año: sin aviso', () => {
    const integral = two_halves(
      { commissions: 6_000_000 },
      {},
      { salary_type: 'integral' },
    );
    const same_average = settle('2024-07-01', '2026-01-31', 2_000_000, {
      salary_history: year_before(2026, 1, commission),
    });
    for (const calc of [integral, same_average]) {
      expect(calc.detail.warnings.join(' ')).not.toContain(variable_notice);
    }
  });

  /** Aumento de 2.600.000 a 3.400.000 el 1 de febrero; retiro el 31 de agosto. */
  const raise_in_february = (overtime: number, extra = {}) =>
    settle('2024-01-01', '2026-08-31', 3_400_000, {
      salary_history: [
        ...Array.from({ length: 4 }, (_, i) => month(2025, i + 8, 2_600_000)),
        month(2026, 0, 2_600_000),
        ...months(2, 8, 3_400_000).map((period, i) =>
          i === 2 ? { ...period, overtime } : period,
        ),
      ],
      ...extra,
    });
  const fixed_average_notice = 'el salario fijo también se promedió';

  it('34. una hora extra promedia el salario fijo: mismo valor y aviso con las dos cifras', () => {
    expect(raise_in_february(0).severance).toBe(2_432_730); // (3.400.000 + 249.095) × 240 ÷ 360
    const calc = raise_in_february(10_000);
    // Fijo promedio 3.300.000 + extras 1.250 + auxilio 249.095
    expect(calc.severance).toBe(2_366_896.67);
    // Último salario 3.400.000 + extras 1.250 + auxilio 249.095
    expect(calc.detail.warnings).toContain(
      'Como hubo horas extra o comisiones este año, en las cesantías el salario fijo también se promedió (CST art. 253): dieron $2.366.896,67. Con el último salario fijo más el promedio de esos pagos serían $2.433.563,33. Confirma con tu contador cuál corresponde.',
    );
  });

  it.each([
    ['sin pagos variables', () => raise_in_february(0)],
    ['salario integral', () => raise_in_february(10_000, { salary_type: 'integral' })],
    ['sin cambio de salario', () => two_halves({}, { overtime: 10_000 })],
    [
      'aumento en los últimos tres meses: se promedia con o sin extras',
      () =>
        settle('2024-01-01', '2026-08-31', 3_400_000, {
          salary_history: [
            ...months(1, 6, 2_600_000, { overtime: 10_000 }),
            ...months(7, 8, 3_400_000),
          ],
        }),
    ],
  ])('34b. %s: sin aviso del salario fijo', (_name, calculate) => {
    expect(calculate().detail.warnings.join(' ')).not.toContain(fixed_average_notice);
  });

  it('33. los pesos con centavos llevan dos decimales; los enteros, ninguno', () => {
    const calc = settle('2026-01-01', '2026-06-30', 2_000_000);
    const text = explanations(calc);
    expect(text).toContain('Cesantías $1.124.547,50 ×');
    expect(text).toContain('Salario $2.000.000 +');
    expect(text).not.toMatch(/\$[\d.]+,\d(?!\d)/);
  });

  it.each([
    [1_423_500, 'indefinite', true],
    [SMMLV - 1, 'fixed_term', true],
    [SMMLV, 'indefinite', false],
    [1_423_500, 'apprentice', false], // apoyo de sostenimiento
    [1_423_500, 'service', false], // honorarios
  ])(
    '31. ficha con %i (%s): aviso de salario menor al mínimo = %s',
    (salary, contract_type, expected) => {
      const calc = settle('2026-01-01', '2026-03-31', salary, {
        contract_type,
      });
      expect(
        calc.detail.warnings.join(' ').includes('es menor al salario mínimo'),
      ).toBe(expected);
      expect(calc.detail.severance_base).toBe(salary + 249_095);
    },
  );

  it('año sin decreto cargado: usa la última cifra oficial y lo advierte', () => {
    const calc = settle('2027-01-01', '2027-03-31', SMMLV);
    expect(calc.detail.minimum_wage).toBe(SMMLV);
    expect(calc.detail.warnings.join(' ')).toContain('2027');
    const known_year = settle('2026-01-01', '2026-06-30', SMMLV, {
      salary_history: months(1, 6, SMMLV),
    });
    expect(dataWarnings(known_year)).toEqual([]);
  });

  it('un decreto publicado en súper admin quita el aviso y es el piso', () => {
    const published_legal_values = {
      minimum_wage: 1_900_000,
      transport_subsidy: 270_000,
      decree_ref: 'Decreto de prueba',
    };
    const calc = settle('2027-01-01', '2027-06-30', 1_900_000, {
      published_legal_values,
      salary_history: Array.from({ length: 6 }, (_, i) =>
        month(2027, i, 1_900_000),
      ),
    });
    expect(dataWarnings(calc)).toEqual([]);
    expect(calc.detail.legal_values_source).toBe('Decreto de prueba');
    expect(calc.severance).toBe(1_085_000); // 2.170.000 × 180 ÷ 360

    // Publicar 2027 con las cifras de 2026 no es un decreto nuevo.
    const copied = settle('2027-01-01', '2027-06-30', SMMLV, {
      published_legal_values: {
        ...published_legal_values,
        minimum_wage: SMMLV,
        transport_subsidy: 249_095,
      },
    });
    expect(copied.detail.warnings.join(' ')).toContain('2027');
  });

  it('respeta las cifras configuradas cuando superan las legales cargadas', () => {
    const calc = settle('2027-01-01', '2027-06-30', 1_900_000, {
      rules: {
        ...COLOMBIAN_PAYROLL_DEFAULTS_2026,
        minimum_wage: 1_900_000,
        transport_subsidy: 300_000,
      },
    });
    expect(calc.severance).toBe(1_100_000); // 2.200.000 × 180 ÷ 360
  });

  it('cada valor explica su operación y el total es la suma de los conceptos', () => {
    const calc = settle('2022-04-01', '2026-06-30', 3_000_000, {
      termination_reason: 'without_just_cause',
      pending_salary_days: 7,
      vacation_days_taken: 45,
    });
    const step = (concept: string) =>
      calc.detail.steps.find((entry) => entry.concept === concept);
    expect(step('severance')?.explanation).toContain(
      '(Salario $3.000.000 + auxilio de transporte $249.095) × 180 días',
    );
    expect(step('vacation')?.explanation).toContain(
      '18,75 días pendientes (63,75 causados menos 45 ya disfrutados)',
    );
    expect(step('indemnification')?.explanation).toContain(
      '95 días (30 por el primer año + 20 × 3,25 años siguientes)',
    );
    expect(calc.detail.steps).toHaveLength(8);
    const total = calc.detail.steps
      .filter((entry) => !entry.concept.endsWith('_deduction'))
      .reduce((sum, entry) => sum + entry.amount, 0);
    expect(calc.gross_settlement).toBeCloseTo(total, 2);
    expect(calc.net_settlement).toBeCloseTo(total - calc.total_deductions, 2);
  });
});
