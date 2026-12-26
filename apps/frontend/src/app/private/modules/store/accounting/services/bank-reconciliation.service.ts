import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import {
  AiJobProgressListener,
  AiScanJobService,
} from '../../../../../core/services/ai-scan-job.service';
import { environment } from '../../../../../../environments/environment';
import {
  BankAccount,
  BankAccountPayload,
  BankAccountScopeContext,
  BankTransaction,
  BankReconciliation,
  ReconciliationMatch,
  BankReconciliationCapabilities,
  ColumnMappingConfig,
  AdjustmentApproval,
  AdjustmentChoice,
  ReconciliationAdjustments,
  ReconciliationReview,
  ReconciliationSupportRef,
  ImportStatementResult,
  StatementOptions,
  BankStatementFile,
  AutoMatchResult,
  ApiResponse,
  AccountingListResponse,
  PaginatedApiResponse,
  UnassignedPayment,
  UnassignedPaymentsResponse,
  AssignableBankAccount,
} from '../interfaces/accounting.interface';

@Injectable({
  providedIn: 'root',
})
export class BankReconciliationService {
  private http = inject(HttpClient);
  private aiScanJobs = inject(AiScanJobService);

  private getApiUrl(endpoint: string): string {
    return `${environment.apiUrl}/store/accounting/bank-reconciliation${endpoint ? '/' + endpoint : ''}`;
  }

