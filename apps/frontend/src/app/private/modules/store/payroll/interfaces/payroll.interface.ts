import type { PayExpenseDto } from '../../expenses/interfaces/expense.interface';
import { OrganizationOwnership } from '../../../../../shared/utils/organization-owned.util';
export interface Employee {
  id: number;
  organization_id: number;
  employee_stores?: {
    id: number;
    store_id: number;
    is_primary: boolean;
    status: string;
    store: { id: number; name: string };
  }[];
  employee_code: string;
  first_name: string;
  last_name: string;
  document_type: string;
  document_number: string;
  birth_date?: string | null;
  gender?: 'male' | 'female' | 'other' | null;
  hire_date: string;
  contract_end_date?: string | null;
  termination_date?: string;
  status: 'active' | 'inactive' | 'terminated';
  contract_type: 'indefinite' | 'fixed_term' | 'service' | 'apprentice' | 'obra_labor';
  salary_type?: 'ordinary' | 'integral';
  position?: string;
  department?: string;
  cost_center?: 'operational' | 'administrative' | 'sales';
  /** FV6 fix1: centro de costo de la tienda. */
  cost_center_id?: number | null;
  cost_center_ref?: Pick<CostCenter, 'id' | 'code' | 'name' | 'kind' | 'is_active'> | null;
  base_salary: number;
  payment_frequency: 'monthly' | 'biweekly' | 'weekly';
  bank_name?: string;
  bank_account_number?: string;
  health_provider?: string;
  pension_fund?: string;
  arl_risk_level?: number;
  severance_fund?: string;
  compensation_fund?: string;
  user_id?: number;
  user?: { id: number; first_name: string; last_name: string; email: string; };
  created_at: string;
  updated_at: string;
}

export interface PayrollRun {
  id: number;
  organization_id: number;
  store_id?: number;
  payroll_number: string;
  status: 'draft' | 'calculated' | 'approved' | 'sent' | 'accepted' | 'rejected' | 'paid' | 'cancelled';
  frequency: 'monthly' | 'biweekly' | 'weekly';
  period_start: string;
  period_end: string;
  payment_date?: string;
  total_earnings: number;
  total_deductions: number;
  total_employer_costs: number;
  total_net_pay: number;
  /** Set once the run's expense is booked in accounting. */
  accounting_entry_id?: number | null;
  /** Rules snapshot; `withholdings_booked` marks withholdings already recorded. */
  applied_rules?: { withholdings_booked?: boolean } | null;
  /** DIAN identifiers: a transmitted run can no longer be reverted. */
  cune?: string | null;
  dian_status?: string;
  send_status?: string;
  /** FQ3 r2 · P2-2: number of the reversal entry «Revertir aprobación» posted. */
  reversal_entry_number?: string | null;
  /**
   * DT-41 · FQ3 r1: backend rule «transmits electronic payroll» = plan
   * includes it AND the DIAN payroll enablement is active. Absent only on
   * list rows; the detail and every state change carry it.
   */
  can_transmit?: boolean;
  /**
   * QUI-1125 · DT-88: approved before Vendix booked the labor withholding and
   * not regularized yet: it cannot be marked as paid until the accountant
   * uses «Regularizar retención» (a run already paid can be regularized
   * retroactively). Absent on list rows.
   */
  withholdings_regularization_required?: boolean;
  /**
   * QUI-1125 · DT-88: the withholding tracking cutoff cannot be read, so the
   * run cannot be paid nor regularized until support fixes it.
   */
  withholdings_cutoff_unverifiable?: boolean;
  /**
   * QUI-1417: the withholding should already be in the declaration and it is
   * not. Paying the run retries it; once paid nothing does. Absent on list rows.
   */
  withholdings_pending?: boolean;
  /** Accounting side effects that did not complete (e.g. labor withholding). */
  accounting_warnings?: string[];
  items?: PayrollItem[];
  created_at: string;
  updated_at: string;
}

