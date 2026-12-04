import { SettlementCalculationService } from './settlement-calculation.service';
import { COLOMBIAN_PAYROLL_DEFAULTS_2026 } from '../calculation/colombian-rules';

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

    expect(calc.pending_salary).toBe(2_000_000);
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
    expect(calc.severance).toBe(1_500_000);
    expect(calc.severance_interest).toBe(90_000); // 1.5M x 180 x 12% / 360
    // Prima of the semester and vacation compensated keep their formulas.
    expect(calc.bonus).toBe(1_500_000);
    expect(calc.vacation).toBe(9_691_666.67);
  });

  it('starts the current period on the hire date when hired this year', () => {
    const calc = service.calculateSettlement({
      ...base,
      hire_date: new Date('2026-04-01'),
      pending_salary_days: 0,
    });

    // Apr 1 - Jun 30 = 90 days.
    expect(calc.severance).toBe(750_000);
    expect(calc.severance_interest).toBe(22_500);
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
    expect(calc.gross_settlement).toBe(
      calc.severance +
        calc.severance_interest +
        calc.bonus +
        calc.vacation +
        calc.indemnification,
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
    expect(calc.severance).toBe(500_000);
  });
});
