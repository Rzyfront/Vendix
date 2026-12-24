export type SettlementConcept =
  | 'severance'
  | 'severance_interest'
  | 'bonus'
  | 'vacation'
  | 'pending_salary'
  | 'indemnification'
  | 'health_deduction'
  | 'pension_deduction';

/** How one amount was obtained, written for the person who reads the screen. */
export interface SettlementCalculationStep {
  concept: SettlementConcept;
  amount: number;
  /** Operation with its real figures, or why the concept is zero. */
  explanation: string;
  /** Rule that supports it (e.g. "CST art. 249 y 253"). */
  legal_basis: string;
}

/**
 * Snapshot stored in `payroll_settlements.calculation_detail`. Settlements
 * created before `calculation_version` 2 do not carry steps nor warnings.
 */
export interface SettlementCalculationDetail {
  calculation_version: number;
  base_salary: number;
  salary_type: string;
  hire_date: string;
  termination_date: string;
  termination_reason: string;
  contract_type: string;
  /** End date typed for this settlement; null when the employee record rules. */
  contract_end_date: string | null;
  days_in_year: number;
  days_in_semester: number;
  pending_salary_days: number;
  /** Part of `pending_salary` that is transport subsidy (own account). */
  pending_transport_subsidy: number;
  enjoyed_vacation_days: number;
  /** Vacation days typed by the user; null when they come from the payroll. */
  vacation_days_taken_input: number | null;
  vacation_days_taken: number;
  vacation_days_accrued: number;
  vacation_days_pending: number;
  minimum_wage: number;
  transport_subsidy: number;
  legal_values_source: string | null;
  severance_base: number;
  bonus_base: number;
  vacation_base: number;
  indemnification_base: number;
  indemnification_days: number;
  deductible_base: number;
  health_rate: number;
  pension_rate: number;
  steps: SettlementCalculationStep[];
  warnings: string[];
}

export interface SettlementCalculation {
  days_worked: number;
  days_in_semester: number;
  severance: number;
  severance_interest: number;
  bonus: number;
  vacation: number;
  /** Vacation days enjoyed but unpaid (salary, SS base); 0 when none. */
  vacation_enjoyed: number;
  /** Unpaid salary days, plus their transport subsidy when it applies. */
  pending_salary: number;
  indemnification: number;
  gross_settlement: number;
  health_deduction: number;
  pension_deduction: number;
  total_deductions: number;
  net_settlement: number;
  detail: SettlementCalculationDetail;
}
