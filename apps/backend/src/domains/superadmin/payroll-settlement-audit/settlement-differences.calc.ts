/**
 * QUI-1126 · Read-only "what the final settlement should have paid" engine.
 *
 * The live settlement calculation (store/payroll/settlements) carries four
 * verified defects. Per Rafael's decision the CALCULATION AND THE DATA ARE NOT
 * TOUCHED until the accountant validates the differences, so this module
 * recomputes each settlement with the four defects corrected and compares it
 * against what was stored (= what was paid). Nothing here writes anything.
 *
 * Corrections applied (and only these):
 *  1. Cesantías, their interest and prima include the transport aid in their
 *     base when the employee earns up to `transport_subsidy_threshold` SMMLV.
 *  2. Salario integral: no cesantías, interest nor prima (already inside the
 *     prestational factor).
 *  3. Vacation compensated in money subtracts the vacation days already
 *     enjoyed.
 *  4. Indefinite-term indemnification pays the additional years
 *     proportionally (no rounding up).
 *
 * Every other rule is identical to the live calculation, so a settlement whose
 * employee is not touched by any defect shows zero difference.
 */
import { commercialDaysInclusive } from '../../store/payroll/calculation/colombian-rules';

export type SettlementDefect =
  | 'transport_aid'
  | 'integral_salary'
  | 'enjoyed_vacation'
  | 'indemnification_rounding';

export const SETTLEMENT_DEFECT_LABELS: Record<SettlementDefect, string> = {
  transport_aid: 'Auxilio de transporte en la base',
  integral_salary: 'Salario integral sin prestaciones',
  enjoyed_vacation: 'Vacaciones ya disfrutadas',
  indemnification_rounding: 'Indemnización proporcional',
};

export const SETTLEMENT_CONCEPTS = [
  'severance',
  'severance_interest',
  'bonus',
  'vacation',
  'indemnification',
] as const;

export type SettlementConcept = (typeof SETTLEMENT_CONCEPTS)[number];

export type SettlementConcepts = Record<SettlementConcept, number>;

export interface SettlementAuditRules {
  minimum_wage: number;
  transport_subsidy: number;
  transport_subsidy_threshold: number;
  severance_interest_rate: number;
}

export interface SettlementAuditInput {
  base_salary: number;
  hire_date: Date;
  termination_date: Date;
  termination_reason: string;
  contract_type: string;
  contract_end_date?: Date | null;
  salary_type: string;
  /** Vacation days enjoyed during the employment (applied novelties + the ones paid in the settlement). */
  enjoyed_vacation_days: number;
  rules: SettlementAuditRules;
}

export interface ExpectedSettlement {
  concepts: SettlementConcepts;
  /** Defects that change THIS settlement (may be empty). */
  defects: SettlementDefect[];
  detail: {
    transport_aid_in_base: number;
    enjoyed_vacation_days: number;
    years_worked: number;
  };
}

export interface SettlementDifference {
  paid: SettlementConcepts & { total: number };
  expected: SettlementConcepts & { total: number };
  /** expected - paid: positive = owed to the employee, negative = overpaid. */
  difference: SettlementConcepts & { total: number };
}

const OBRA_LABOR_MIN_DAYS = 15;

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Same 30/360 day count as the live settlement calculation. */
function days360(start: Date, end: Date): number {
  return Math.max(commercialDaysInclusive(new Date(start), new Date(end)), 1);
}

function semesterStart(termination_date: Date): Date {
  const year = termination_date.getUTCFullYear();
  return termination_date.getUTCMonth() < 6
    ? new Date(Date.UTC(year, 0, 1))
    : new Date(Date.UTC(year, 6, 1));
}

