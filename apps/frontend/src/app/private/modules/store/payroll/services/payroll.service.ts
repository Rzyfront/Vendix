import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, throwError } from 'rxjs';
import { map, catchError } from 'rxjs/operators';
import { environment } from '../../../../../../environments/environment';
import { BulkUploadFileInfo } from '../../bulk-uploads/bulk-upload-log.interface';
import type { ExpensePaymentSources } from '../../expenses/interfaces/expense.interface';
import {
  Employee,
  PayrollRun,
  PayrollRules,
  PayrollRulesYearsResponse,
  CreateEmployeeDto,
  UpdateEmployeeDto,
  QueryEmployeeDto,
  CreatePayrollRunDto,
  QueryPayrollRunDto,
  EmployeeListResponse,
  PayrollListResponse,
  PayrollStats,
  EmployeeStats,
  ApiResponse,
  AvailableUser,
  PayrollSettlement,
  SettlementStats,
  SettlementExpenseChoice,
  SettlementExpenseDateOptions,
  CreateSettlementDto,
  EmployeeAdvance,
  AdvanceStats,
  CreateAdvanceDto,
  AdvanceApproveDto,
  AdvanceManualPaymentDto,
  EmployeeAdvanceSummary,
  BankExportResult,
  PayrollUpdateAvailable,
  PayrollNovelty,
  CreateNoveltyDto,
  UpdateNoveltyDto,
  QueryNoveltyDto,
  NoveltyListResponse,
  PilaReport,
  QueryPilaSubmissionsDto,
  PilaSubmissionListResponse,
  EmployeeFiscalProfile,
  EmployeeFiscalProfileUpdateDto,
  CalculateSemesterRateDto,
  CalculateSemesterRateResult,
  DianSendResult,
  DianStatusView,
  DianAdjustmentPayload,
  DianAdjustmentResult,
  BankOption,
  BankDataValidationResult,
  ExportAchDto,
  CostCenter,
  CostCenterPayload,
} from '../interfaces/payroll.interface';
import {
  BulkEmployeeAnalysisResult,
  BulkEmployeeUploadResult,
} from '../interfaces/bulk-employee-analysis.interface';

@Injectable({
  providedIn: 'root',
})
export class PayrollService {
  private http = inject(HttpClient);

  private getApiUrl(endpoint: string): string {
    return `${environment.apiUrl}/store/payroll${endpoint ? '/' + endpoint : ''}`;
  }

  // ─── Employees ──────────────────────────────────────────

