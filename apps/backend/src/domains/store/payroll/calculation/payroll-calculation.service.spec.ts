import { Prisma } from '@prisma/client';
import { PayrollCalculationService } from './payroll-calculation.service';
import { COLOMBIAN_PAYROLL_DEFAULTS_2026 } from './colombian-rules';
import { calculateLaborWithholding } from './retefuente-art383';
import { valuateNovelty } from './novelty-valuation';

describe('PayrollCalculationService — labor withholding (art. 383 ET)', () => {
  const UVT_2026 = 52374;
  const rules = COLOMBIAN_PAYROLL_DEFAULTS_2026;

  const createService = () =>
    new PayrollCalculationService(
      {} as any, // prisma — not used by calculateEmployeePayroll
      {} as any, // advances — not used by calculateEmployeePayroll
      {} as any, // rules service — only used by calculateForRun
      {} as any, // novelties service — only used by calculateForRun
    );

  const employee = (base_salary: number) => ({
    id: 700,
    base_salary: new Prisma.Decimal(base_salary),
    arl_risk_level: 1,
  });

  it('applies the art. 383 progressive table when a UVT value is provided', () => {
    const service = createService();

    const calc = service.calculateEmployeePayroll(
      employee(10_000_000),
      30,
      rules,
      0,
      UVT_2026,
      2026,
    );

    // Hand-verified: base 10.000.000, health/pension 400.000 each,
    // exempt 2.300.000, base depurada 6.900.000 (131,74 UVT, bracket 19%)
    // → 365.649,3 → 365.600 (nearest 100).
    expect(calc.deductions.retention).toBe(365_600);
    expect(calc.deductions.retention_details).toBeDefined();
    expect(calc.deductions.retention_details).toEqual(
      calculateLaborWithholding({
        taxable_earnings: 10_000_000,
        health_deduction: 400_000,
        pension_deduction: 400_000,
        uvt_value: UVT_2026,
        year: 2026,
      }),
    );
    expect(calc.deductions.retention_details?.method).toBe('art383_proc1');
    // FSP 1% on the IBC (10.000.000 = 5,71 SMMLV → tramo 4–16 SMMLV).
    expect(calc.deductions.fsp).toBe(100_000);
    expect(calc.deductions.total).toBe(400_000 + 400_000 + 100_000 + 365_600);
  });

  it('excludes the transport subsidy from the withholding base', () => {
    const service = createService();

    // Low salary: qualifies for transport subsidy. The withholding input must
    // be the proportional salary only (transport subsidy is not salary income
    // for retefuente purposes).
    const calc = service.calculateEmployeePayroll(
      employee(1_423_500),
      30,
      rules,
      0,
      UVT_2026,
      2026,
    );

    expect(calc.earnings.transport_subsidy).toBe(rules.transport_subsidy);
    expect(calc.deductions.retention).toBe(0);
    expect(calc.deductions.retention_details).toEqual(
      calculateLaborWithholding({
        taxable_earnings: 1_423_500,
        health_deduction: calc.deductions.health,
        pension_deduction: calc.deductions.pension,
        uvt_value: UVT_2026,
        year: 2026,
      }),
    );
  });

  it('prorates the withholding base for partial periods', () => {
    const service = createService();

    const calc = service.calculateEmployeePayroll(
      employee(10_000_000),
      15,
      rules,
      0,
      UVT_2026,
      2026,
    );

    // 15/30 days → proportional salary 5.000.000 is the taxable base
    expect(calc.deductions.retention_details?.base_depurada).toBe(
      calculateLaborWithholding({
        taxable_earnings: 5_000_000,
        health_deduction: 200_000,
        pension_deduction: 200_000,
        uvt_value: UVT_2026,
        year: 2026,
      }).base_depurada,
    );
  });

  it('falls back to the legacy flat 1% with a warning when no UVT is configured', () => {
    const service = createService();
    const warn_spy = jest
      .spyOn((service as any).logger, 'warn')
      .mockImplementation(() => undefined);

    const calc = service.calculateEmployeePayroll(
      employee(10_000_000),
      30,
      rules,
      0,
      null,
      2026,
    );

    // Legacy behavior: salary ≥ 4 × minimum wage ⇒ flat 1% of proportional salary
    expect(calc.deductions.retention).toBe(100_000);
    expect(calc.deductions.retention_details).toBeUndefined();
    expect(warn_spy).toHaveBeenCalledTimes(1);
    expect(warn_spy.mock.calls[0][0]).toContain('falling back to legacy flat 1%');
  });

  it('legacy fallback keeps retention at 0 below the exempt threshold', () => {
    const service = createService();
    jest
      .spyOn((service as any).logger, 'warn')
      .mockImplementation(() => undefined);

    const calc = service.calculateEmployeePayroll(
      employee(2_000_000), // < 4 × 1.750.905
      30,
      rules,
      0,
      null,
      2026,
    );

    expect(calc.deductions.retention).toBe(0);
    expect(calc.deductions.retention_details).toBeUndefined();
  });
});

