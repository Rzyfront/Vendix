import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import { ORG_PAYROLL_API } from './org-payroll-api';

export interface OrgApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
  meta?: { total?: number; page?: number; limit?: number; total_pages?: number };
}

export interface OrgPayrollStoreRef {
  id: number;
  name: string;
}

export interface OrgEmployee {
  id: number;
  first_name: string;
  last_name: string;
  document_type: string;
  document_number: string;
  position?: string | null;
  department?: string | null;
  status: 'active' | 'inactive' | 'terminated';
  base_salary: number;
  /** F7-R6: the store is shown by its name, never by its id. */
  primary_store: OrgPayrollStoreRef | null;
  store_name: string | null;
}

export interface OrgEmployeeCreate {
  primary_store_id: number;
  first_name: string;
  last_name: string;
  document_type: string;
  document_number: string;
  hire_date: string;
  contract_type: string;
  base_salary: number;
  payment_frequency: string;
  position?: string;
  department?: string;
}

export interface OrgPayrollRun {
  id: number;
  payroll_number: string;
  status: string;
  frequency: string;
  period_start: string;
  period_end: string;
  payment_date?: string | null;
  store_id: number | null;
  store?: OrgPayrollStoreRef | null;
  total_earnings: number;
  total_deductions: number;
  total_employer_costs: number;
  total_net_pay: number;
  send_status?: string | null;
  dian_status?: string | null;
  can_transmit?: boolean;
  store_breakdown?: OrgPayrollStoreBreakdown;
}

export interface OrgBreakdownTotals {
  employee_count: number;
  total_earnings: number;
  total_deductions: number;
  total_employer_costs: number;
  total_net_pay: number;
}

export interface OrgPayrollStoreBreakdown {
  stores: Array<{ store_id: number; store_name: string } & OrgBreakdownTotals>;
  unassigned: ({ label: string } & OrgBreakdownTotals) | null;
  totals: OrgBreakdownTotals;
  pending: Array<{ code: string; employee_id: number; message: string }>;
}

export interface OrgPayrollRunCreate {
  frequency: string;
  period_start: string;
  period_end: string;
  payment_date?: string;
  store_id?: number;
}

export interface OrgDianSendResult {
  dian_summary?: { sent: number; failed: number; skipped?: number; message?: string };
  skipped_employees?: Array<{
    employee_name: string;
    store_name: string | null;
    reason: string;
  }>;
}

/** F7b · F7-R14: operational payroll API of the organization panel. */
@Injectable({ providedIn: 'root' })
export class OrgPayrollOpsService {
  private readonly http = inject(HttpClient);
  private readonly context = inject(ORG_PAYROLL_API);

  private url(path: string): string {
    return `${environment.apiUrl}/${this.context.basePath()}/${path}`;
  }

  private params(query?: Record<string, unknown>): HttpParams {
    let params = new HttpParams();
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null && value !== '') {
        params = params.set(key, String(value));
      }
    }
    return params;
  }

  // Employees
  listEmployees(query?: Record<string, unknown>): Observable<OrgApiResponse<OrgEmployee[]>> {
    return this.http.get<OrgApiResponse<OrgEmployee[]>>(this.url('employees'), {
      params: this.params(query),
    });
  }

  createEmployee(dto: OrgEmployeeCreate): Observable<OrgApiResponse<OrgEmployee>> {
    return this.http.post<OrgApiResponse<OrgEmployee>>(this.url('employees'), dto);
  }

  assignPrimaryStore(id: number, primary_store_id: number): Observable<OrgApiResponse<OrgEmployee>> {
    return this.http.patch<OrgApiResponse<OrgEmployee>>(this.url(`employees/${id}`), {
      primary_store_id,
    });
  }

  // Runs
  listRuns(query?: Record<string, unknown>): Observable<OrgApiResponse<OrgPayrollRun[]>> {
    return this.http.get<OrgApiResponse<OrgPayrollRun[]>>(this.url('runs'), {
      params: this.params(query),
    });
  }

  getRun(id: number): Observable<OrgApiResponse<OrgPayrollRun>> {
    return this.http.get<OrgApiResponse<OrgPayrollRun>>(this.url(`runs/${id}`));
  }

  createRun(dto: OrgPayrollRunCreate): Observable<OrgApiResponse<OrgPayrollRun>> {
    return this.http.post<OrgApiResponse<OrgPayrollRun>>(this.url('runs'), dto);
  }

  runAction(
    id: number,
    action: 'calculate' | 'approve' | 'mark-paid' | 'cancel',
  ): Observable<OrgApiResponse<OrgPayrollRun>> {
    return this.http.post<OrgApiResponse<OrgPayrollRun>>(this.url(`runs/${id}/${action}`), {});
  }

  sendRun(id: number): Observable<OrgApiResponse<OrgDianSendResult>> {
    return this.http.post<OrgApiResponse<OrgDianSendResult>>(this.url(`runs/${id}/send`), {});
  }
}