  getEmployees(query: QueryEmployeeDto): Observable<EmployeeListResponse> {
    const params: Record<string, any> = {};
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') {
        params[key] = value;
      }
    }
    return this.http.get<EmployeeListResponse>(this.getApiUrl('employees'), { params });
  }

  getEmployee(id: number): Observable<ApiResponse<Employee>> {
    return this.http.get<ApiResponse<Employee>>(this.getApiUrl(`employees/${id}`));
  }

  createEmployee(dto: CreateEmployeeDto): Observable<ApiResponse<Employee>> {
    return this.http.post<ApiResponse<Employee>>(this.getApiUrl('employees'), dto);
  }

  updateEmployee(id: number, dto: UpdateEmployeeDto): Observable<ApiResponse<Employee>> {
    return this.http.patch<ApiResponse<Employee>>(this.getApiUrl(`employees/${id}`), dto);
  }

  terminateEmployee(id: number): Observable<ApiResponse<Employee>> {
    return this.http.patch<ApiResponse<Employee>>(this.getApiUrl(`employees/${id}/terminate`), {});
  }

  getEmployeeStats(): Observable<ApiResponse<EmployeeStats>> {
    return this.http.get<ApiResponse<EmployeeStats>>(this.getApiUrl('employees/stats'));
  }

  getAvailableUsers(): Observable<ApiResponse<AvailableUser[]>> {
    return this.http.get<ApiResponse<AvailableUser[]>>(this.getApiUrl('employees/available-users'));
  }

  // ─── Cost centers (FV6 fix1) ─────────────────────────────

  getCostCenters(includeInactive = false): Observable<ApiResponse<CostCenter[]>> {
    return this.http.get<ApiResponse<CostCenter[]>>(this.getApiUrl('cost-centers'), {
      params: includeInactive ? { include_inactive: 'true' } : {},
    });
  }

  createCostCenter(dto: CostCenterPayload): Observable<ApiResponse<CostCenter>> {
    return this.http.post<ApiResponse<CostCenter>>(this.getApiUrl('cost-centers'), dto);
  }

  updateCostCenter(id: number, dto: CostCenterPayload): Observable<ApiResponse<CostCenter>> {
    return this.http.patch<ApiResponse<CostCenter>>(this.getApiUrl(`cost-centers/${id}`), dto);
  }

  // ─── Fiscal profile (art. 387 ET — deducciones retefuente laboral) ───

  getEmployeeFiscalProfile(
    id: number,
  ): Observable<ApiResponse<EmployeeFiscalProfile>> {
    return this.http.get<ApiResponse<EmployeeFiscalProfile>>(
      this.getApiUrl(`employees/${id}/fiscal-profile`),
    );
  }

  upsertEmployeeFiscalProfile(
    id: number,
    dto: EmployeeFiscalProfileUpdateDto,
  ): Observable<ApiResponse<EmployeeFiscalProfile>> {
    return this.http.put<ApiResponse<EmployeeFiscalProfile>>(
      this.getApiUrl(`employees/${id}/fiscal-profile`),
      dto,
    );
  }

  /**
   * B5 — Procedimiento 2 (art. 386 ET): calcula el porcentaje fijo del
   * semestre indicado (o el vigente si se omite) a partir del histórico de
   * 12 meses de nómina, y lo persiste en el perfil fiscal del empleado.
   */
  calculateSemesterRate(
    id: number,
    dto: CalculateSemesterRateDto = {},
  ): Observable<ApiResponse<CalculateSemesterRateResult>> {
    return this.http.post<ApiResponse<CalculateSemesterRateResult>>(
      this.getApiUrl(`employees/${id}/fiscal-profile/calculate-semester-rate`),
      dto,
    );
  }

  // ─── Bulk Upload (Session-based) ──────────────────────

  getBulkEmployeeTemplate(): Observable<Blob> {
    return this.http.get(this.getApiUrl('employees/bulk/template/download'), { responseType: 'blob' });
  }

  analyzeBulkEmployees(
    file: File,
  ): Observable<BulkEmployeeAnalysisResult & BulkUploadFileInfo> {
    const formData = new FormData();
    formData.append('file', file);
    return this.http
      .post<ApiResponse<BulkEmployeeAnalysisResult & BulkUploadFileInfo>>(
        this.getApiUrl('employees/bulk/analyze'),
        formData,
      )
      .pipe(
        map((response) => response.data),
        catchError(this.handleError),
      );
  }

  uploadBulkEmployeesFromSession(
    sessionId: string,
  ): Observable<BulkEmployeeUploadResult> {
    return this.http
      .post<ApiResponse<BulkEmployeeUploadResult>>(
        this.getApiUrl('employees/bulk/upload-session'),
        { session_id: sessionId },
      )
      .pipe(
        map((response) => response.data),
        catchError(this.handleError),
      );
  }

  cancelBulkEmployeeSession(sessionId: string): Observable<void> {
    return this.http
      .delete<void>(
        this.getApiUrl(`employees/bulk/session/${sessionId}`),
      )
      .pipe(catchError(this.handleError));
  }

  // ─── Payroll Runs ───────────────────────────────────────

  getPayrollRuns(query: QueryPayrollRunDto): Observable<PayrollListResponse> {
    const params: Record<string, any> = {};
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') {
        params[key] = value;
      }
    }
    return this.http.get<PayrollListResponse>(this.getApiUrl('runs'), { params });
  }

  getPayrollRun(id: number): Observable<ApiResponse<PayrollRun>> {
    return this.http.get<ApiResponse<PayrollRun>>(this.getApiUrl(`runs/${id}`)).pipe(
      map((res) => ({
        ...res,
        data: this.mapPayrollRun(res.data),
      })),
    );
  }

  createPayrollRun(dto: CreatePayrollRunDto): Observable<ApiResponse<PayrollRun>> {
    return this.http.post<ApiResponse<PayrollRun>>(this.getApiUrl('runs'), dto);
  }

  /** Notice to confirm before calculating; `null` when there is none. */
  getLegalValuesNotice(id: number): Observable<string | null> {
    return this.http
      .get<ApiResponse<{ notice: string | null }>>(this.getApiUrl(`runs/${id}/legal-values-notice`))
      .pipe(map((res) => res.data?.notice ?? null));
  }

  calculatePayrollRun(id: number): Observable<ApiResponse<PayrollRun>> {
    return this.http.post<ApiResponse<PayrollRun>>(this.getApiUrl(`runs/${id}/calculate`), {}).pipe(
      map((res) => ({ ...res, data: this.mapPayrollRun(res.data) })),
    );
  }

  approvePayrollRun(id: number): Observable<ApiResponse<PayrollRun>> {
    return this.http.patch<ApiResponse<PayrollRun>>(this.getApiUrl(`runs/${id}/approve`), {}).pipe(
      map((res) => ({ ...res, data: this.mapPayrollRun(res.data) })),
    );
  }

  sendPayrollRun(id: number): Observable<ApiResponse<PayrollRun>> {
    return this.http.patch<ApiResponse<PayrollRun>>(this.getApiUrl(`runs/${id}/send`), {}).pipe(
      map((res) => ({ ...res, data: this.mapPayrollRun(res.data) })),
    );
  }

  payPayrollRun(id: number): Observable<ApiResponse<PayrollRun>> {
    return this.http.patch<ApiResponse<PayrollRun>>(this.getApiUrl(`runs/${id}/pay`), {}).pipe(
      map((res) => ({ ...res, data: this.mapPayrollRun(res.data) })),
    );
  }

  cancelPayrollRun(id: number): Observable<ApiResponse<PayrollRun>> {
    return this.http.patch<ApiResponse<PayrollRun>>(this.getApiUrl(`runs/${id}/cancel`), {}).pipe(
      map((res) => ({ ...res, data: this.mapPayrollRun(res.data) })),
    );
  }

  /** FQ3 r2 · P2-2: «Revertir aprobación». */
  revertPayrollRunApproval(id: number, reason?: string): Observable<ApiResponse<PayrollRun>> {
    return this.http
      .patch<ApiResponse<PayrollRun>>(this.getApiUrl(`runs/${id}/revert-approval`), reason ? { reason } : {})
      .pipe(map((res) => ({ ...res, data: this.mapPayrollRun(res.data) })));
  }

  /** QUI-1125 · DT-88: «Regularizar retención» of a run approved before tracking. */
  regularizePayrollRunWithholdings(id: number, note?: string): Observable<ApiResponse<PayrollRun>> {
    return this.http
      .patch<ApiResponse<PayrollRun>>(this.getApiUrl(`runs/${id}/regularize-withholdings`), note ? { note } : {})
      .pipe(map((res) => ({ ...res, data: this.mapPayrollRun(res.data) })));
  }

  getPayrollRunStats(): Observable<ApiResponse<PayrollStats>> {
    return this.http.get<ApiResponse<PayrollStats>>(this.getApiUrl('runs/stats'));
  }

  // ─── Payroll Rules ─────────────────────────────────────

  getConfiguredYears(): Observable<ApiResponse<PayrollRulesYearsResponse>> {
    return this.http.get<ApiResponse<PayrollRulesYearsResponse>>(this.getApiUrl('rules'));
  }

  getPayrollRules(year: number): Observable<ApiResponse<PayrollRules>> {
    return this.http.get<ApiResponse<PayrollRules>>(this.getApiUrl(`rules/${year}`));
  }

  updatePayrollRules(year: number, rules: Partial<PayrollRules>): Observable<ApiResponse<PayrollRules>> {
    return this.http.patch<ApiResponse<PayrollRules>>(this.getApiUrl(`rules/${year}`), rules);
  }

  getAvailableUpdates(): Observable<ApiResponse<PayrollUpdateAvailable[]>> {
    return this.http.get<ApiResponse<PayrollUpdateAvailable[]>>(this.getApiUrl('rules/available-updates'));
  }

  applySystemDefaults(year: number): Observable<ApiResponse<PayrollRules>> {
    return this.http.post<ApiResponse<PayrollRules>>(this.getApiUrl(`rules/${year}/apply-defaults`), {});
  }

  // ─── Settlements ───────────────────────────────────────

  getSettlements(query: Record<string, any> = {}): Observable<{ data: PayrollSettlement[]; meta: any }> {
    const params = this.buildParams(query);
    return this.http.get<{ data: PayrollSettlement[]; meta: any }>(this.getApiUrl('settlements'), { params });
  }

  getSettlement(id: number): Observable<ApiResponse<PayrollSettlement>> {
    return this.http.get<ApiResponse<PayrollSettlement>>(this.getApiUrl(`settlements/${id}`));
  }

  getSettlementStats(): Observable<ApiResponse<SettlementStats>> {
    return this.http.get<ApiResponse<SettlementStats>>(this.getApiUrl('settlements/stats'));
  }

  createSettlement(dto: CreateSettlementDto): Observable<ApiResponse<PayrollSettlement>> {
    return this.http.post<ApiResponse<PayrollSettlement>>(this.getApiUrl('settlements'), dto);
  }

  recalculateSettlement(id: number): Observable<ApiResponse<PayrollSettlement>> {
    return this.http.post<ApiResponse<PayrollSettlement>>(this.getApiUrl(`settlements/${id}/recalculate`), {});
  }

  /** QUI-1454: fechas del gasto que se pueden elegir al aprobar. */
  getSettlementExpenseDateOptions(id: number): Observable<ApiResponse<SettlementExpenseDateOptions>> {
    return this.http.get<ApiResponse<SettlementExpenseDateOptions>>(this.getApiUrl(`settlements/${id}/expense-date-options`));
  }

  approveSettlement(id: number, expense?: SettlementExpenseChoice): Observable<ApiResponse<PayrollSettlement>> {
    return this.http.patch<ApiResponse<PayrollSettlement>>(this.getApiUrl(`settlements/${id}/approve`), { ...expense });
  }

  paySettlement(id: number): Observable<ApiResponse<PayrollSettlement>> {
    return this.http.patch<ApiResponse<PayrollSettlement>>(this.getApiUrl(`settlements/${id}/pay`), {});
  }

  cancelSettlement(id: number): Observable<ApiResponse<PayrollSettlement>> {
    return this.http.patch<ApiResponse<PayrollSettlement>>(this.getApiUrl(`settlements/${id}/cancel`), {});
  }

  getSettlementPayslip(id: number): Observable<Blob> {
    return this.http.get(this.getApiUrl(`settlements/${id}/payslip/pdf`), { responseType: 'blob' });
  }

  // ─── Advances ─────────────────────────────────────────

  getAdvances(query: Record<string, any> = {}): Observable<{ data: EmployeeAdvance[]; meta: any }> {
    const params = this.buildParams(query);
    return this.http.get<{ data: EmployeeAdvance[]; meta: any }>(this.getApiUrl('advances'), { params });
  }

  getAdvance(id: number): Observable<ApiResponse<EmployeeAdvance>> {
    return this.http.get<ApiResponse<EmployeeAdvance>>(this.getApiUrl(`advances/${id}`));
  }

  getAdvanceStats(): Observable<ApiResponse<AdvanceStats>> {
    return this.http.get<ApiResponse<AdvanceStats>>(this.getApiUrl('advances/stats'));
  }

  /** Cajas abiertas y cuentas bancarias de las que puede salir un anticipo. */
  getAdvancePaymentSources(): Observable<ApiResponse<ExpensePaymentSources>> {
    return this.http.get<ApiResponse<ExpensePaymentSources>>(this.getApiUrl('advances/payment-sources'));
  }

  createAdvance(dto: CreateAdvanceDto): Observable<ApiResponse<EmployeeAdvance>> {
    return this.http.post<ApiResponse<EmployeeAdvance>>(this.getApiUrl('advances'), dto);
  }

  approveAdvance(id: number, dto?: AdvanceApproveDto): Observable<ApiResponse<EmployeeAdvance>> {
    return this.http.patch<ApiResponse<EmployeeAdvance>>(this.getApiUrl(`advances/${id}/approve`), dto || {});
  }

  rejectAdvance(id: number): Observable<ApiResponse<EmployeeAdvance>> {
    return this.http.patch<ApiResponse<EmployeeAdvance>>(this.getApiUrl(`advances/${id}/reject`), {});
  }

  /** `cash_session_id`: la caja a la que vuelve el dinero, si hubo que elegirla. */
  cancelAdvance(id: number, cash_session_id?: number): Observable<ApiResponse<EmployeeAdvance>> {
    return this.http.patch<ApiResponse<EmployeeAdvance>>(
      this.getApiUrl(`advances/${id}/cancel`),
      cash_session_id ? { cash_session_id } : {},
    );
  }

  registerAdvancePayment(id: number, dto: AdvanceManualPaymentDto): Observable<ApiResponse<EmployeeAdvance>> {
    return this.http.post<ApiResponse<EmployeeAdvance>>(this.getApiUrl(`advances/${id}/pay`), dto);
  }

  markInstallmentPaid(advanceId: number, installmentId: number, dto: AdvanceManualPaymentDto): Observable<ApiResponse<EmployeeAdvance>> {
    return this.http.patch<ApiResponse<EmployeeAdvance>>(
      this.getApiUrl(`advances/${advanceId}/installments/${installmentId}/pay`),
      dto,
    );
  }

  getEmployeeAdvanceSummary(employeeId: number): Observable<ApiResponse<EmployeeAdvanceSummary>> {
    return this.http.get<ApiResponse<EmployeeAdvanceSummary>>(this.getApiUrl(`advances/employee/${employeeId}/summary`));
  }

  // ─── Novelties ────────────────────────────────────────

  getNovelties(query: QueryNoveltyDto = {}): Observable<NoveltyListResponse> {
    const params = this.buildParams(query as Record<string, any>);
    return this.http.get<NoveltyListResponse>(this.getApiUrl('novelties'), { params });
  }

  getNovelty(id: number): Observable<ApiResponse<PayrollNovelty>> {
    return this.http.get<ApiResponse<PayrollNovelty>>(this.getApiUrl(`novelties/${id}`));
  }

  createNovelty(dto: CreateNoveltyDto): Observable<ApiResponse<PayrollNovelty>> {
    return this.http.post<ApiResponse<PayrollNovelty>>(this.getApiUrl('novelties'), dto);
  }

  updateNovelty(id: number, dto: UpdateNoveltyDto): Observable<ApiResponse<PayrollNovelty>> {
    return this.http.patch<ApiResponse<PayrollNovelty>>(this.getApiUrl(`novelties/${id}`), dto);
  }

  deleteNovelty(id: number): Observable<ApiResponse<void>> {
    return this.http.delete<ApiResponse<void>>(this.getApiUrl(`novelties/${id}`));
  }

  // ─── PILA ─────────────────────────────────────────────

  getPilaReport(year: number, month: number): Observable<ApiResponse<PilaReport>> {
    return this.http.get<ApiResponse<PilaReport>>(this.getApiUrl('pila/report'), {
      params: { year, month },
    });
  }

  generatePilaReport(year: number, month: number): Observable<ApiResponse<PilaReport>> {
    return this.http.get<ApiResponse<PilaReport>>(this.getApiUrl('pila/generate'), {
      params: { year, month },
    });
  }

  exportPilaCsv(year: number, month: number): Observable<Blob> {
    return this.http.get(this.getApiUrl('pila/export'), {
      params: { year, month },
      responseType: 'blob',
    });
  }

  /** Official PILA flat file (Res. 2388/2016), plain text download. */
  downloadPilaFlatFile(year: number, month: number): Observable<Blob> {
    return this.http.get(this.getApiUrl('pila/flat-file'), {
      params: { year, month },
      responseType: 'blob',
    });
  }

  getPilaSubmissions(
    query: QueryPilaSubmissionsDto = {},
  ): Observable<PilaSubmissionListResponse> {
    const params = this.buildParams(query as Record<string, any>);
    return this.http.get<PilaSubmissionListResponse>(
      this.getApiUrl('pila/submissions'),
      { params },
    );
  }

  // ─── Paystubs & ACH ───────────────────────────────────

  getPayslip(itemId: number): Observable<Blob> {
    return this.http.get(this.getApiUrl(`items/${itemId}/payslip/pdf`), { responseType: 'blob' });
  }

  generateBulkPayslips(runId: number): Observable<ApiResponse<any>> {
    return this.http.post<ApiResponse<any>>(this.getApiUrl(`runs/${runId}/generate-payslips`), {});
  }

  /**
   * Generates the ACH bank file for a run. The backend returns a JSON
   * envelope with the uploaded file metadata (download_url), NOT a blob,
   * and expects the bank/source-account in the request body.
   */
  exportAch(runId: number, payload: ExportAchDto): Observable<ApiResponse<BankExportResult>> {
    return this.http.post<ApiResponse<BankExportResult>>(
      this.getApiUrl(`runs/${runId}/export-ach`),
      payload,
    );
  }

  validateBankData(runId: number): Observable<ApiResponse<BankDataValidationResult>> {
    return this.http.get<ApiResponse<BankDataValidationResult>>(
      this.getApiUrl(`runs/${runId}/validate-bank-data`),
    );
  }

  getAvailableBanks(): Observable<ApiResponse<BankOption[]>> {
    return this.http.get<ApiResponse<BankOption[]>>(this.getApiUrl('runs/bank-export/banks'));
  }

  // ─── DIAN Electronic Payroll (DSPNE) ──────────────────

  /** POST runs/:id/send-dian — transmits the run to DIAN (DSPNE). */
  sendToDian(runId: number): Observable<ApiResponse<DianSendResult>> {
    return this.http.post<ApiResponse<DianSendResult>>(
      this.getApiUrl(`runs/${runId}/send-dian`),
      {},
    );
  }

  /** GET runs/:id/dian-status — polls the DIAN acceptance status. */
  getDianStatus(runId: number): Observable<ApiResponse<DianStatusView>> {
    return this.http.get<ApiResponse<DianStatusView>>(
      this.getApiUrl(`runs/${runId}/dian-status`),
    );
  }

  /** POST runs/:id/items/:itemId/send-adjustment — Nota de Ajuste (tipo 103). */
  sendAdjustment(
    runId: number,
    itemId: number,
    payload: DianAdjustmentPayload,
  ): Observable<ApiResponse<DianAdjustmentResult>> {
    return this.http.post<ApiResponse<DianAdjustmentResult>>(
      this.getApiUrl(`runs/${runId}/items/${itemId}/send-adjustment`),
      payload,
    );
  }

  // ─── Helpers ──────────────────────────────────────────

  private buildParams(query: Record<string, any>): Record<string, any> {
    const params: Record<string, any> = {};
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') {
        params[key] = value;
      }
    }
    return params;
  }

  /** Map backend payroll_items field to frontend items field */
  private mapPayrollRun(run: any): PayrollRun {
    if (!run) return run;
    const { payroll_items, ...rest } = run;
    return {
      ...rest,
      items: payroll_items || rest.items,
    };
  }

  private handleError(error: any): Observable<never> {
    console.error('PayrollService Error:', error);
    let errorMessage = 'Ocurrió un error';
    if (error.error?.message) {
      errorMessage = error.error.message;
    } else if (error.status === 400) {
      errorMessage = 'Datos inválidos proporcionados';
    } else if (error.status === 401) {
      errorMessage = 'Acceso no autorizado';
    } else if (error.status === 403) {
      errorMessage = 'Acceso prohibido';
    } else if (error.status === 404) {
      errorMessage = 'Recurso no encontrado';
    } else if (error.status === 0) {
      errorMessage = 'Error de conexión con el servidor';
    }
    return throwError(() => errorMessage);
  }
}
