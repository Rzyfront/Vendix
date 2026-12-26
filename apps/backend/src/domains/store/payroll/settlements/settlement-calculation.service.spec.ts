import { readFileSync } from 'fs';
import { join } from 'path';
import {
  SETTLEMENT_CALCULATION_VERSION,
  SettlementCalculationService,
} from './settlement-calculation.service';
import { COLOMBIAN_PAYROLL_DEFAULTS_2026 } from '../calculation/colombian-rules';

// The screen hides «Aprobar» with its own copy of the version (QUI-1126).
describe('SETTLEMENT_CALCULATION_VERSION', () => {
  it('matches the copy the frontend uses to ask for a recalculation', () => {
    const labels = readFileSync(
      join(
        __dirname,
        '../../../../../../frontend/src/app/private/modules/store/payroll/components/settlements/settlement-labels.ts',
      ),
      'utf8',
    );
    const copy = /CURRENT_SETTLEMENT_FORMULA = (\d+);/.exec(labels)?.[1];

    expect(Number(copy)).toBe(SETTLEMENT_CALCULATION_VERSION);
  });
});

describe('SettlementCalculationService — final settlement (N-09)', () => {
  const rules = COLOMBIAN_PAYROLL_DEFAULTS_2026;
  const service = new SettlementCalculationService();

  // 6 years of seniority, leaves on 2026-06-30 with 20 unpaid salary days.
  const base = {
    base_salary: 3_000_000,
    hire_date: new Date('2020-01-15'),
    termination_date: new Date('2026-06-30'),
    termination_reason: 'resignation',
    contract_type: 'indefinite',
    rules,
    pending_salary_days: 20,
  };

  it('deducts health+pension only on the salary base, never on prestaciones', () => {
    const calc = service.calculateSettlement(base);

    // 2,000,000 of salary + 249,095 / 30 x 20 of transport subsidy.
    expect(calc.pending_salary).toBe(2_166_063.33);
    // Salary base = 2,000,000 -> 4% health + 4% pension.
    expect(calc.detail.deductible_base).toBe(2_000_000);
    expect(calc.health_deduction).toBe(80_000);
    expect(calc.pension_deduction).toBe(80_000);
    expect(calc.total_deductions).toBe(160_000);
    expect(calc.net_settlement).toBe(calc.gross_settlement - 160_000);
  });

  it('computes cesantias and interest over the current period only (since 1-Jan)', () => {
    const calc = service.calculateSettlement(base);

    // Jan 1 - Jun 30 = 180 days, not the 2,326 days of seniority.
    // Base = 3,000,000 + 249,095 of transport subsidy (up to 2 SMMLV).
    expect(calc.severance).toBe(1_624_547.5);
    expect(calc.severance_interest).toBe(97_472.85); // x 180 x 12% / 360
    expect(calc.bonus).toBe(1_624_547.5);
    // Vacation never carries the subsidy.
    expect(calc.vacation).toBe(9_691_666.67);
  });

  it('starts the current period on the hire date when hired this year', () => {
    const calc = service.calculateSettlement({
      ...base,
      hire_date: new Date('2026-04-01'),
      pending_salary_days: 0,
    });

    // Apr 1 - Jun 30 = 90 days.
    expect(calc.severance).toBe(812_273.75);
    expect(calc.severance_interest).toBe(24_368.21);
    expect(calc.total_deductions).toBe(0);
  });

  it('keeps enjoyed vacation (SS base) apart from vacation compensated in money', () => {
    const calc = service.calculateSettlement({
      ...base,
      enjoyed_vacation_days: 10,
    });

    expect(calc.vacation_enjoyed).toBe(1_000_000);
    expect(calc.vacation).toBe(9_691_666.67); // compensated, unchanged
    expect(calc.detail.deductible_base).toBe(3_000_000);
    expect(calc.health_deduction).toBe(120_000);
    expect(calc.pension_deduction).toBe(120_000);
  });

  it('does not deduct SS on the indemnification (existing behavior)', () => {
    const calc = service.calculateSettlement({
      ...base,
      termination_reason: 'without_just_cause',
      pending_salary_days: 0,
    });

    expect(calc.indemnification).toBeGreaterThan(0);
    expect(calc.total_deductions).toBe(0);
    expect(calc.gross_settlement).toBeCloseTo(
      calc.severance +
        calc.severance_interest +
        calc.bonus +
        calc.vacation +
        calc.indemnification,
      2,
    );
  });

  it('counts a termination on the last day of February as day 30', () => {
    const calc = service.calculateSettlement({
      ...base,
      hire_date: new Date('2020-01-15'),
      termination_date: new Date('2026-02-28'),
      pending_salary_days: 0,
    });

    // Jan 1 - Feb 28 = 60 commercial days.
    expect(calc.severance).toBe(541_515.83);
  });
});
