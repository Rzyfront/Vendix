import { SettlementCalculationService } from '../../store/payroll/settlements/settlement-calculation.service';
import { COLOMBIAN_PAYROLL_DEFAULTS_2026 } from '../../store/payroll/calculation/colombian-rules';
import {
  SettlementAuditInput,
  SettlementConcepts,
  computeExpectedSettlement,
  diffSettlement,
} from './settlement-differences.calc';

describe('QUI-1126 · settlement differences (read-only)', () => {
  const rules = COLOMBIAN_PAYROLL_DEFAULTS_2026; // SMMLV 1.423.500, aux. 200.000
  const live = new SettlementCalculationService();

  // 3M > 2 SMMLV (no transport aid), resignation (no indemnification), no
  // vacations enjoyed, ordinary salary: none of the four defects applies.
  const untouched: SettlementAuditInput = {
    base_salary: 3_000_000,
    hire_date: new Date('2020-01-15'),
    termination_date: new Date('2026-06-30'),
    termination_reason: 'voluntary_resignation',
    contract_type: 'indefinite',
    salary_type: 'ordinary',
    enjoyed_vacation_days: 0,
    rules,
  };

  function paidByLiveCalculation(input: SettlementAuditInput): SettlementConcepts {
    const calc = live.calculateSettlement({
      base_salary: input.base_salary,
      hire_date: input.hire_date,
      termination_date: input.termination_date,
      termination_reason: input.termination_reason,
      contract_type: input.contract_type,
      contract_end_date: input.contract_end_date ?? undefined,
      rules,
    });
    return {
      severance: calc.severance,
      severance_interest: calc.severance_interest,
      bonus: calc.bonus,
      vacation: calc.vacation,
      indemnification: calc.indemnification,
    };
  }

  it('shows zero difference when no defect applies to the settlement', () => {
    const expected = computeExpectedSettlement(untouched);
    const diff = diffSettlement(paidByLiveCalculation(untouched), expected.concepts);

    expect(expected.defects).toEqual([]);
    expect(diff.difference.total).toBe(0);
    expect(diff.paid.total).toBe(diff.expected.total);
  });

  it('1 · adds the transport aid to the cesantías, interest and prima base', () => {
    const input = { ...untouched, base_salary: 1_423_500 };
    const expected = computeExpectedSettlement(input);
    const diff = diffSettlement(paidByLiveCalculation(input), expected.concepts);

    // Jan 1 - Jun 30 = 180 days on (1.423.500 + 200.000).
    expect(expected.defects).toEqual(['transport_aid']);
    expect(expected.concepts.severance).toBe(811_750);
    expect(diff.difference.severance).toBe(100_000);
    expect(diff.difference.bonus).toBe(100_000);
    expect(diff.difference.severance_interest).toBe(6_000);
    // Vacation never includes the transport aid.
    expect(diff.difference.vacation).toBe(0);
    expect(diff.difference.total).toBe(206_000);
  });

  it('2 · salario integral gets no cesantías, interest nor prima', () => {
    const input = { ...untouched, base_salary: 25_000_000, salary_type: 'integral' };
    const paid = paidByLiveCalculation(input);
    const expected = computeExpectedSettlement(input);
    const diff = diffSettlement(paid, expected.concepts);

    expect(expected.defects).toEqual(['integral_salary']);
    expect(expected.concepts.severance).toBe(0);
    expect(expected.concepts.severance_interest).toBe(0);
    expect(expected.concepts.bonus).toBe(0);
    expect(diff.difference.total).toBe(
      -(paid.severance + paid.severance_interest + paid.bonus),
    );
    expect(diff.difference.vacation).toBe(0);
  });

  it('3 · subtracts the vacation days already enjoyed', () => {
    const input = { ...untouched, enjoyed_vacation_days: 15 };
    const expected = computeExpectedSettlement(input);
    const diff = diffSettlement(paidByLiveCalculation(input), expected.concepts);

    expect(expected.defects).toEqual(['enjoyed_vacation']);
    // 15 days x 3.000.000 / 30 = 1.500.000 overpaid.
    expect(diff.difference.vacation).toBe(-1_500_000);
    expect(diff.difference.total).toBe(-1_500_000);
  });

  it('3 · never makes the compensated vacation negative', () => {
    const expected = computeExpectedSettlement({ ...untouched, enjoyed_vacation_days: 9_999 });
    expect(expected.concepts.vacation).toBe(0);
  });

  it('4 · pays the additional years of indemnification proportionally', () => {
    // 2026-01-15 .. 2027-07-14 = 540 days = 1,5 years.
    const input: SettlementAuditInput = {
      ...untouched,
      hire_date: new Date('2026-01-15'),
      termination_date: new Date('2027-07-14'),
      termination_reason: 'without_just_cause',
    };
    const expected = computeExpectedSettlement(input);
    const diff = diffSettlement(paidByLiveCalculation(input), expected.concepts);

    expect(expected.defects).toEqual(['indemnification_rounding']);
    // 100.000/day x (30 + 0,5 x 20) = 4.000.000 vs 5.000.000 paid (ceil to 1 year).
    expect(expected.concepts.indemnification).toBe(4_000_000);
    expect(diff.difference.indemnification).toBe(-1_000_000);
  });

  it('4 · whole years produce no indemnification difference', () => {
    const input: SettlementAuditInput = {
      ...untouched,
      hire_date: new Date('2024-07-15'),
      termination_date: new Date('2026-07-14'),
      termination_reason: 'without_just_cause',
    };
    const expected = computeExpectedSettlement(input);
    const diff = diffSettlement(paidByLiveCalculation(input), expected.concepts);

    expect(expected.defects).toEqual([]);
    expect(diff.difference.indemnification).toBe(0);
  });

  it('keeps fixed-term and obra-labor indemnification equal to the live calculation', () => {
    for (const contract_type of ['fixed_term', 'obra_labor']) {
      const input: SettlementAuditInput = {
        ...untouched,
        contract_type,
        termination_reason: 'without_just_cause',
        contract_end_date: new Date('2026-12-31'),
      };
      const diff = diffSettlement(
        paidByLiveCalculation(input),
        computeExpectedSettlement(input).concepts,
      );
      expect(diff.difference.total).toBe(0);
    }
  });
});