export interface PayrollItem {
  id: number;
  payroll_run_id: number;
  employee_id: number;
  employee?: Employee;
  base_salary: number;
  worked_days: number;
  /**
   * Earnings JSON. Besides flat numeric keys it may carry detail arrays
   * (overtime, vacations, disabilities, licenses, bonuses) and a numeric
   * commissions key — same shapes persisted by the backend calculation.
   */
  earnings: PayrollItemEarnings;
  deductions: PayrollItemDeductions;
  employer_costs: Record<string, number>;
  provisions?: Record<string, number> | null;
  total_earnings: number;
  total_deductions: number;
  total_employer_costs: number;
  net_pay: number;
  /** Última respuesta de la DIAN para este empleado. */
  provider_response?: DianItemResult | null;
}

export interface OvertimeEarningDetail {
  type: string;
  hours: number;
  percentage: number;
  amount: number;
}

export interface VacationEarningDetail {
  start_date: string;
  end_date: string;
  quantity: number;
  payment: number;
}

export interface DisabilityEarningDetail {
  start_date: string;
  end_date: string;
  quantity: number;
  type: number;
  payment: number;
}

export interface LicenseEarningDetail {
  start_date: string;
  end_date: string;
  quantity: number;
  type: string;
  payment: number;
}

export interface BonusEarningDetail {
  taxable: number;
  non_taxable: number;
}

export interface PayrollItemEarnings {
  base_salary?: number;
  transport_subsidy?: number;
  overtime?: OvertimeEarningDetail[];
  vacations?: VacationEarningDetail[];
  disabilities?: DisabilityEarningDetail[];
  licenses?: LicenseEarningDetail[];
  bonuses?: BonusEarningDetail[];
  commissions?: number;
  total?: number;
  [key: string]: unknown;
}

/** Detalle retefuente art. 383 ET procedimiento 1 (opcional en runs históricos). */
export interface RetentionDetails {
  retention: number;
  base_depurada: number;
  base_uvt: number;
  exempt_amount: number;
  marginal_rate: number;
  uvt_value: number;
  method: 'art383_proc1';
}

export interface PayrollItemDeductions {
  health?: number;
  pension?: number;
  retention?: number;
  advance_deduction?: number;
  other_deductions?: Array<{ description: string; amount: number }>;
  retention_details?: RetentionDetails;
  total?: number;
  [key: string]: unknown;
}

// Payroll Rules (configurable per year)
export interface PayrollRules {
  health_employee_rate: number;
  pension_employee_rate: number;
  health_employer_rate: number;
  pension_employer_rate: number;
  arl_rates: Record<number, number>;
  sena_rate: number;
  icbf_rate: number;
  compensation_fund_rate: number;
  minimum_wage: number;
  transport_subsidy: number;
  transport_subsidy_threshold: number;
  retention_exempt_threshold: number;
  severance_rate: number;
  severance_interest_rate: number;
  vacation_rate: number;
  bonus_rate: number;
  days_per_month: number;
  days_per_year: number;
}

export interface PayrollRulesYearsResponse {
  years: string[];
  default_year: string;
}

// DTOs
export interface CreateEmployeeDto {
  employee_code?: string;
  first_name: string;
  last_name: string;
  document_type: string;
  document_number: string;
  birth_date?: string | null;
  gender?: 'male' | 'female' | 'other' | null;
  hire_date: string;
  contract_end_date?: string | null;
  contract_type: 'indefinite' | 'fixed_term' | 'service' | 'apprentice' | 'obra_labor';
  salary_type?: 'ordinary' | 'integral';
  position?: string;
  department?: string;
  cost_center?: 'operational' | 'administrative' | 'sales';
  cost_center_id?: number | null;
  base_salary: number;
  payment_frequency: 'monthly' | 'biweekly' | 'weekly';
  bank_name?: string;
  bank_account_number?: string;
  health_provider?: string;
  pension_fund?: string;
  arl_risk_level?: number;
  severance_fund?: string;
  compensation_fund?: string;
  user_id?: number;
  associate_if_exists?: boolean;
}

export interface ExistingEmployeePayload {
  id: number;
  full_name: string;
  document_number: string;
  primary_store_name: string | null;
}

export interface AvailableUser {
  id: number;
  first_name: string;
  last_name: string;
  email: string;
  document_type?: string;
  document_number?: string;
}

export interface UpdateEmployeeDto extends Partial<CreateEmployeeDto> {
  status?: 'active' | 'inactive';
}

export interface QueryEmployeeDto {
  search?: string;
  page?: number;
  limit?: number;
  sort_by?: string;
  sort_order?: 'asc' | 'desc';
  status?: string;
  department?: string;
}

