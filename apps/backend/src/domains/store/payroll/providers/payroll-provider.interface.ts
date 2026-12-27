/**
 * Payroll provider adapter interface for DIAN electronic payroll (DSPNE).
 */

export const PAYROLL_PROVIDER = 'PAYROLL_PROVIDER';

export interface PayrollProviderResponse {
  success: boolean;
  tracking_id: string;
  cune?: string;
  xml_document?: string;
  message?: string;
  raw_response?: Record<string, any>;
}

/**
 * What is known about a document. Only the DIAN accepts or rejects:
 * `pending` = it went out and there is no verdict yet, so it may be in force;
 * `error` = it did not get in.
 */
export type PayrollDianStatus = 'pending' | 'accepted' | 'rejected' | 'error';

export interface PayrollStatusResponse {
  tracking_id: string;
  status: PayrollDianStatus;
  cune?: string;
  message?: string;
  raw_response?: Record<string, any>;
}

/** What the DIAN answered about one employee's document. */
export interface PayrollItemResult {
  employee_document: string;
  success: boolean;
  /** Without it, `success` decides between accepted and rejected. */
  dian_status?: PayrollDianStatus;
  cune?: string;
  message?: string;
  /** Number and date an adjustment note must cite. */
  document_number?: string;
  generation_date?: string;
}

/** One payroll item as the provider receives it. */
export interface PayrollProviderItem {
  /** Own, permanent consecutive of the electronic document. */
  payroll_item_id: number;
  employee_id: number;
  employee_code: string;
  document_type: string;
  document_number: string;
  first_name: string;
  last_name: string;
  hire_date?: Date | string | null;
  termination_date?: Date | string | null;
  contract_type?: string | null;
  salary_type?: string | null;
  base_salary: number;
  worked_days: number;
  earnings: Record<string, any>;
  deductions: Record<string, any>;
  employer_costs: Record<string, any>;
  net_pay: number;
}

export interface PayrollProviderAdapter {
  /**
   * Send payroll document (DSPNE) to DIAN.
   */
  sendPayroll(payroll_data: {
    payroll_run_id: number;
    payroll_number: string;
    period_start: Date;
    period_end: Date;
    /** `payroll_runs.frequency`. */
    frequency?: string;
    items: PayrollProviderItem[];
    /** Called after each document, so an interruption loses no answer. */
    on_result?: (result: PayrollItemResult) => Promise<void>;
  }): Promise<PayrollProviderResponse>;

  /**
   * Check the status of a previously sent payroll document.
   */
  checkStatus(tracking_id: string): Promise<PayrollStatusResponse>;
}
