export interface SettlementConceptValues {
  severance: number;
  severance_interest: number;
  bonus: number;
  vacation: number;
  indemnification: number;
  total: number;
}

export interface SettlementDifferenceRow {
  settlement_id: number;
  settlement_number: string;
  status: string;
  status_label: string;
  organization_id: number;
  organization_name: string;
  store_name: string;
  employee_id: number;
  employee_name: string;
  employee_document: string;
  termination_date: string;
  termination_reason_label: string;
  salary_type_label: string;
  base_salary: number;
  enjoyed_vacation_days: number;
  paid: SettlementConceptValues;
  expected: SettlementConceptValues;
  difference: SettlementConceptValues;
  direction: 'owed' | 'overpaid' | 'none';
  direction_label: string;
  defects: string[];
  defects_label: string;
}

export interface SettlementDifferenceEmployeeRow {
  organization_name: string;
  employee_name: string;
  employee_document: string;
  settlements: number;
  paid_total: number;
  expected_total: number;
  difference_total: number;
  direction_label: string;
}

export interface SettlementDifferencesSummary {
  settlements: number;
  employees: number;
  with_difference: number;
  owed_count: number;
  owed_total: number;
  overpaid_count: number;
  overpaid_total: number;
  paid_total: number;
  expected_total: number;
  net_difference: number;
  truncated: boolean;
}

export interface SettlementDifferencesReport {
  rows: SettlementDifferenceRow[];
  by_employee: SettlementDifferenceEmployeeRow[];
  summary: SettlementDifferencesSummary;
}

export interface SettlementDifferencesQuery {
  date_from?: string;
  date_to?: string;
  include_pending?: boolean;
}
