import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../../../../../environments/environment';

export interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
  meta?: {
    total?: number;
    page?: number;
    limit?: number;
    totalPages?: number;
    total_pages?: number;
  };
}

export interface ChartAccountRow {
  id: number;
  code?: string;
  name?: string;
  account_code?: string;
  account_name?: string;
  account_type?: string;
  nature?: string;
  is_active?: boolean;
  accepts_entries?: boolean;
  has_movements?: boolean;
  parent_id?: number | null;
  level?: number;
  children?: Array<{ id: number; code: string; name: string }>;
}

export interface JournalEntryLineRow {
  id: number;
  description?: string | null;
  debit_amount?: string | number | null;
  credit_amount?: string | number | null;
  account?: { id: number; code?: string; name?: string } | null;
  /** FT1 · RT1.2: «ACME S.A.S. · NIT 900123456-7» y tienda de la línea. */
  third_party_display?: string | null;
  store_name?: string | null;
}

export interface JournalEntryRow {
  id: number;
  entry_number?: string;
  entry_date?: string;
  description?: string;
  status?: string;
  total_debit?: string | number;
  total_credit?: string | number;
  store_id?: number | null;
  store?: { id: number; name: string } | null;
  source_type?: string | null;
  accounting_entry_lines?: JournalEntryLineRow[];
  /** FT1 · RT1.2/RT1.4: origen legible y etiqueta del tipo (nunca ids). */
  entry_type_label?: string;
  source?: { status: string; display: string; operation?: string | null; reversal_of_entry_number?: string | null } | null;
}

/** F9: one account row of the organization's financial reports. */
export interface OrgReportAccountRow {
  account_id: number | null;
  account_code: string;
  account_name: string;
  section?: string;
  total_debit: number;
  total_credit: number;
  balance: number;
  signed_balance?: number;
  is_synthetic?: boolean;
}

/** F9-R2 / F9-R7: what the report read, by name (never an id). */
export interface OrgReportMeta {
  scope: 'establishment' | 'entity' | 'management_consolidated';
  establishment: 'store' | 'none' | 'all';
  store_name: string | null;
  entity_name: string | null;
  entity_tax_id: string | null;
  scope_label: string;
  title: string;
}

export interface OrgReportSection {
  accounts: OrgReportAccountRow[];
  total: number;
}

export interface OrgTrialBalanceReport {
  accounts: OrgReportAccountRow[];
  totals: { total_debit: number; total_credit: number; difference: number; is_balanced: boolean };
  meta: OrgReportMeta;
}

export interface OrgIncomeStatementReport {
  revenue: OrgReportSection;
  cost_of_sales: OrgReportSection;
  production_costs: OrgReportSection;
  operating_expenses: OrgReportSection;
  gross_profit: number;
  net_income: number;
  meta: OrgReportMeta;
}

export interface OrgBalanceSheetReport {
  assets: OrgReportSection;
  liabilities: OrgReportSection;
  equity: OrgReportSection;
  memorandum_accounts: {
    note: string;
    accounts: OrgReportAccountRow[];
    total_debit: number;
    total_credit: number;
  };
  balance_check: {
    total_assets: number;
    total_liabilities_and_equity: number;
    difference: number;
    is_balanced: boolean;
  };
  meta: OrgReportMeta;
}

export interface OrgGeneralLedgerReport {
  account: { code: string; name: string };
  opening_balance: number;
  lines: Array<{
    line_id: number;
    entry_number: string;
    entry_date: string;
    entry_description: string | null;
    line_description: string | null;
    store: { name: string } | null;
    debit_amount: number;
    credit_amount: number;
    running_balance: number;
  }>;
  totals: { total_debit: number; total_credit: number; final_balance: number };
  closing_balance: number;
  meta: OrgReportMeta;
}

export type OrgFinancialReportKind =
  | 'trial-balance'
  | 'income-statement'
  | 'balance-sheet'
  | 'general-ledger';

export interface OrgFinancialReportQuery {
  fiscal_period_id: number;
  /** A store, `'none'` («Sin establecimiento») or absent («Todos»). */
  store_id?: number | 'none' | null;
  account_id?: number | null;
}

/** F9-R4: manual entry of the organization; `store_id: null` = «Sin establecimiento». */
/** QUI-1112: row of `GET organization/accounting/journal-entries/source-documents`. */
export interface OrgSourceDocumentOption {
  document_type: string;
  document_id: number;
  label: string;
  reference: string | null;
  display: string;
  third_party_name: string | null;
  third_party_tax_id: string | null;
  document_date: string | null;
}

export interface OrgCreateJournalEntryDto {
  fiscal_period_id: number;
  entry_date: string;
  description?: string;
  store_id: number | null;
  /** QUI-1112: origin picked from `searchSourceDocuments` (never free text). */
  source_document_type?: string;
  source_document_id?: number;
  lines: Array<{
    account_id: number;
    description?: string;
    debit_amount: number;
    credit_amount: number;
  }>;
}

export interface FiscalPeriodRow {
  id: number;
  name?: string;
  period_year?: number | null;
  start_date?: string;
  end_date?: string;
  status?: string;
  /** C1 (Parte C) — the month belongs to a closed year (irreversible). */
  year_locked?: boolean;
  _count?: { accounting_entries?: number };
}