describe('PayrollCalculationService — payroll novelties integration', () => {
  const UVT_2026 = 52374;
  const rules = COLOMBIAN_PAYROLL_DEFAULTS_2026;
  const BASE_SALARY = 2_300_000;

  const createService = () =>
    new PayrollCalculationService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

  const employee = () => ({
    id: 700,
    base_salary: new Prisma.Decimal(BASE_SALARY),
    arl_risk_level: 1,
  });

  const valuate = (row: any) =>
    valuateNovelty(
      { id: 1, date_start: new Date('2026-06-05'), ...row },
      BASE_SALARY,
      rules,
    );

  it('extends earnings with the exact DSPNE keys and includes salary novelties in the IBC', () => {
    const service = createService();

    const novelties = [
      valuate({ id: 1, novelty_type: 'overtime_nocturna', hours: 10 }), // 175.000
      valuate({ id: 2, novelty_type: 'commission', amount: 120_000 }),
      valuate({ id: 3, novelty_type: 'bonus', amount: 300_000 }),
      valuate({
        id: 4,
        novelty_type: 'vacation',
        days: 5,
        date_end: new Date('2026-06-10'),
      }), // 383.333,33
      valuate({ id: 5, novelty_type: 'incapacity_general', days: 3 }), // 160.590,83
      valuate({ id: 6, novelty_type: 'other_deduction', amount: 50_000 }),
    ];

    const calc = service.calculateEmployeePayroll(
      employee(),
      30,
      rules,
      0,
      UVT_2026,
      2026,
      novelties,
    );

    // DSPNE-exact earnings keys (read as-is by DianPayrollProvider.mapEarnings)
    expect(calc.earnings.overtime).toEqual([
      { type: 'HEN', hours: 10, percentage: 75, amount: 175_000 },
    ]);
    expect(calc.earnings.commissions).toBe(120_000);
    expect(calc.earnings.bonuses).toEqual([
      { taxable: 300_000, non_taxable: 0 },
    ]);
    expect(calc.earnings.vacations).toEqual([
      {
        start_date: '2026-06-05',
        end_date: '2026-06-10',
        quantity: 5,
        payment: 383_333.33,
      },
    ]);
    // Incapacity general (3 días): tramo 1-2 empleador, día 3 EPS (reembolsable).
    expect(calc.earnings.disabilities).toEqual([
      {
        start_date: '2026-06-05',
        end_date: '2026-06-05',
        quantity: 3,
        type: 1,
        payment: 160_590.83,
        employer_amount: 102_227.33, // 2 días × (2.300.000/30) × 66,67%
        reimbursable_amount: 58_363.5, // 1 día EPS: piso SMMLV/30
        reimbursed_by: 'eps',
      },
    ]);

    // IBC = proportional salary + salary novelties (extras/commission/bonus),
    // excluding transport subsidy, vacations and incapacities.
    const ibc = 2_300_000 + 175_000 + 120_000 + 300_000; // 2.895.000
    expect(calc.deductions.health).toBe(115_800); // 2.895.000 × 4%
    expect(calc.deductions.pension).toBe(115_800);
    // Ley 1607 exoneration: 2.895.000 = 1,65 SMMLV < 10 SMMLV → employer health,
    // SENA and ICBF are 0; pension (12%) is always due.
    expect(calc.employer_costs.health).toBe(0);
    expect(calc.employer_costs.sena).toBe(0);
    expect(calc.employer_costs.icbf).toBe(0);
    expect(calc.employer_costs.pension).toBe(347_400); // 2.895.000 × 12%

    // Withholding base = IBC (salary income), not vacations/incapacities
    expect(calc.deductions.retention_details).toEqual(
      calculateLaborWithholding({
        taxable_earnings: ibc,
        health_deduction: calc.deductions.health,
        pension_deduction: calc.deductions.pension,
        uvt_value: UVT_2026,
        year: 2026,
      }),
    );

    // Deduction novelty flows into other_deductions and the totals
    expect(calc.deductions.other_deductions).toEqual([
      { description: 'Otra deducción', amount: 50_000 },
    ]);
    // 2.300.000 + 249.095 (transport) + 595.000 (salary novelties)
    // + 383.333,33 (vacation) + 160.590,83 (incapacity)
    expect(calc.total_earnings).toBeCloseTo(3_688_019.16, 2);
    expect(calc.total_deductions).toBe(115_800 + 115_800 + 50_000);
    expect(calc.net_pay).toBeCloseTo(
      calc.total_earnings - calc.total_deductions,
      2,
    );
  });

  it('reduces worked_days with unpaid leave BEFORE proration', () => {
    const service = createService();

    const calc = service.calculateEmployeePayroll(
      employee(),
      30,
      rules,
      0,
      UVT_2026,
      2026,
      [valuate({ id: 9, novelty_type: 'leave_unpaid', days: 5 })],
    );

    expect(calc.worked_days).toBe(25);
    expect(calc.earnings.base_salary).toBe(1_916_666.67); // 2.300.000 × 25/30
    expect(calc.earnings.transport_subsidy).toBe(207_579.17); // 249.095 × 25/30
    expect(calc.earnings.licenses).toEqual([
      {
        start_date: '2026-06-05',
        end_date: '2026-06-05',
        quantity: 5,
        type: 'no_remunerada',
        payment: 0,
      },
    ]);
  });

  it('keeps historical behavior when there are no novelties (no DSPNE keys)', () => {
    const service = createService();

    const calc = service.calculateEmployeePayroll(
      employee(),
      30,
      rules,
      0,
      UVT_2026,
      2026,
    );

    expect(calc.earnings).toEqual({
      base_salary: 2_300_000,
      transport_subsidy: 249_095,
      total: 2_549_095,
    });
    expect(calc.deductions.other_deductions).toBeUndefined();
  });

  it('calculateForRun re-attaches applied novelties on recalculation without duplicating them', async () => {
    const period_start = new Date('2026-06-01');
    const period_end = new Date('2026-06-30');
    const novelty_row = {
      id: 1,
      employee_id: 700,
      novelty_type: 'overtime_nocturna',
      hours: new Prisma.Decimal(10),
      days: null,
      percentage: null,
      amount: null,
      date_start: new Date('2026-06-05'),
      date_end: null,
    };

    const created_items: any[] = [];
    const tx = {
      payroll_items: {
        deleteMany: jest.fn().mockResolvedValue({}),
        create: jest.fn().mockImplementation(({ data }: any) => {
          created_items.push(data);
          return Promise.resolve({ id: created_items.length, ...data });
        }),
      },
      payroll_runs: { update: jest.fn().mockResolvedValue({}) },
    };
    const prisma: any = {
      employees: { findMany: jest.fn().mockResolvedValue([employee()]) },
      payroll_runs: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 55, accounting_entity_id: 9 }),
      },
      payroll_novelties: { findMany: jest.fn() },
      payroll_items: { findFirst: jest.fn() },
      withoutScope: jest.fn().mockReturnValue({
        employee_fiscal_profiles: { findMany: jest.fn().mockResolvedValue([]) },
      }),
      $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
    };
    const advances = {
      calculateDeductionForPayroll: jest.fn().mockResolvedValue(0),
      applyPayrollDeduction: jest.fn(),
      revertDeductionsForRun: jest.fn().mockResolvedValue(undefined),
    };
    const rules_service = {
      getUvtValueForYear: jest.fn().mockResolvedValue(UVT_2026),
      getSalaryTable: jest.fn().mockResolvedValue(null),
    };
    const novelties_service = {
      findPendingForPeriod: jest.fn(),
      attachToRun: jest.fn().mockResolvedValue(undefined),
      releaseFromRun: jest.fn().mockResolvedValue(undefined),
    };

    const service = new PayrollCalculationService(
      prisma,
      advances as any,
      rules_service as any,
      novelties_service as any,
    );

    // 1st calculation: the novelty is pending
    novelties_service.findPendingForPeriod.mockResolvedValueOnce([
      { ...novelty_row, status: 'pending', payroll_run_id: null },
    ]);
    prisma.payroll_novelties.findMany.mockResolvedValueOnce([]);

    await service.calculateForRun(55, period_start, period_end, null, rules);

    expect(novelties_service.releaseFromRun).toHaveBeenCalledWith(55, tx);
    expect(novelties_service.attachToRun).toHaveBeenCalledWith(tx, [1], 55);
    expect(created_items).toHaveLength(1);
    expect(created_items[0].earnings.overtime).toEqual([
      { type: 'HEN', hours: 10, percentage: 75, amount: 175_000 },
    ]);

    // 2nd calculation (recalc): the novelty is now applied to THIS run —
    // it must be re-valuated exactly once, never duplicated.
    novelties_service.findPendingForPeriod.mockResolvedValueOnce([]);
    prisma.payroll_novelties.findMany.mockResolvedValueOnce([
      { ...novelty_row, status: 'applied', payroll_run_id: 55 },
    ]);

    await service.calculateForRun(55, period_start, period_end, null, rules);

    expect(created_items).toHaveLength(2);
    expect(created_items[1].earnings.overtime).toEqual([
      { type: 'HEN', hours: 10, percentage: 75, amount: 175_000 },
    ]);
    expect(novelties_service.attachToRun).toHaveBeenLastCalledWith(
      tx,
      [1],
      55,
    );
    expect(novelties_service.releaseFromRun).toHaveBeenCalledTimes(2);
  });
});