export interface CreatePayrollRunDto {
  frequency: 'monthly' | 'biweekly' | 'weekly';
  period_start: string;
  period_end: string;
  payment_date?: string;
}

export interface QueryPayrollRunDto {
  search?: string;
  page?: number;
  limit?: number;
  sort_by?: string;
  sort_order?: 'asc' | 'desc';
  status?: string;
  frequency?: string;
  date_from?: string;
  date_to?: string;
}

export interface PayrollStats {
  total_net_pay: number;
  active_employees: number;
  total_employer_cost: number;
  /** Average net pay per employee of the latest period (not accumulated). */
  avg_salary: number;
  avg_salary_period_start?: string | null;
  avg_salary_period_end?: string | null;
}

export interface EmployeeStats {
  total: number;
  active: number;
  inactive: number;
  avg_salary: number;
  by_department: Array<{
    department: string;
    count: number;
  }>;
}

export interface PayrollListResponse {
  data: PayrollRun[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

export interface EmployeeListResponse {
  data: Employee[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

/** FV6 fix1: centro de costo de la tienda (Nómina > Configuración). */
export type CostCenterKind = 'administrative' | 'sales' | 'operational';

export interface CostCenter {
  id: number;
  code: string;
  name: string;
  kind: CostCenterKind;
  kind_label: string;
  puc_group: string;
  is_active: boolean;
  active_employees: number;
}

export interface CostCenterPayload {
  code?: string;
  name?: string;
  kind?: CostCenterKind;
  is_active?: boolean;
}

export interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
  timestamp?: string;
  path?: string;
}

// ─── Settlement Interfaces ──────────────────────────────────

/** Cómo se obtuvo un valor de la liquidación, redactado para quien la lee. */
export interface SettlementCalculationStep {
  concept: string;
  amount: number;
  explanation: string;
  legal_basis: string;
}

/**
 * Detalle guardado con la liquidación. Las creadas antes de
 * `calculation_version` 2 no traen pasos ni avisos.
 */
export interface SettlementCalculationDetail {
  calculation_version?: number;
  steps?: SettlementCalculationStep[];
  warnings?: string[];
}

/** QUI-1454: en qué mes queda el gasto de la liquidación. */
export type SettlementExpenseMonth = 'termination' | 'approval' | 'custom';

export interface SettlementExpenseChoice {
  expense_month: SettlementExpenseMonth;
  /** Fecha exacta que se mostró (YYYY-MM-DD). */
  expense_date: string;
}

/** Fechas YYYY-MM-DD, en el día de la tienda. */
export interface SettlementExpenseDateOptions {
  termination_date: string;
  /** `false`: el retiro es posterior a hoy. */
  termination_available: boolean;
  today: string;
  closed_months: { id: number; name: string; start_date: string; end_date: string }[];
  locked_years: number[];
}

export interface PayrollSettlement {
  id: number;
  organization_id: number;
  store_id: number | null;
  employee_id: number;
  settlement_number: string;
  status: 'draft' | 'calculated' | 'approved' | 'paid' | 'cancelled';
  termination_date: string;
  termination_reason: string;
  hire_date: string;
  days_worked: number;
  base_salary: number;
  contract_type: string;
  severance: number;
  severance_interest: number;
  bonus: number;
  vacation: number;
  pending_salary: number;
  indemnification: number;
  health_deduction: number;
  pension_deduction: number;
  other_deductions: number;
  total_deductions: number;
  gross_settlement: number;
  net_settlement: number;
  calculation_detail: SettlementCalculationDetail | null;
  document_url: string | null;
  notes: string | null;
  employee?: any;
  approved_by_user?: any;
  /** Al aprobar o pagar: el asiento quedó pendiente por un mes cerrado. */
  accounting_warnings?: string[];
  approved_at?: string | null;
  /** Sin elección, el gasto quedó el día de la aprobación. */
  expense_month?: SettlementExpenseMonth | null;
  expense_date?: string | null;
  created_at: string;
}

export interface SettlementStats {
  by_status: Record<string, { count: number; total_net: number }>;
  total_gross: number;
  total_net: number;
  total_deductions: number;
  total_count: number;
}

export interface CreateSettlementDto {
  employee_id: number;
  termination_date: string;
  termination_reason: string;
  notes?: string;
  pending_salary_days?: number;
  /** Días hábiles ya disfrutados o pagados; sin él se usan los registrados en nómina. */
  vacation_days_taken?: number;
}

// ─── Advance Interfaces ─────────────────────────────────────

export interface EmployeeAdvance {
  id: number;
  organization_id: number;
  employee_id: number;
  advance_number: string;
  amount_requested: number;
  amount_approved: number;
  amount_paid: number;
  amount_pending: number;
  installments: number;
  installment_value: number;
  frequency: string;
  status: 'pending' | 'approved' | 'repaying' | 'paid' | 'rejected' | 'cancelled';
  advance_date: string;
  reason: string | null;
  notes: string | null;
  employee?: any;
  advance_payments?: AdvancePayment[];
  advance_installments?: AdvanceInstallment[];
  /** Solo en el detalle de uno ya entregado: el dinero salió de una caja. */
  delivered_from_cash?: boolean;
  approved_by_user?: any;
  approved_at: string | null;
  completed_at: string | null;
  created_at: string;
}

export interface AdvancePayment {
  id: number;
  advance_id: number;
  payroll_item_id: number | null;
  amount: number;
  payment_date: string;
  payment_type: 'payroll_deduction' | 'manual';
  notes: string | null;
}

export interface AdvanceInstallment {
  id: number;
  advance_id: number;
  installment_number: number;
  amount: number;
  due_date: string;
  status: 'pending' | 'paid' | 'overdue' | 'cancelled';
  paid_at: string | null;
  payment_id: number | null;
  payroll_item_id: number | null;
}

export interface AdvanceStats {
  total_active: number;
  total_pending_approval: number;
  total_amount_pending: number;
  total_deducted_this_month: number;
}

export interface CreateAdvanceDto {
  employee_id: number;
  amount_requested: number;
  installments: number;
  frequency?: string;
  advance_date: string;
  reason?: string;
}

/** De dónde sale (o a dónde entra) el dinero de un anticipo. */
export type AdvanceMoneyOrigin = Partial<PayExpenseDto>;

export interface AdvanceApproveDto extends AdvanceMoneyOrigin {
  amount_approved?: number;
  installments?: number;
  notes?: string;
}

export interface AdvanceManualPaymentDto extends AdvanceMoneyOrigin {
  amount: number;
  /** Lo pendiente en pantalla: evita cobrar dos veces al repetir. */
  expected_pending: number;
  payment_date: string;
  notes?: string;
  installment_id?: number;
}

export interface EmployeeAdvanceSummary {
  total_advances: number;
  active_advances: number;
  total_requested: number;
  total_approved: number;
  total_paid: number;
  total_pending: number;
}

export interface BankExportResult {
  download_url: string;
  file_name: string;
  record_count: number;
  total_amount: number;
}

// ─── DIAN Electronic Payroll (DSPNE) & Bank Export ──────────
// Frontend contracts mirroring the backend payroll-runs endpoints:
//   POST runs/:id/send-dian
//   GET  runs/:id/dian-status
//   POST runs/:id/items/:itemId/send-adjustment
//   GET  runs/bank-export/banks
//   GET  runs/:id/validate-bank-data
//   POST runs/:id/export-ach

/** DIAN document lifecycle status returned by the provider. */
export type DianStatusValue = 'pending' | 'accepted' | 'rejected' | 'error';

/** Provider status payload (mirrors PayrollStatusResponse). */
export interface DianStatusResponse {
  tracking_id: string;
  status: DianStatusValue;
  cune?: string;
  message?: string;
  raw_response?: Record<string, unknown>;
}

/** Envelope returned by GET runs/:id/dian-status. */
export interface DianStatusView {
  payroll_run_id: number;
  payroll_number: string;
  current_status: string;
  dian_status: DianStatusResponse;
  accounting_warnings?: string[];
}

/** Per-item send result inside the DIAN send summary. */
export interface DianItemResult {
  employee_document: string;
  success: boolean;
  /** 'pending': salió y la DIAN no ha confirmado. 'error': no entró a la DIAN. */
  dian_status?: DianStatusValue;
  cune?: string;
  message?: string;
  /** Número y fecha con los que salió: los que cita su nota de ajuste. */
  document_number?: string;
  generation_date?: string;
  /** Última nota aceptada: el documento vigente, que cita la siguiente nota. */
  last_adjustment?: {
    cune: string;
    document_number: string;
    generation_date: string;
    /** '1' = reemplaza, '2' = elimina. */
    adjustment_type: '1' | '2';
  };
}

/** Envelope returned by POST runs/:id/send-dian. */
export interface DianSendResult {
  payroll_run: PayrollRun;
  dian_summary: {
    total_items: number;
    sent: number;
    failed: number;
    all_success: boolean;
    message?: string;
    item_results: DianItemResult[];
  };
  accounting_warnings?: string[];
}

/** Body for POST runs/:id/items/:itemId/send-adjustment (Nota de Ajuste 103). */
export interface DianAdjustmentPayload {
  predecessor_cune: string;
  predecessor_document_number: string;
  predecessor_generation_date: string;
  /** '1' = ajuste, '2' = reemplazo. Backend defaults to '1'. */
  adjustment_type?: '1' | '2';
}

/** Provider adjustment result (mirrors the DIAN provider sendAdjustment). */
export interface DianAdjustmentProviderResult {
  success: boolean;
  dian_status?: DianStatusValue;
  tracking_id: string;
  cune?: string;
  xml?: string;
  message?: string;
  document_number?: string;
  generation_date?: string;
}

/** Envelope returned by the send-adjustment endpoint. */
export interface DianAdjustmentResult {
  payroll_run_id: number;
  payroll_item_id: number;
  adjustment_result: DianAdjustmentProviderResult;
}

/** Bank option from GET runs/bank-export/banks. */
export interface BankOption {
  code: string;
  name: string;
}

/** A valid employee row eligible for the ACH batch. */
export interface BankBatchEmployee {
  employee_id: number;
  employee_code?: string;
  first_name: string;
  last_name: string;
  document_type?: string;
  document_number?: string;
  bank_name?: string | null;
  bank_account_number?: string | null;
  bank_account_type?: string | null;
  net_pay: number;
}

/** An employee row rejected from the ACH batch with its reasons. */
export interface BankInvalidEmployee {
  employee_id: number;
  name: string;
  errors: string[];
}

/** Result of GET runs/:id/validate-bank-data. */
export interface BankDataValidationResult {
  valid: BankBatchEmployee[];
  invalid: BankInvalidEmployee[];
}

/** Body for POST runs/:id/export-ach. */
export interface ExportAchDto {
  bank: string;
  source_account?: string;
  source_account_type?: string;
}

export interface PayrollUpdateAvailable {
  year: number;
  decree_ref: string | null;
  published_at: string | null;
  has_diff: boolean;
  diff: Record<string, { current: any; system: any }>;
}

// ─── Novelty Interfaces ─────────────────────────────────────

export type NoveltyType =
  | 'overtime_diurna'
  | 'overtime_nocturna'
  | 'overtime_dominical_diurna'
  | 'overtime_dominical_nocturna'
  | 'surcharge_nocturno'
  | 'surcharge_dominical'
  | 'incapacity_general'
  | 'incapacity_laboral'
  | 'vacation'
  | 'leave_paid'
  | 'leave_unpaid'
  | 'bonus'
  | 'commission'
  | 'other_deduction';

export type NoveltyStatus = 'pending' | 'applied' | 'cancelled';

export interface PayrollNovelty extends OrganizationOwnership {
  id: number;
  organization_id?: number;
  employee_id: number;
  novelty_type: NoveltyType;
  status: NoveltyStatus;
  date_start: string;
  date_end?: string | null;
  hours?: number | null;
  days?: number | null;
  percentage?: number | null;
  amount?: number | null;
  notes?: string | null;
  payroll_run_id?: number | null;
  employee?: {
    id?: number;
    first_name: string;
    last_name: string;
    document_number?: string;
    employee_code?: string;
  };
  payroll_run?: {
    id: number;
    payroll_number: string;
    status: string;
  } | null;
  created_by_user?: { id: number; first_name: string; last_name: string } | null;
  created_at?: string;
  updated_at?: string;
}

export interface CreateNoveltyDto {
  employee_id: number;
  novelty_type: NoveltyType;
  date_start: string;
  date_end?: string;
  hours?: number;
  days?: number;
  percentage?: number;
  amount?: number;
  notes?: string;
}

export type UpdateNoveltyDto = Partial<CreateNoveltyDto>;

export interface QueryNoveltyDto {
  search?: string;
  page?: number;
  limit?: number;
  sort_by?: string;
  sort_order?: 'asc' | 'desc';
  employee_id?: number;
  novelty_type?: NoveltyType;
  status?: NoveltyStatus;
  date_from?: string;
  date_to?: string;
}

export interface NoveltyListResponse {
  data: PayrollNovelty[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    hasNextPage?: boolean;
    hasPreviousPage?: boolean;
  };
}

// ─── PILA Interfaces ────────────────────────────────────────

export interface PilaNoveltyFlags {
  vacation: boolean;
  incapacity_general: boolean;
  incapacity_laboral: boolean;
  unpaid_leave: boolean;
}

export interface PilaEmployeeRow {
  employee_id: number;
  document_type: string;
  document_number: string;
  full_name: string;
  ibc: number;
  worked_days: number;
  arl_risk_level: number | null;
  health_employee: number;
  health_employer: number;
  pension_employee: number;
  pension_employer: number;
  arl: number;
  sena: number;
  icbf: number;
  compensation_fund: number;
  novelty_flags: PilaNoveltyFlags;
  total: number;
}

export interface PilaTotals {
  ibc?: number;
  health_employee?: number;
  health_employer?: number;
  pension_employee?: number;
  pension_employer?: number;
  arl?: number;
  sena?: number;
  icbf?: number;
  compensation_fund?: number;
  total?: number;
  [key: string]: number | undefined;
}

export interface PilaReport {
  year: number;
  month: number;
  employees: PilaEmployeeRow[];
  totals: PilaTotals;
  /** Mandatory data the flat file would carry empty or invalid (FQ3 r1 · P2-3). */
  warnings?: string[];
}

// ── PILA Submissions (tracking de generación/exportación) ──────────────

export type PilaSubmissionStatus = 'generated' | 'exported' | 'void';

export interface PilaSubmission {
  id: number;
  organization_id: number;
  accounting_entity_id: number;
  period_year: number;
  period_month: number;
  status: PilaSubmissionStatus;
  employees_count: number;
  total_earnings: string;
  total_contributions: string;
  metadata: Record<string, unknown> | null;
  exported_at: string | null;
  exported_by_user_id: number | null;
  voided_at: string | null;
  voided_by_user_id: number | null;
  void_reason: string | null;
  created_by_user_id: number | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface QueryPilaSubmissionsDto {
  year?: number;
  month?: number;
  status?: PilaSubmissionStatus;
  page?: number;
  limit?: number;
}

export interface PilaSubmissionListResponse {
  data: PilaSubmission[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    hasNextPage?: boolean;
    hasPreviousPage?: boolean;
  };
}

// ── Perfil fiscal (art. 387 ET) ────────────────────────────────────────

export type RetentionProcedure = 'proc1' | 'proc2';

export interface EmployeeFiscalProfile {
  id?: number;
  employee_id?: number;
  certificate_year?: number;
  dependents_count: number;
  housing_interest_monthly: number;
  prepaid_medicine_monthly: number;
  voluntary_pension_monthly: number;
  afc_monthly: number;
  retention_procedure: RetentionProcedure;
  fixed_retention_rate: number | null;
  rate_semester: string | null;
  last_calculated_at?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface EmployeeFiscalProfileUpdateDto {
  dependents_count?: number;
  housing_interest_monthly?: number;
  prepaid_medicine_monthly?: number;
  voluntary_pension_monthly?: number;
  afc_monthly?: number;
  retention_procedure?: RetentionProcedure;
  fixed_retention_rate?: number;
  rate_semester?: string;
}

/**
 * B5 — Procedimiento 2 (art. 386 ET): body/response de la acción de
 * cálculo automático del porcentaje fijo semestral.
 */
export interface CalculateSemesterRateDto {
  /** YYYY-1|YYYY-2. Si se omite, el backend resuelve el semestre vigente. */
  semester?: string;
}

export interface CalculateSemesterRateResult extends EmployeeFiscalProfile {
  calculation_detail: {
    months_used: number;
    average_taxable_earnings: number;
    average_base_depurada: number;
    average_retention_proc1: number;
    marginal_rate: number;
  };
}