export interface AccountMappingKeyRow {
  key: string;
  label: string;
  description: string;
}

export interface AccountMappingRow {
  id?: number;
  mapping_key: string;
  account_id?: number | null;
  account_code?: string | null;
  account_name?: string | null;
  description?: string | null;
  source?: 'store' | 'organization' | 'default';
  origin?: 'user' | 'system';
  account_status?: 'ok' | 'equivalent' | 'meaning_mismatch' | 'missing' | 'inactive' | 'not_postable';
  plan_account_name?: string | null;
  effective_account_code?: string | null;
  effective_account_id?: number | null;
  effective_account_name?: string | null;
  reason_text?: string | null;
  suspense_account_code?: string | null;
  suspense_account_name?: string | null;
  follows_key?: string | null;
  follows_label?: string | null;
  follows_notice?: string | null;
}

/**
 * Organization-scoped read-only accounting service.
 *
 * Consumes /api/organization/accounting/* endpoints exposed by the
 * operating_scope consolidation backend (Fase 5).
 */
@Injectable({ providedIn: 'root' })
export class OrgAccountingService {
  private readonly http = inject(HttpClient);
  private readonly apiUrl = environment.apiUrl;

  getChartOfAccounts(query?: Record<string, any>): Observable<ApiResponse<ChartAccountRow[]>> {
    return this.http.get<ApiResponse<ChartAccountRow[]>>(
      `${this.apiUrl}/organization/accounting/chart-of-accounts`,
      { params: this.toParams(query) },
    );
  }

  getJournalEntries(query?: Record<string, any>): Observable<ApiResponse<JournalEntryRow[]>> {
    return this.http.get<ApiResponse<JournalEntryRow[]>>(
      `${this.apiUrl}/organization/accounting/journal-entries`,
      { params: this.toParams(query) },
    );
  }

  /** FT2 · RT2.1: tipos de documento origen para el filtro de asientos. */
  getSourceDocumentTypes(): Observable<ApiResponse<Array<{ value: string; label: string }>>> {
    return this.http.get<ApiResponse<Array<{ value: string; label: string }>>>(
      `${this.apiUrl}/organization/accounting/journal-entries/source-document-types`,
    );
  }

  /** QUI-1112 (FQ7): existing documents of the organization for the entry origin. */
  searchSourceDocuments(query: {
    document_type: string;
    search?: string;
  }): Observable<ApiResponse<OrgSourceDocumentOption[]>> {
    const params: Record<string, string> = { document_type: query.document_type };
    if (query.search) params['search'] = query.search;
    return this.http.get<ApiResponse<OrgSourceDocumentOption[]>>(
      `${this.apiUrl}/organization/accounting/journal-entries/source-documents`,
      { params },
    );
  }

  /** F9-R4: «Nuevo asiento» from the organization. */
  createJournalEntry(dto: OrgCreateJournalEntryDto): Observable<ApiResponse<JournalEntryRow>> {
    return this.http.post<ApiResponse<JournalEntryRow>>(
      `${this.apiUrl}/organization/accounting/journal-entries`,
      dto,
    );
  }

  /** F9: financial reports by establishment and consolidated. */
  getFinancialReport<T>(
    kind: OrgFinancialReportKind,
    query: OrgFinancialReportQuery,
  ): Observable<ApiResponse<T>> {
    return this.http.get<ApiResponse<T>>(
      `${this.apiUrl}/organization/reports/financial/${kind}`,
      { params: this.toParams(query) },
    );
  }

  getFiscalPeriods(query?: Record<string, any>): Observable<ApiResponse<FiscalPeriodRow[]>> {
    return this.http.get<ApiResponse<FiscalPeriodRow[]>>(
      `${this.apiUrl}/organization/accounting/fiscal-periods`,
      { params: this.toParams(query) },
    );
  }

  /** C1 (Parte C) — reopen a closed month (owner/admin, reason >= 20 chars, audited). */
  reopenFiscalPeriod(
    id: number,
    reason: string,
    query?: Record<string, any>,
  ): Observable<ApiResponse<FiscalPeriodRow>> {
    return this.http.patch<ApiResponse<FiscalPeriodRow>>(
      `${this.apiUrl}/organization/accounting/fiscal-periods/${id}/reopen`,
      { reason },
      { params: this.toParams(query) },
    );
  }

  /** Concept catalog (labels) of the mapping keys, org mirror of the store one. */
  getAccountMappingKeys(): Observable<ApiResponse<AccountMappingKeyRow[]>> {
    return this.http.get<ApiResponse<AccountMappingKeyRow[]>>(
      `${this.apiUrl}/organization/accounting/mappings/keys`,
    );
  }

  getAccountMappings(query?: Record<string, any>): Observable<ApiResponse<AccountMappingRow[]>> {
    return this.http.get<ApiResponse<AccountMappingRow[]>>(
      `${this.apiUrl}/organization/accounting/mappings`,
      { params: this.toParams(query) },
    );
  }

  private toParams(query?: Record<string, any>): HttpParams {
    let params = new HttpParams();
    if (!query) return params;
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') {
        params = params.set(k, String(v));
      }
    }
    return params;
  }
}