describe('PayrollCalculationService — FSP, exoneration, integral salary & IBC caps', () => {
  const UVT_2026 = 52374;
  const rules = COLOMBIAN_PAYROLL_DEFAULTS_2026;
  const SMMLV = rules.minimum_wage; // 1.750.905

  const createService = () =>
    new PayrollCalculationService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

  const employee = (
    base_salary: number,
    salary_type: 'ordinary' | 'integral' = 'ordinary',
  ) => ({
    id: 700,
    base_salary: new Prisma.Decimal(base_salary),
    arl_risk_level: 1,
    salary_type,
  });

  it('withholds no FSP below 4 SMMLV', () => {
    const service = createService();
    const calc = service.calculateEmployeePayroll(
      employee(SMMLV * 2), // 2 SMMLV
      30,
      rules,
      0,
      UVT_2026,
      2026,
    );
    expect(calc.deductions.fsp).toBe(0);
    expect(calc.deductions.solidarity_fund_amount).toBeUndefined();
  });

  it('staggers FSP: 1.2% in the 16–17 SMMLV tramo, split solidarity + subsistence', () => {
    const service = createService();
    const base = 29_000_000; // 16,56 SMMLV → tramo [16,17) = 1,2%
    const calc = service.calculateEmployeePayroll(
      employee(base),
      30,
      rules,
      0,
      UVT_2026,
      2026,
    );
    expect(calc.deductions.fsp).toBe(348_000); // 29.000.000 × 1,2%
    expect(calc.deductions.solidarity_fund_amount).toBe(290_000); // 1%
    expect(calc.deductions.solidarity_fund_pct).toBe(1);
    expect(calc.deductions.subsistence_fund_amount).toBe(58_000); // 0,2%
    expect(calc.deductions.subsistence_fund_pct).toBeCloseTo(0.2, 5);
  });

  it('caps the contribution base at 25 SMMLV (health/pension) while FSP tramo uses the real salary', () => {
    const service = createService();
    const base = 50_000_000; // 28,56 SMMLV → clamp a 25 SMMLV
    const calc = service.calculateEmployeePayroll(
      employee(base),
      30,
      rules,
      0,
      UVT_2026,
      2026,
    );
    const ceiling = SMMLV * 25; // 43.772.625
    expect(calc.deductions.health).toBe(Math.round(ceiling * 0.04 * 100) / 100);
    expect(calc.deductions.pension).toBe(
      Math.round(ceiling * 0.04 * 100) / 100,
    );
    // >20 SMMLV → 2% FSP, applied to the capped base.
    expect(calc.deductions.fsp).toBe(Math.round(ceiling * 0.02 * 100) / 100);
  });

  it('exonerates employer health/SENA/ICBF below 10 SMMLV but always charges pension/ARL/caja', () => {
    const service = createService();
    const base = SMMLV * 5; // 5 SMMLV < 10 → exonerado
    const calc = service.calculateEmployeePayroll(
      employee(base),
      30,
      rules,
      0,
      UVT_2026,
      2026,
    );
    expect(calc.employer_costs.health).toBe(0);
    expect(calc.employer_costs.sena).toBe(0);
    expect(calc.employer_costs.icbf).toBe(0);
    expect(calc.employer_costs.pension).toBe(
      Math.round(base * 0.12 * 100) / 100,
    );
    expect(calc.employer_costs.compensation_fund).toBe(
      Math.round(base * 0.04 * 100) / 100,
    );
    expect(calc.employer_costs.arl).toBeGreaterThan(0);
  });

  it('charges full employer contributions at or above 10 SMMLV', () => {
    const service = createService();
    const base = SMMLV * 12; // 12 SMMLV ≥ 10 → NO exonerado
    const calc = service.calculateEmployeePayroll(
      employee(base),
      30,
      rules,
      0,
      UVT_2026,
      2026,
    );
    expect(calc.employer_costs.health).toBe(
      Math.round(base * 0.085 * 100) / 100,
    );
    expect(calc.employer_costs.sena).toBe(Math.round(base * 0.02 * 100) / 100);
    expect(calc.employer_costs.icbf).toBe(Math.round(base * 0.03 * 100) / 100);
  });

  it('uses 70% of the salary as the SS base for salario integral', () => {
    const service = createService();
    const base = 26_000_000; // integral; IBC = 18.200.000 (10,39 SMMLV → no exonerado)
    const ss = base * 0.7; // 18.200.000
    const calc = service.calculateEmployeePayroll(
      employee(base, 'integral'),
      30,
      rules,
      0,
      UVT_2026,
      2026,
    );
    expect(calc.deductions.health).toBe(Math.round(ss * 0.04 * 100) / 100); // 728.000
    expect(calc.deductions.pension).toBe(Math.round(ss * 0.04 * 100) / 100);
    expect(calc.deductions.fsp).toBe(Math.round(ss * 0.01 * 100) / 100); // 10,39 SMMLV → 1%
    expect(calc.employer_costs.health).toBe(Math.round(ss * 0.085 * 100) / 100);
  });

  it('QUI-1126: salario integral no provisiona cesantías, intereses ni prima; las vacaciones sí', () => {
    const provisions = (salary_type: 'ordinary' | 'integral') =>
      createService().calculateEmployeePayroll(
        employee(25_000_000, salary_type), 30, rules, 0, UVT_2026, 2026,
      ).provisions;

    const integral = provisions('integral');
    expect(integral).toMatchObject({ severance: 0, severance_interest: 0, bonus: 0 });
    // 25.000.000 × 15/360 sobre el salario completo: lo mismo que paga la liquidación.
    expect(integral.vacation).toBe(1_041_666.67);
    expect(integral.total).toBe(integral.vacation);

    const ordinary = provisions('ordinary');
    expect(ordinary.vacation).toBe(1_041_666.67);
    expect(ordinary.severance).toBeCloseTo(25_000_000 * rules.severance_rate, 2);
    expect(ordinary.severance_interest).toBeCloseTo((ordinary.severance * rules.severance_interest_rate) / 12, 2);
    expect(ordinary.bonus).toBeCloseTo(25_000_000 * rules.bonus_rate, 2);
  });
});

