import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpContext } from '@angular/common/http';
import { Observable } from 'rxjs';
import { SKIP_APPROVAL_GATE_NOTICE } from '../../../../../core/interceptors/approval-gate.interceptor';
import { environment } from '../../../../../../environments/environment';
import {
  Expense,
  ExpenseReceipt,
  ExpenseReceiptPage,
  ExpenseCategory,
  CreateExpenseDto,
  UpdateExpenseDto,
  QueryExpenseDto,
  ExpenseListResponse,
  ExpenseSummary,
  ApiResponse,
  ExpensePaymentSources,
  PayExpenseDto,
} from '../interfaces/expense.interface';

@Injectable({
  providedIn: 'root',
})
export class ExpensesService {
  private http = inject(HttpClient);

  private getApiUrl(endpoint: string): string {
    return `${environment.apiUrl}/store/expenses${endpoint ? '/' + endpoint : ''}`;
  }

  getExpenses(query: QueryExpenseDto): Observable<ExpenseListResponse> {
    // Remove undefined/empty values so they don't send as query params
    const params: Record<string, any> = {};
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') {
        params[key] = value;
      }
    }
    return this.http.get<ExpenseListResponse>(this.getApiUrl(''), { params });
  }

  getExpense(id: number): Observable<ApiResponse<Expense>> {
    return this.http.get<ApiResponse<Expense>>(this.getApiUrl(`${id}`));
  }

  createExpense(expense: CreateExpenseDto): Observable<ApiResponse<Expense>> {
    return this.http.post<ApiResponse<Expense>>(this.getApiUrl(''), expense);
  }

  updateExpense(
    id: number,
    expense: UpdateExpenseDto,
  ): Observable<ApiResponse<Expense>> {
    return this.http.put<ApiResponse<Expense>>(
      this.getApiUrl(`${id}`),
      expense,
    );
  }

  /**
   * `ownGateNotice`: la pantalla avisa ella misma si falta la aprobación.
   * `opening_cutoff`: corte de los saldos iniciales que la persona confirmó.
   */
  approveExpense(
    id: number,
    { ownGateNotice = false, opening_cutoff }: { ownGateNotice?: boolean; opening_cutoff?: string } = {},
  ): Observable<ApiResponse<Expense>> {
    return this.http.post<ApiResponse<Expense>>(
      this.getApiUrl(`${id}/approve`),
      opening_cutoff ? { opening_cutoff } : {},
      { context: new HttpContext().set(SKIP_APPROVAL_GATE_NOTICE, ownGateNotice) },
    );
  }

  rejectExpense(id: number): Observable<ApiResponse<Expense>> {
    return this.http.post<ApiResponse<Expense>>(
      this.getApiUrl(`${id}/reject`),
      {},
    );
  }

  /** Cajas abiertas y cuentas bancarias de las que puede salir un pago. */
  getPaymentSources(): Observable<ApiResponse<ExpensePaymentSources>> {
    return this.http.get<ApiResponse<ExpensePaymentSources>>(
      this.getApiUrl('payment-sources'),
    );
  }

  payExpense(
    id: number,
    payment: PayExpenseDto,
  ): Observable<ApiResponse<Expense>> {
    return this.http.post<ApiResponse<Expense>>(
      this.getApiUrl(`${id}/pay`),
      payment,
    );
  }

  cancelExpense(id: number): Observable<ApiResponse<Expense>> {
    return this.http.post<ApiResponse<Expense>>(
      this.getApiUrl(`${id}/cancel`),
      {},
    );
  }

  refundExpense(
    id: number,
    reason: string,
    cash_session_id?: number,
  ): Observable<ApiResponse<Expense>> {
    return this.http.post<ApiResponse<Expense>>(
      this.getApiUrl(`${id}/refund`),
      { reason, ...(cash_session_id && { cash_session_id }) },
    );
  }

  deleteExpense(id: number): Observable<ApiResponse<null>> {
    return this.http.delete<ApiResponse<null>>(this.getApiUrl(`${id}`));
  }

  // NgRx is the cache — no manual cache needed
  getExpensesSummary(params?: {
    date_from?: string;
    date_to?: string;
  }): Observable<ApiResponse<ExpenseSummary>> {
    const query: Record<string, string> = {};
    if (params?.date_from) query['date_from'] = params.date_from;
    if (params?.date_to) query['date_to'] = params.date_to;
    return this.http.get<ApiResponse<ExpenseSummary>>(
      this.getApiUrl('summary'),
      { params: query },
    );
  }

  // Upload receipt
  uploadReceipt(file: File): Observable<{ key: string; url: string }> {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('entityType', 'receipts');
    return this.http.post<{ key: string; url: string }>(
      `${environment.apiUrl}/upload`,
      formData,
    );
  }

  /** Enlace privado y temporal al comprobante guardado. */
  getReceipt(id: number): Observable<ApiResponse<ExpenseReceipt>> {
    return this.http.get<ApiResponse<ExpenseReceipt>>(
      this.getApiUrl(`${id}/receipt`),
    );
  }

  getReceiptPage(
    id: number,
    page: number,
  ): Observable<ApiResponse<ExpenseReceiptPage>> {
    return this.http.get<ApiResponse<ExpenseReceiptPage>>(
      this.getApiUrl(`${id}/receipt/pages/${page}`),
    );
  }

  // Expense Categories
  getExpenseCategories(): Observable<ApiResponse<ExpenseCategory[]>> {
    return this.http.get<ApiResponse<ExpenseCategory[]>>(
      this.getApiUrl('categories'),
    );
  }

  createExpenseCategory(
    category: Partial<ExpenseCategory>,
  ): Observable<ApiResponse<ExpenseCategory>> {
    return this.http.post<ApiResponse<ExpenseCategory>>(
      this.getApiUrl('categories'),
      category,
    );
  }

  updateExpenseCategory(
    id: number,
    category: Partial<ExpenseCategory>,
  ): Observable<ApiResponse<ExpenseCategory>> {
    return this.http.put<ApiResponse<ExpenseCategory>>(
      this.getApiUrl(`categories/${id}`),
      category,
    );
  }

  deleteExpenseCategory(id: number): Observable<ApiResponse<null>> {
    return this.http.delete<ApiResponse<null>>(
      this.getApiUrl(`categories/${id}`),
    );
  }
}