  // ── Bank Accounts ──────────────────────────────────────────────
  getBankAccounts(params?: Record<string, any>): Observable<ApiResponse<BankAccount[]>> {
    const cleanParams: Record<string, any> = {};
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== '') {
          cleanParams[key] = value;
        }
      }
    }
    return this.http.get<ApiResponse<BankAccount[]>>(
      this.getApiUrl('accounts'),
      { params: cleanParams },
    );
  }

  getBankAccountScopeContext(): Observable<ApiResponse<BankAccountScopeContext>> {
    return this.http.get<ApiResponse<BankAccountScopeContext>>(
      this.getApiUrl('accounts/scope-context'),
    );
  }

  getBankAccount(id: number): Observable<ApiResponse<BankAccount>> {
    return this.http.get<ApiResponse<BankAccount>>(
      this.getApiUrl(`accounts/${id}`),
    );
  }

  createBankAccount(dto: BankAccountPayload): Observable<ApiResponse<BankAccount>> {
    return this.http.post<ApiResponse<BankAccount>>(
      this.getApiUrl('accounts'),
      dto,
    );
  }

  updateBankAccount(id: number, dto: BankAccountPayload): Observable<ApiResponse<BankAccount>> {
    return this.http.patch<ApiResponse<BankAccount>>(
      this.getApiUrl(`accounts/${id}`),
      dto,
    );
  }

  deleteBankAccount(id: number): Observable<ApiResponse<null>> {
    return this.http.delete<ApiResponse<null>>(
      this.getApiUrl(`accounts/${id}`),
    );
  }

  // ── Transactions ───────────────────────────────────────────────
  getTransactions(params: Record<string, any>): Observable<AccountingListResponse<BankTransaction>> {
    const cleanParams: Record<string, any> = {};
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') {
        cleanParams[key] = value;
      }
    }
    return this.http.get<AccountingListResponse<BankTransaction>>(
      this.getApiUrl('transactions'),
      { params: cleanParams },
    );
  }

  importStatement(bank_account_id: number, file: File, column_mapping?: ColumnMappingConfig, options?: StatementOptions): Observable<ApiResponse<ImportStatementResult>> {
    const formData = this.statementForm(bank_account_id, file, column_mapping, options);
    return this.http.post<ApiResponse<ImportStatementResult>>(
      this.getApiUrl('transactions/import'),
      formData,
    );
  }

  previewImport(bank_account_id: number, file: File, column_mapping?: ColumnMappingConfig, options?: StatementOptions): Observable<ApiResponse<any>> {
    const formData = this.statementForm(bank_account_id, file, column_mapping, options);
    return this.http.post<ApiResponse<any>>(
      this.getApiUrl('transactions/import/preview'),
      formData,
    );
  }

  private statementForm(
    bank_account_id: number,
    file: File,
    column_mapping?: ColumnMappingConfig,
    options: StatementOptions = {},
  ): FormData {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('bank_account_id', bank_account_id.toString());
    if (column_mapping) {
      formData.append('column_mapping', JSON.stringify(column_mapping));
    }
    for (const [key, value] of Object.entries(options)) {
      if (value !== undefined) formData.append(key, String(value));
    }
    return formData;
  }

  /** QUI-1330: lee con IA un extracto de formato desconocido y espera. */
  readStatementWithAi(
    bank_account_id: number,
    file: File,
    options: StatementOptions,
    progress: AiJobProgressListener,
  ): Observable<unknown> {
    const formData = this.statementForm(bank_account_id, file, undefined, options);
    formData.append('read_with_ai', 'true');
    return this.aiScanJobs.enqueueAndWait<unknown>(
      this.getApiUrl('transactions/import'),
      formData,
      { progress },
    );
  }

  getStatements(bank_account_id: number): Observable<ApiResponse<BankStatementFile[]>> {
    return this.http.get<ApiResponse<BankStatementFile[]>>(
      this.getApiUrl('statements'),
      { params: { bank_account_id } },
    );
  }

  getStatementFileUrl(id: number): Observable<ApiResponse<{ url: string }>> {
    return this.http.get<ApiResponse<{ url: string }>>(
      this.getApiUrl(`statements/${id}/file`),
    );
  }

  deleteStatementFile(id: number): Observable<void> {
    return this.http.delete<void>(this.getApiUrl(`statements/${id}/file`));
  }

  deleteTransaction(id: number): Observable<ApiResponse<null>> {
    return this.http.delete<ApiResponse<null>>(
      this.getApiUrl(`transactions/${id}`),
    );
  }

  // ── QUI-1330 · conciliación nueva ──────────────────────────────
  getCapabilities(): Observable<ApiResponse<BankReconciliationCapabilities>> {
    return this.http.get<ApiResponse<BankReconciliationCapabilities>>(
      this.getApiUrl('reconciliations/capabilities'),
    );
  }

  getReconciliationReview(id: number): Observable<ApiResponse<ReconciliationReview>> {
    return this.http.get<ApiResponse<ReconciliationReview>>(
      this.getApiUrl(`reconciliations/${id}`),
    );
  }

  // ── Reconciliations ────────────────────────────────────────────
  getReconciliations(params?: Record<string, any>): Observable<ApiResponse<BankReconciliation[]>> {
    const cleanParams: Record<string, any> = {};
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== '') {
          cleanParams[key] = value;
        }
      }
    }
    return this.http.get<ApiResponse<BankReconciliation[]>>(
      this.getApiUrl('reconciliations'),
      { params: cleanParams },
    );
  }

  getReconciliation(id: number): Observable<ApiResponse<BankReconciliation & { matches: ReconciliationMatch[]; bank_transactions: BankTransaction[] }>> {
    return this.http.get<ApiResponse<BankReconciliation & { matches: ReconciliationMatch[]; bank_transactions: BankTransaction[] }>>(
      this.getApiUrl(`reconciliations/${id}`),
    );
  }

  createReconciliation(dto: { bank_account_id: number; period_start: string; period_end: string; statement_balance?: number; opening_balance?: number }): Observable<ApiResponse<BankReconciliation>> {
    return this.http.post<ApiResponse<BankReconciliation>>(
      this.getApiUrl('reconciliations'),
      dto,
    );
  }

  updateStatementBalances(
    id: number,
    dto: { opening_balance: number; statement_balance: number },
  ): Observable<ApiResponse<{ id: number }>> {
    return this.http.patch<ApiResponse<{ id: number }>>(
      this.getApiUrl(`reconciliations/${id}`),
      dto,
    );
  }

  runAutoMatch(reconciliation_id: number): Observable<ApiResponse<AutoMatchResult>> {
    return this.http.post<ApiResponse<AutoMatchResult>>(
      this.getApiUrl(`reconciliations/${reconciliation_id}/auto-match`),
      {},
    );
  }

  createManualMatch(reconciliation_id: number, dto: { bank_transaction_id: number; accounting_entry_id?: number; payment_id?: number; expense_id?: number }): Observable<ApiResponse<ReconciliationMatch>> {
    return this.http.post<ApiResponse<ReconciliationMatch>>(
      this.getApiUrl(`reconciliations/${reconciliation_id}/manual-match`),
      dto,
    );
  }

  /** QUI-1330: un movimiento con varios registros, o varios con uno. */
  createGroupMatch(
    reconciliation_id: number,
    dto: {
      bank_transaction_ids: number[];
      supports: ReconciliationSupportRef[];
    },
  ): Observable<ApiResponse<{ matched: number }>> {
    return this.http.post<ApiResponse<{ matched: number }>>(
      this.getApiUrl(`reconciliations/${reconciliation_id}/group-match`),
      dto,
    );
  }

  unmatch(reconciliation_id: number, match_id: number): Observable<ApiResponse<null>> {
    return this.http.post<ApiResponse<null>>(
      this.getApiUrl(`reconciliations/${reconciliation_id}/unmatch/${match_id}`),
      {},
    );
  }

  completeReconciliation(id: number, note?: string): Observable<ApiResponse<BankReconciliation>> {
    return this.http.patch<ApiResponse<BankReconciliation>>(
      this.getApiUrl(`reconciliations/${id}/complete`),
      note ? { note } : {},
    );
  }

  // ── QUI-1330 · ajustes, reapertura e informe ───────────────────
  reopenReconciliation(id: number, reason: string): Observable<ApiResponse<unknown>> {
    return this.http.post<ApiResponse<unknown>>(
      this.getApiUrl(`reconciliations/${id}/reopen`),
      { reason },
    );
  }

  getClosingReport(id: number, closing_id?: number): Observable<Blob> {
    return this.http.get(this.getApiUrl(`reconciliations/${id}/report`), {
      responseType: 'blob',
      ...(closing_id !== undefined && { params: { closing_id } }),
    });
  }

  getAdjustments(id: number): Observable<ApiResponse<ReconciliationAdjustments>> {
    return this.http.get<ApiResponse<ReconciliationAdjustments>>(
      this.getApiUrl(`reconciliations/${id}/adjustments`),
    );
  }

  approveAdjustments(
    id: number,
    items: AdjustmentApproval[],
  ): Observable<ApiResponse<{ entry_numbers: string[] }>> {
    return this.http.post<ApiResponse<{ entry_numbers: string[] }>>(
      this.getApiUrl(`reconciliations/${id}/adjustments/approve`),
      { items },
    );
  }

  createManualAdjustment(
    id: number,
    dto: { bank_transaction_ids: number[]; account_id: number; description?: string },
  ): Observable<ApiResponse<{ entry_numbers: string[] }>> {
    return this.http.post<ApiResponse<{ entry_numbers: string[] }>>(
      this.getApiUrl(`reconciliations/${id}/adjustments/manual`),
      dto,
    );
  }

  discardAdjustment(id: number, item: AdjustmentChoice): Observable<ApiResponse<unknown>> {
    return this.http.post<ApiResponse<unknown>>(
      this.getApiUrl(`reconciliations/${id}/adjustments/discard`),
      item,
    );
  }

  /** Usa el saldo de IA de la tienda: solo cuando la persona lo pide. */
  explainWithAi(id: number): Observable<ApiResponse<{ asked: number; recognized: number }>> {
    return this.http.post<ApiResponse<{ asked: number; recognized: number }>>(
      this.getApiUrl(`reconciliations/${id}/explain`),
      {},
    );
  }

  deleteReconciliation(id: number): Observable<ApiResponse<null>> {
    return this.http.delete<ApiResponse<null>>(
      this.getApiUrl(`reconciliations/${id}`),
    );
  }

  // ── Unassigned Payments (E.2 — CP-POLLO-ARABE-727 / QUI-728) ──────
  getUnassignedPayments(params: {
    page?: number;
    limit?: number;
    search?: string;
    date_from?: string;
    date_to?: string;
  }): Observable<UnassignedPaymentsResponse> {
    const cleanParams: Record<string, any> = {};
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') {
        cleanParams[key] = value;
      }
    }
    return this.http.get<UnassignedPaymentsResponse>(
      this.getApiUrl('payments/unassigned'),
      { params: cleanParams },
    );
  }

  getAssignableAccounts(): Observable<ApiResponse<AssignableBankAccount[]>> {
    return this.http.get<ApiResponse<AssignableBankAccount[]>>(
      this.getApiUrl('payments/assignable-accounts'),
    );
  }

  assignPaymentAccount(
    payment_id: number,
    bank_account_id: number,
  ): Observable<ApiResponse<UnassignedPayment>> {
    return this.http.patch<ApiResponse<UnassignedPayment>>(
      this.getApiUrl(`payments/${payment_id}/assign-account`),
      { bank_account_id },
    );
  }
}
