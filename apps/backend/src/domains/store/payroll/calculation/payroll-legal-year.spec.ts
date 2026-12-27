import { Prisma } from '@prisma/client';
import { getDefaultPayrollRules } from './colombian-rules';
import { PayrollCalculationService } from './payroll-calculation.service';
import { describeLegalValuesGap } from './payroll-legal-values';
import { PayrollRulesService } from './payroll-rules.service';
import { resolveSettlementLegalValues } from '../settlements/settlement-legal-values';
import { seedDefaultPayrollRules } from '../../../../../prisma/seeds/default-payroll-rules.seed';
import { seedPayrollSystemDefaults } from '../../../../../prisma/seeds/payroll-system-defaults.seed';

/** Falla $13: la nómina de 2026 pagaba el mínimo y el auxilio de 2025. */
describe('Nómina: salario mínimo y auxilio de transporte del año', () => {
  const FIGURES_2025 = { minimum_wage: 1_423_500, transport_subsidy: 200_000 };
  const FIGURES_2026 = { minimum_wage: 1_750_905, transport_subsidy: 249_095 };
  const SMMLV = FIGURES_2026.minimum_wage;

  const rulesService = (
    published: Record<number, unknown> = {},
    org: unknown = null,
    store: unknown = null,
  ) =>
    new PayrollRulesService(
      {
        organization_settings: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ settings: { payroll: { rules: org ?? {} } } }),
        },
      } as any,
      {
        payroll_system_defaults: {
          findFirst: jest.fn(({ where }: any) =>
            Promise.resolve(
              published[where.year] ? { rules: published[where.year] } : null,
            ),
          ),
          findMany: jest.fn(({ where }: any) =>
            Promise.resolve(
              where.year.in
                .filter((year: number) => published[year])
                .map((year: number) => ({
                  year,
                  rules: published[year],
                  decree_ref: null,
                })),
            ),
          ),
        },
      } as any,
      {
        withoutScope: () => ({
          store_settings: {
            findUnique: jest.fn().mockResolvedValue({
              settings: { payroll: { rules: store ?? {} } },
            }),
          },
        }),
      } as any,
    );

  const calculate = (
    base_salary: number,
    { days = 30, year = 2026, salary_type = 'ordinary' as const, rules = getDefaultPayrollRules(year) } = {},
  ) =>
    new PayrollCalculationService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    ).calculateEmployeePayroll(
      {
        id: 1,
        base_salary: new Prisma.Decimal(base_salary),
        arl_risk_level: 1,
        salary_type,
      },
      days,
      rules,
      0,
      52_374,
      year,
    );

  describe('valores del año', () => {
    it.each([
      [2024, FIGURES_2025],
      [2025, FIGURES_2025],
      [2026, FIGURES_2026],
      [2027, FIGURES_2026],
    ])('%i sin nada publicado', async (year, figures) => {
      await expect(rulesService().getRulesForYear(year, 1)).resolves.toMatchObject(
        figures,
      );
    });

    it.each([2025, 2026])(
      'nómina y liquidación usan las mismas cifras en %i',
      (year) => {
        const rules = getDefaultPayrollRules(year);
        const legal = resolveSettlementLegalValues(year, rules);
        expect(legal).toMatchObject({
          minimum_wage: rules.minimum_wage,
          transport_subsidy: rules.transport_subsidy,
          unverified: false,
        });
      },
    );

    // Lo que la semilla vieja dejó guardado en cada organización.
    it.each([
      ['lo publicado', [{ 2026: FIGURES_2025 }]],
      ['la organización', [{ 2026: FIGURES_2026 }, { 2026: FIGURES_2025 }]],
      ['la tienda', [{ 2026: FIGURES_2026 }, null, { 2026: FIGURES_2025 }]],
    ])('2026 paga lo legal aunque %s tenga las cifras de 2025', async (_name, saved) => {
      const [published, org, store] = saved as any[];
      const rules = await rulesService(
        { 2026: { ...getDefaultPayrollRules(2026), ...published[2026] } },
        org,
        store,
      ).getRulesForYear(2026, 1);
      expect(rules).toMatchObject(FIGURES_2026);
      expect(resolveSettlementLegalValues(2026, rules)).toMatchObject(FIGURES_2026);
      for (const [salary, severance] of [
        [SMMLV, 166_666.67],
        // Entre dos mínimos de 2025 y dos de 2026: perdía todo el auxilio.
        [3_000_000, 270_757.92],
      ]) {
        const calc = calculate(salary, { rules });
        expect(calc.earnings.transport_subsidy).toBe(249_095);
        expect(calc.provisions.severance).toBe(severance);
      }
    });

    it('por encima de lo legal manda la tienda, luego la organización, luego lo publicado', async () => {
      const published = {
        2026: { ...getDefaultPayrollRules(2026), transport_subsidy: 255_000 },
      };
      const org = { 2026: { transport_subsidy: 260_000 } };
      const store = { 2026: { transport_subsidy: 270_000 } };
      const subsidy = async (...args: Parameters<typeof rulesService>) =>
        (await rulesService(...args).getRulesForYear(2026, 1)).transport_subsidy;
      expect(await subsidy(published)).toBe(255_000);
      expect(await subsidy(published, org)).toBe(260_000);
      expect(await subsidy(published, org, store)).toBe(270_000);
    });

    it('2027 publicado vale también para quien tiene guardadas las cifras de 2026', async () => {
      const figures = { minimum_wage: 1_900_000, transport_subsidy: 280_000 };
      const published = { 2027: { ...getDefaultPayrollRules(2027), ...figures } };
      await expect(
        rulesService(published, { 2027: FIGURES_2026 }).getRulesForYear(2027, 1),
      ).resolves.toMatchObject(figures);
    });

    it('2025 conserva sus cifras guardadas', async () => {
      await expect(
        rulesService({}, { 2025: FIGURES_2025 }).getRulesForYear(2025, 1),
      ).resolves.toMatchObject(FIGURES_2025);
    });
  });

  it.each([
    // salario, días, auxilio, salud, cesantías, intereses, prima, vacaciones
    ['mínimo', SMMLV, 30, 249_095, 70_036.2, 166_666.67, 1_666.67, 72_954.38],
    ['uno y medio', 2_626_357.5, 30, 249_095, 105_054.3, 239_621.04, 2_396.21, 109_431.56],
    ['dos', SMMLV * 2, 30, 249_095, 140_072.4, 312_575.42, 3_125.75, 145_908.75],
    ['un peso más de dos', SMMLV * 2 + 1, 30, 0, 140_072.44, 291_817.58, 2_918.18, 145_908.79],
    ['mínimo, 15 días', SMMLV, 15, 124_547.5, 35_018.1, 83_333.33, 833.33, 36_477.19],
  ])(
    'salario %s',
    (_name, salary, days, subsidy, health, severance, interest, vacation) => {
      const calc = calculate(salary, { days });
      expect(calc.earnings.transport_subsidy).toBe(subsidy);
      expect(calc.deductions.health).toBe(health);
      expect(calc.deductions.pension).toBe(health);
      expect(calc.deductions.fsp).toBe(0);
      expect(calc.provisions).toMatchObject({
        severance,
        severance_interest: interest,
        bonus: severance,
        vacation,
      });
    },
  );

  it('un período de 2025 conserva su mínimo y su auxilio', () => {
    const calc = calculate(1_423_500, { year: 2025 });
    expect(calc.earnings.transport_subsidy).toBe(200_000);
    expect(calc.deductions.health).toBe(56_940);
    expect(calculate(2_847_001, { year: 2025 }).earnings.transport_subsidy).toBe(0);
  });

  it('mueve con el mínimo de 2026 el piso, el fondo de solidaridad, la exoneración y el techo', () => {
    expect(calculate(1_423_500).deductions.health).toBe(70_036.2);
    // 6.000.000: 4,2 mínimos de 2025, 3,4 de 2026.
    expect(calculate(6_000_000).deductions.fsp).toBe(0);
    expect(calculate(SMMLV * 4).deductions.fsp).toBe(70_036.2);
    // 15.000.000: 10,5 mínimos de 2025, 8,6 de 2026.
    expect(calculate(15_000_000).employer_costs).toMatchObject({
      health: 0,
      sena: 0,
      icbf: 0,
    });
    expect(calculate(SMMLV * 10).employer_costs.health).toBeGreaterThan(0);
    expect(calculate(60_000_000).deductions.health).toBe(1_750_905);
  });

  describe('aviso antes de calcular', () => {
    it.each([2025, 2026])('no avisa en %i con sus valores', (year) => {
      expect(describeLegalValuesGap(year, getDefaultPayrollRules(year))).toBeNull();
    });

    it.each([
      [2024, FIGURES_2025],
      [2027, FIGURES_2026],
      [2027, FIGURES_2025],
      [2027, { ...FIGURES_2026, minimum_wage: 1_900_000 }],
    ])('avisa en %i si faltan sus valores', (year, rules) => {
      expect(describeLegalValuesGap(year, rules)).toContain(
        `Falta cargar el salario mínimo y el auxilio de transporte de ${year}.`,
      );
    });

    it('no avisa en 2027 cuando ya se cargaron', () => {
      expect(
        describeLegalValuesGap(2027, { minimum_wage: 1_900_000, transport_subsidy: 280_000 }),
      ).toBeNull();
    });
  });

  describe('semillas de una base nueva', () => {
    it('publican las cifras de 2026', async () => {
      const create = jest.fn();
      await seedPayrollSystemDefaults({
        payroll_system_defaults: {
          findFirst: jest.fn().mockResolvedValue(null),
          create,
        },
      } as any);
      expect(create.mock.calls[0][0].data).toMatchObject({
        year: 2026,
        rules: FIGURES_2026,
      });
    });

    it('no pisan lo que ya existe', async () => {
      const create = jest.fn();
      const update = jest.fn();
      jest.spyOn(console, 'log').mockImplementation(() => undefined);
      await seedPayrollSystemDefaults({
        payroll_system_defaults: {
          findFirst: jest.fn().mockResolvedValue({ id: 1 }),
          create,
        },
      } as any);
      await seedDefaultPayrollRules({
        organization_settings: {
          findMany: jest.fn().mockResolvedValue([
            { id: 1, settings: { payroll: { rules: { 2026: FIGURES_2025 } } } },
            { id: 2, settings: {} },
          ]),
          update,
        },
      } as any);
      expect(create).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledTimes(1);
      expect(update.mock.calls[0][0].where).toEqual({ id: 2 });
      expect(
        update.mock.calls[0][0].data.settings.payroll.rules['2026'],
      ).toMatchObject(FIGURES_2026);
    });
  });
});