describe('PayrollCalculationService — commercial month days and advances on recalculation', () => {
  const rules = COLOMBIAN_PAYROLL_DEFAULTS_2026;
  const employee_row = () => ({
    id: 700,
    base_salary: new Prisma.Decimal(2_300_000),
    arl_risk_level: 1,
    salary_type: 'ordinary',
  });

  const build = (advances: any) => {
    const created_items: any[] = [];
    const tx = {
      payroll_items: {
        deleteMany: jest.fn().mockResolvedValue({}),
        create: jest.fn().mockImplementation(({ data }: any) => {
          created_items.push(data);
          return Promise.resolve({ id: 900 + created_items.length, ...data });
        }),
      },
      payroll_runs: { update: jest.fn().mockResolvedValue({}) },
    };
    const prisma: any = {
      employees: { findMany: jest.fn().mockResolvedValue([employee_row()]) },
      payroll_runs: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 55, accounting_entity_id: 9 }),
      },
      payroll_novelties: { findMany: jest.fn().mockResolvedValue([]) },
      payroll_items: { findFirst: jest.fn().mockResolvedValue({ id: 901 }) },
      withoutScope: jest.fn().mockReturnValue({
        employee_fiscal_profiles: { findMany: jest.fn().mockResolvedValue([]) },
      }),
      $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
    };
    const service = new PayrollCalculationService(
      prisma,
      advances,
      {
        getUvtValueForYear: jest.fn().mockResolvedValue(52374),
        getSalaryTable: jest.fn().mockResolvedValue(null),
      } as any,
      {
        findPendingForPeriod: jest.fn().mockResolvedValue([]),
        attachToRun: jest.fn().mockResolvedValue(undefined),
        releaseFromRun: jest.fn().mockResolvedValue(undefined),
      } as any,
    );
    return { service, created_items, prisma, tx };
  };

  const idleAdvances = () => ({
    calculateDeductionForPayroll: jest.fn().mockResolvedValue(0),
    applyPayrollDeduction: jest.fn(),
    revertDeductionsForRun: jest.fn().mockResolvedValue(undefined),
  });

  const workedDays = async (start: string, end: string) => {
    const { service, created_items } = build(idleAdvances());
    await service.calculateForRun(
      55,
      new Date(start),
      new Date(end),
      null,
      rules,
    );
    return created_items[0].worked_days;
  };

  it('pays a full February (28 days) as 30 commercial days', async () => {
    expect(await workedDays('2026-02-01', '2026-02-28')).toBe(30);
  });

  it('pays a full leap February (29 days) as 30 commercial days', async () => {
    expect(await workedDays('2028-02-01', '2028-02-29')).toBe(30);
  });

  it('pays a full 31-day month as 30 days and keeps partial periods', async () => {
    expect(await workedDays('2026-01-01', '2026-01-31')).toBe(30);
    expect(await workedDays('2026-06-01', '2026-06-30')).toBe(30);
    expect(await workedDays('2026-02-01', '2026-02-15')).toBe(15);
    expect(await workedDays('2026-03-16', '2026-03-31')).toBe(15);
  });

  it('gives back the advance deducted by the previous calculation before deducting again (N-08)', async () => {
    const state = { pending: 1_000_000, applied_by_run: 0 };
    const advances = {
      calculateDeductionForPayroll: jest
        .fn()
        .mockImplementation(async () => Math.min(200_000, state.pending)),
      applyPayrollDeduction: jest
        .fn()
        .mockImplementation(async (_e: number, _i: number, amount: number) => {
          state.pending -= amount;
          state.applied_by_run += amount;
        }),
      revertDeductionsForRun: jest.fn().mockImplementation(async () => {
        state.pending += state.applied_by_run;
        state.applied_by_run = 0;
      }),
    };
    const { service, created_items } = build(advances);
    const period = [new Date('2026-06-01'), new Date('2026-06-30')] as const;

    await service.calculateForRun(55, period[0], period[1], null, rules);
    await service.calculateForRun(55, period[0], period[1], null, rules);

    expect(state.pending).toBe(800_000); // one installment, not two
    expect(created_items.map((i) => i.deductions.advance_deduction)).toEqual([
      200_000, 200_000,
    ]);
    expect(advances.revertDeductionsForRun).toHaveBeenCalledWith(55);
    expect(
      advances.revertDeductionsForRun.mock.invocationCallOrder[1],
    ).toBeLessThan(
      advances.calculateDeductionForPayroll.mock.invocationCallOrder[1],
    );
  });

  it('QUI-1399: si un anticipo cambió mientras se calculaba, la corrida vuelve a borrador', async () => {
    const advances = {
      ...idleAdvances(),
      calculateDeductionForPayroll: jest.fn().mockResolvedValue(200_000),
      applyPayrollDeduction: jest.fn().mockResolvedValue(50_000),
    };
    const { service, prisma } = build(advances);
    prisma.payroll_runs.updateMany = jest.fn();

    await expect(
      service.calculateForRun(
        55,
        new Date('2026-06-01'),
        new Date('2026-06-30'),
        null,
        rules,
      ),
    ).rejects.toMatchObject({ errorCode: 'PAYROLL_ADVANCE_CHANGED_001' });
    // Una vez al empezar y otra para devolver lo que alcanzó a descontar.
    expect(advances.revertDeductionsForRun).toHaveBeenCalledTimes(2);
    expect(prisma.payroll_runs.updateMany).toHaveBeenCalledWith({
      where: { id: 55, status: 'calculated' },
      data: { status: 'draft' },
    });
  });

  it('revertAdvanceDeductions (used by cancel) delegates to the advances service', async () => {
    const advances = idleAdvances();
    const { service } = build(advances);

    await service.revertAdvanceDeductions(77);

    expect(advances.revertDeductionsForRun).toHaveBeenCalledWith(77);
  });

  it('FV3 · TV3: previewForPeriod no escribe y da los mismos empleados y totales que calculateForRun', async () => {
    const advances = {
      calculateDeductionForPayroll: jest.fn().mockResolvedValue(150_000),
      applyPayrollDeduction: jest.fn(),
      revertDeductionsForRun: jest.fn().mockResolvedValue(undefined),
    };
    const { service, created_items, prisma, tx } = build(advances);
    const period = [new Date('2026-06-01'), new Date('2026-06-30')] as const;

    const preview = await service.previewForPeriod({
      period_start: period[0],
      period_end: period[1],
      store_id: null,
      accounting_entity_id: 9,
      rules,
    });

    // Sin escrituras: ni transacción, ni anticipos aplicados o devueltos.
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.payroll_items.create).not.toHaveBeenCalled();
    expect(tx.payroll_runs.update).not.toHaveBeenCalled();
    expect(advances.applyPayrollDeduction).not.toHaveBeenCalled();
    expect(advances.revertDeductionsForRun).not.toHaveBeenCalled();
    expect(preview.employees.map((e) => e.id)).toEqual([700]);

    await service.calculateForRun(55, period[0], period[1], null, rules);
    const persisted = tx.payroll_runs.update.mock.calls[0][0].data;
    expect(created_items[0].net_pay.toNumber()).toBe(preview.calculations[0].net_pay);
    expect(persisted.total_net_pay.toNumber()).toBe(preview.totals.total_net_pay);
    expect(persisted.total_earnings.toNumber()).toBe(preview.totals.total_earnings);
    expect(persisted.total_deductions.toNumber()).toBe(preview.totals.total_deductions);
    expect(persisted.total_employer_costs.toNumber()).toBe(
      preview.totals.total_employer_costs,
    );
    expect(preview.calculations[0].deductions.advance_deduction).toBe(150_000);
  });
});