export function computeExpectedSettlement(
  input: SettlementAuditInput,
): ExpectedSettlement {
  const {
    base_salary,
    hire_date,
    termination_date,
    termination_reason,
    contract_type,
    contract_end_date,
    rules,
  } = input;
  const defects: SettlementDefect[] = [];
  const is_integral = input.salary_type === 'integral';
  const enjoyed = Math.max(Number(input.enjoyed_vacation_days) || 0, 0);

  const days_worked = days360(hire_date, termination_date);
  const year_start = new Date(Date.UTC(termination_date.getUTCFullYear(), 0, 1));
  const days_in_year = days360(
    hire_date > year_start ? hire_date : year_start,
    termination_date,
  );
  const sem_start = semesterStart(termination_date);
  const days_in_semester = days360(
    hire_date > sem_start ? hire_date : sem_start,
    termination_date,
  );

  // 1 + 2. Prestational base: salary + transport aid (up to the threshold);
  // salario integral receives no cesantías / interest / prima at all.
  let severance = 0;
  let severance_interest = 0;
  let bonus = 0;
  let transport_aid_in_base = 0;
  if (is_integral) {
    defects.push('integral_salary');
  } else {
    const qualifies =
      rules.transport_subsidy > 0 &&
      base_salary <= rules.minimum_wage * rules.transport_subsidy_threshold;
    if (qualifies) {
      transport_aid_in_base = rules.transport_subsidy;
      defects.push('transport_aid');
    }
    const prestational_base = base_salary + transport_aid_in_base;
    severance = round((prestational_base * days_in_year) / 360);
    severance_interest = round(
      (severance * rules.severance_interest_rate * days_in_year) / 360,
    );
    bonus = round((prestational_base * days_in_semester) / 360);
  }

  // 3. Vacation compensated = earned (15 days per 360) minus days enjoyed.
  const earned_vacation = (base_salary * days_worked) / 720;
  const enjoyed_value = (base_salary / 30) * enjoyed;
  const vacation = round(Math.max(earned_vacation - enjoyed_value, 0));
  if (enjoyed > 0) defects.push('enjoyed_vacation');

  // 4. Indemnification (Art. 64 CST) with proportional additional years.
  const years_worked = days_worked / 360;
  let indemnification = 0;
  if (termination_reason === 'without_just_cause') {
    const daily = base_salary / 30;
    switch (contract_type) {
      case 'fixed_term':
        indemnification = contract_end_date
          ? round(daily * days360(termination_date, contract_end_date))
          : 0;
        break;
      case 'obra_labor': {
        const remaining = contract_end_date
          ? Math.max(days360(termination_date, contract_end_date), OBRA_LABOR_MIN_DAYS)
          : OBRA_LABOR_MIN_DAYS;
        indemnification = round(daily * remaining);
        break;
      }
      case 'apprentice':
      case 'service':
        indemnification = 0;
        break;
      case 'indefinite':
      default: {
        const high = base_salary > rules.minimum_wage * 10;
        const first_year = high ? 20 : 30;
        const per_year = high ? 15 : 20;
        const additional_years = Math.max(years_worked - 1, 0);
        if (!Number.isInteger(additional_years)) {
          defects.push('indemnification_rounding');
        }
        indemnification = round(daily * (first_year + additional_years * per_year));
      }
    }
  }

  return {
    concepts: { severance, severance_interest, bonus, vacation, indemnification },
    defects,
    detail: {
      transport_aid_in_base,
      enjoyed_vacation_days: enjoyed,
      years_worked: round(years_worked),
    },
  };
}

function withTotal(concepts: SettlementConcepts): SettlementConcepts & { total: number } {
  const total = round(SETTLEMENT_CONCEPTS.reduce((sum, key) => sum + concepts[key], 0));
  return { ...concepts, total };
}

/** Paid (stored) vs expected per concept; deductions are not touched by the defects. */
export function diffSettlement(
  paid: SettlementConcepts,
  expected: SettlementConcepts,
): SettlementDifference {
  const difference = {} as SettlementConcepts;
  for (const key of SETTLEMENT_CONCEPTS) {
    difference[key] = round(expected[key] - paid[key]);
  }
  return {
    paid: withTotal(paid),
    expected: withTotal(expected),
    difference: withTotal(difference),
  };
}
