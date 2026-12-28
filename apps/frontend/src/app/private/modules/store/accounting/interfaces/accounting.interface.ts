import { OrganizationOwnership } from '../../../../../shared/utils/organization-owned.util';
// ── Chart of Accounts ──────────────────────────────────────────────
export interface ChartAccount {
  id: number;
  organization_id: number;
  code: string;
  name: string;
  account_type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
  nature: 'debit' | 'credit';
  parent_id?: number;
  level: number;
  is_active: boolean;
  accepts_entries: boolean;
  /** Present when requested with `with_movements=true`. */
  has_movements?: boolean;
  children?: ChartAccount[];
  created_at: string;
  updated_at: string;
}

export interface CreateAccountDto {
  code: string;
  name: string;
  account_type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
  nature: 'debit' | 'credit';
  parent_id?: number;
  is_active?: boolean;
  accepts_entries?: boolean;
}

export interface UpdateAccountDto {
  name?: string;
  account_type?: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
  nature?: 'debit' | 'credit';
  parent_id?: number;
  is_active?: boolean;
  accepts_entries?: boolean;
}

// ── Journal Entries ────────────────────────────────────────────────
export interface JournalEntry {
  id: number;
  entry_number: string;
  entry_type: string;
  status: 'draft' | 'posted' | 'voided';
  fiscal_period_id: number;
  entry_date: string;
  description?: string;
  source_type?: string;
  source_id?: number;
  /** FT1 · RT1.2: documento origen legible (nunca ids). */
  source?: EntrySource;
  /** Etiquetas en español del tipo y el estado. */
  entry_type_label?: string;
  status_label?: string;
  store?: { id: number; name: string } | null;
  total_debit: number;
  total_credit: number;
  lines?: EntryLine[];
  fiscal_period?: FiscalPeriod;
  created_at: string;
  updated_at: string;
}

export interface EntryLine {
  id: number;
  journal_entry_id?: number;
  account_id: number;
  account?: ChartAccount;
  description?: string;
  debit_amount: number;
  credit_amount: number;
  /** FT1 · RT1.2: «ACME S.A.S. · NIT 900123456-7» y tienda de la línea. */
  third_party_display?: string | null;
  store_name?: string | null;
  /** FV6 fix1 (P-FV6.2 = A): centro de costo de la línea, por código y nombre. */
  cost_center?: { code: string; name: string } | null;
}

export type EntrySourceStatus = 'linked' | 'unavailable' | 'typed' | 'manual' | 'without_source';

export interface EntrySourceRoute {
  path: string;
  query_params?: Record<string, string>;
}

/** FT1 · RT1.2/RT1.4: origen del asiento tal como lo ve el usuario. */
export interface EntrySource {
  status: EntrySourceStatus;
  display: string;
  label: string;
  operation: string | null;
  reference: string | null;
  document_type: string | null;
  document_id: number | null;
  third_party: { name: string | null; tax_id: string | null } | null;
  route: EntrySourceRoute | null;
  reversal_of_entry_number: string | null;
}

/** FT1 · RT1.3: asientos de un documento. */
export interface EntriesBySource {
  document: { label: string; reference: string | null; display: string };
  entries: JournalEntry[];
  totals: { count: number; total_debit: number; total_credit: number };
}

/** FT1 · RT1.5: documento existente elegible como origen del asiento manual. */
export interface SourceDocumentOption {
  document_type: string;
  document_id: number;
  label: string;
  reference: string | null;
  display: string;
  third_party_name: string | null;
  third_party_tax_id: string | null;
  document_date: string | null;
}

export interface CreateEntryLineDto {
  account_id: number;
  description?: string;
  debit_amount: number;
  credit_amount: number;
}

export interface CreateJournalEntryDto {
  entry_type: string;
  fiscal_period_id: number;
  entry_date: string;
  description?: string;
  /** FT1 · RT1.5: origen elegido de la lista (nunca texto libre). */
  source_document_type?: string;
  source_document_id?: number;
  lines: CreateEntryLineDto[];
}

export interface UpdateJournalEntryDto {
  entry_type?: string;
  fiscal_period_id?: number;
  entry_date?: string;
  description?: string;
  lines?: CreateEntryLineDto[];
}

// ── Fiscal Periods ─────────────────────────────────────────────────
export interface FiscalPeriod {
  id: number;
  organization_id: number;
  name: string;
  start_date: string;
  end_date: string;
  status: 'open' | 'closing' | 'closed';
  created_at: string;
  updated_at: string;
  /** C1 (Parte C): el año está cerrado (cierre anual) y no se puede reabrir. */
  year_locked?: boolean;
}

export interface CreateFiscalPeriodDto {
  name: string;
  start_date: string;
  end_date: string;
}

// ── Reports ────────────────────────────────────────────────────────
export interface ReportQueryDto {
  fiscal_period_id?: number;
  account_id?: number;
  start_date?: string;
  end_date?: string;
}

export type ReportAccountSection =
  | 'asset'
  | 'liability'
  | 'equity'
  | 'revenue'
  | 'operating_expense'
  | 'cost_of_sales'
  | 'production_cost'
  | 'memorandum';

/** Account row shared by every accounting report. Synthetic rows have no account_id. */
export interface ReportAccountRow {
  account_id: number | null;
  account_code: string;
  account_name: string;
  account_type: string;
  nature: 'debit' | 'credit' | string;
  section: ReportAccountSection;
  total_debit: number;
  total_credit: number;
  /** Raw debit - credit. */
  balance: number;
  /** Sign already correct for display; show as is. */
  signed_balance: number;
  is_synthetic?: boolean;
}

export interface ReportBasis {
  accounting_entity_id: number | null;
  fiscal_period_id: number;
  fiscal_period_name: string;
  mode: 'period' | 'cumulative';
  from_date: string | null;
  cut_off_date: string;
  included_statuses: string[];
}

export interface UnpostedDocumentsNotice {
  auto_accounting_enabled: boolean;
  sales: number;
  purchases: number;
  payments: number;
  total: number;
  message: string | null;
}

export interface ReportEnvelope {
  fiscal_period: FiscalPeriod | null;
  basis: ReportBasis | null;
  unposted_documents: UnpostedDocumentsNotice | null;
}

export interface TrialBalanceReport extends ReportEnvelope {
  accounts: ReportAccountRow[];
  totals: {
    total_debit: number;
    total_credit: number;
    difference: number;
    is_balanced: boolean;
  };
}

export interface ReportAccountGroup {
  accounts: ReportAccountRow[];
  total: number;
}

export interface BalanceSheetReport extends ReportEnvelope {
  assets: ReportAccountGroup;
  liabilities: ReportAccountGroup;
  equity: ReportAccountGroup & { accounts_total?: number };
  result_of_the_year: {
    year: number;
    current: number;
    prior_unclosed: number;
  } | null;
  memorandum_accounts: {
    note: string;
    accounts: ReportAccountRow[];
    total_debit: number;
    total_credit: number;
  } | null;
  balance_check: {
    total_assets: number;
    total_liabilities_and_equity: number;
    difference: number;
    is_balanced: boolean;
  };
}

export interface IncomeStatementReport extends ReportEnvelope {
  revenue: ReportAccountGroup;
  cost_of_sales: ReportAccountGroup;
  production_costs: ReportAccountGroup;
  gross_profit: number;
  operating_expenses: ReportAccountGroup;
  /** Legacy: classes 5 + 6 + 7. */
  expenses: ReportAccountGroup;
  net_income: number;
}

export interface GeneralLedgerLine {
  line_id: number;
  entry_id: number;
  entry_number: string;
  entry_date: string;
  entry_description: string | null;
  entry_type: string | null;
  entry_status: string | null;
  store: { id: number; name: string } | null;
  line_description: string | null;
  third_party_name: string | null;
  debit_amount: number;
  credit_amount: number;
  running_balance: number;
}

export interface GeneralLedgerReport extends ReportEnvelope {
  account: {
    id: number;
    code: string;
    name: string;
    account_type: string;
    nature: string;
  };
  opening_balance: number;
  lines: GeneralLedgerLine[];
  totals: {
    total_debit: number;
    total_credit: number;
    final_balance: number;
  };
  closing_balance: number;
}

export interface UnpostedDocumentRow {
  type: 'sales' | 'purchases' | 'payments';
  document_label: string;
  number: string;
  date: string;
  amount: number;
}

export interface UnpostedDocumentsList {
  fiscal_period: FiscalPeriod | null;
  summary: UnpostedDocumentsNotice | Record<string, unknown> | null;
  data: UnpostedDocumentRow[];
  meta: { total: number; page: number; limit: number };
}

export type ClosePreflightCode =
  | 'draft_entries'
  | 'unposted_documents'
  | 'unfinished_reconciliations'
  | 'vat_draft_pending';

export interface ClosePreflightCheck {
  code: ClosePreflightCode;
  severity: 'blocking' | 'warning';
  count: number;
  message: string;
}

export interface ClosePreflightResult {
  can_proceed: boolean;
  checks: ClosePreflightCheck[];
}

// ── Account Mappings ──────────────────────────────────────────────
export interface AccountMapping {
  mapping_key: string;
  account_code: string;
  account_id?: number;
  description: string;
  source: 'store' | 'organization' | 'default';
  /** Who chose the account: the person or the system (default/proposal). */
  origin?: 'user' | 'system';
  /**
   * Exact decision the posting engine applies (backend resolver):
   * `equivalent` = another account with the same meaning is used;
   * `meaning_mismatch`/`missing`/`inactive`/`not_postable` = the entry goes to
   * the suspense account «Partidas por Clasificar».
   */
  account_status?: 'ok' | 'equivalent' | 'meaning_mismatch' | 'missing' | 'inactive' | 'not_postable';
  /** Name of the account in the store's plan for the row's code. */
  plan_account_name?: string;
  effective_account_code?: string;
  effective_account_id?: number;
  effective_account_name?: string;
  /** Spanish reason when the row cannot be used as is. */
  reason_text?: string;
  /** Suspense account the engine uses instead (null = entries stay pending). */
  suspense_account_code?: string | null;
  suspense_account_name?: string | null;
  /** Member of a balance group: it uses the canonical key's account (edited there). */
  follows_key?: string | null;
  follows_label?: string | null;
  follows_notice?: string | null;
  /** The row points at exactly the system default code (backend `getMappings`). */
  is_system_default?: boolean;
}

// ── Query / List ───────────────────────────────────────────────────
export interface QueryJournalEntryDto {
  search?: string;
  page?: number;
  limit?: number;
  sort_by?: string;
  sort_order?: 'asc' | 'desc';
  status?: string;
  fiscal_period_id?: number;
  date_from?: string;
  date_to?: string;
  /** FT1 · RT1.4 */
  source_status?: 'without_source' | 'manual';
  source_document_type?: string;
  /** FT2 · RT2.1 */
  entry_type?: string;
  source_document_number?: string;
  account_code?: string;
  third_party?: string;
  /** FV6 fix1/fix2: código del centro de costo de la línea (nunca id). */
  cost_center?: string;
  amount_min?: string;
  amount_max?: string;
}

export interface AccountingListResponse<T> {
  data: T[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

export interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
  timestamp?: string;
  path?: string;
}

/**
 * Shape of a successful paginated response from the backend
 * (ResponseService.paginated()).
 */
export interface PaginatedApiResponse<T> {
  success: boolean;
  data: T[];
  message?: string;
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    hasNextPage: boolean;
    hasPreviousPage: boolean;
  };
}

// ── Bank Reconciliation ─────────────────────────────────────────
export interface BankAccountStoreAssignment {
  store_id: number;
  store?: { id: number; name: string } | null;
}

export interface BankAccount {
  id: number;
  name: string;
  account_number: string;
  bank_name: string;
  bank_code?: string | null;
  bre_b_key?: string | null;
  currency: string;
  /** `null`: cuenta compartida cuyos saldos solo ve su responsable. */
  opening_balance: number | null;
  current_balance: number | null;
  status: 'active' | 'inactive' | 'closed';
  store_id?: number | null;
  store?: { id: number; name: string } | null;
  available_in_all_stores?: boolean;
  store_assignments?: BankAccountStoreAssignment[];
  assigned_store_ids?: number[];
  can_edit?: boolean;
  chart_account_id?: number;
  chart_account?: ChartAccount;
  column_mapping?: ColumnMappingConfig;
  unreconciled_count?: number;
  created_at: string;
}

export interface BankAccountPayload extends Partial<BankAccount> {
  store_ids?: number[];
}

export interface BankAccountScopeStore {
  id: number;
  name: string;
  store_code?: string | null;
  is_active: boolean;
}

export interface BankAccountDuplicateWarningItem {
  id: number;
  name: string;
  bank_name: string;
  store_id: number | null;
  store_name: string | null;
  status: string;
}

export interface BankAccountDuplicateWarning {
  account_number: string;
  accounts: BankAccountDuplicateWarningItem[];
}

export interface BankAccountScopeContext {
  fiscal_scope: 'STORE' | 'ORGANIZATION';
  can_manage_accounts: boolean;
  can_manage_organization_accounts: boolean;
  current_store_id: number;
  stores: BankAccountScopeStore[];
  duplicate_number_warnings: BankAccountDuplicateWarning[];
}

export interface ColumnMappingConfig {
  date_column: string;
  description_column: string;
  amount_column?: string;
  debit_column?: string;
  credit_column?: string;
  reference_column?: string;
  external_id_column?: string;
  date_format?: string;
  decimal_separator?: '.' | ',';
  skip_rows?: number;
}

export interface BankTransaction {
  id: number;
  bank_account_id: number;
  transaction_date: string;
  description: string;
  amount: number;
  type: 'debit' | 'credit';
  reference?: string;
  external_id?: string;
  counterparty?: string;
  is_reconciled: boolean;
}

export interface BankReconciliation {
  id: number;
  bank_account_id: number;
  bank_account?: BankAccount;
  period_start: string;
  period_end: string;
  opening_balance: number;
  statement_balance: number;
  reconciled_balance: number;
  difference: number;
  status: 'draft' | 'in_progress' | 'completed';
  total_matches?: number;
  unmatched_bank?: number;
  unmatched_accounting?: number;
  /** Conciliación nueva (QUI-1330): lo que falta por explicar. */
  difference_to_explain?: number | null;
  previous_method?: boolean;
  can_operate?: boolean;
  created_at: string;
}

export interface ReconciliationMatch {
  id: number;
  bank_transaction_id: number;
  accounting_entry_id?: number;
  match_type: 'auto' | 'manual';
  confidence_score?: number;
  bank_transaction?: BankTransaction;
  accounting_entry?: JournalEntry;
}

// QUI-1330 — conciliación nueva, detrás del interruptor por tienda.
/** Con qué se compara el banco: los libros, o ventas y gastos. */
export type ReconciliationBasis = 'ledger' | 'sales';

export interface BankReconciliationCapabilities {
  enabled: boolean;
  basis: ReconciliationBasis | null;
  /** P11: la tienda puede decidir que nadie reabre lo cerrado. */
  allow_reopen?: boolean;
}

export type ReconciliationSupportKind = 'entry' | 'payment' | 'expense';

export interface ReconciliationSupport {
  kind: ReconciliationSupportKind;
  id: number;
  date: string;
  label: string;
  description: string;
  amount: number;
  type: 'debit' | 'credit';
  required: boolean;
  selectable: boolean;
  blocked_by?: 'other_reconciliation' | 'other_period_reversal';
  /** De un periodo ya cerrado: solo lo cruza una persona. */
  closed_period?: boolean;
  /** Fecha en los días vecinos al periodo: se ofrece, no es obligatorio. */
  neighbor?: boolean;
  /** Quedó pendiente en un cierre anterior. */
  carried?: boolean;
  /** Asiento del saldo inicial: no pasó por el banco. */
  opening?: boolean;
}

export type ReconciliationSupportRef = Pick<ReconciliationSupport, 'kind' | 'id'>;

/** Candidato para un movimiento pendiente, con su motivo. */
export interface ReconciliationSuggestion {
  line_ids: number[];
  supports: ReconciliationSupportRef[];
  confidence: number;
  reason: string;
}

export interface ReconciliationReviewLine extends BankTransaction {
  match_id: number | null;
  is_matched: boolean;
  /** Quedó pendiente en un cierre anterior. */
  carried?: boolean;
  /** Ya la usa otra conciliación: aquí no se puede cruzar. */
  blocked_by?: 'other_reconciliation';
  suggestions?: ReconciliationSuggestion[];
}

export interface ReconciliationReviewMatch extends ReconciliationMatch {
  supported: boolean;
  support: Pick<
    ReconciliationSupport,
    'kind' | 'id' | 'label' | 'description'
  > | null;
  /** Todos los registros del cruce: puede ser más de uno. */
  supports: Pick<
    ReconciliationSupport,
    'kind' | 'id' | 'label' | 'description' | 'amount' | 'type'
  >[];
  /** Los movimientos cruzados juntos comparten esta clave. */
  group_key: string;
  /** Lo cruzó Vendix sin estar seguro: conviene revisarlo (P4). */
  probable: boolean;
  match_reason?: string | null;
}

export interface ReconciliationBooks {
  status: 'ok' | 'missing_ledger_account' | 'shared_ledger_account';
  balance: number | null;
  difference: number | null;
  /** La organización tiene registros en esta cuenta que la tienda no ve. */
  partial?: boolean;
}

/** QUI-1330 (E4) — un cierre y, si la hubo, su reapertura. */
export interface ReconciliationClosing {
  id: number;
  closed_at: string;
  closed_by: string | null;
  note: string | null;
  reopened_at: string | null;
  reopened_by: string | null;
  reopen_reason: string | null;
}

/** Lo que quedó sin cruzar al cerrar; el valor lleva su signo. */
export interface ReconciliationPendingItem {
  date: string;
  label?: string;
  description: string;
  amount: number;
}

export interface ReconciliationCause {
  bank_transaction_id: number;
  kind: string;
  label: string;
  reason: string;
  source: 'rules' | 'ai';
  /** Un gasto registrado por el mismo valor: puede ser este pago. */
  notice?: string;
  /** Ventas o cartera por el mismo valor: decide una persona (P8). */
  candidates: { kind: 'order' | 'receivable'; id: number; label: string }[];
}

export interface AdjustmentAccount {
  id: number;
  code: string;
  name: string;
}

/** QUI-1330 (E3) — ajuste sugerido: no es un asiento hasta aprobarlo. */
export interface AdjustmentProposal {
  key: string;
  concept: string;
  label: string;
  reason: string;
  source: 'rules' | 'ai';
  confidence: number;
  amount: number;
  bank_transaction_ids: number[];
  supports: (Pick<ReconciliationSupport, 'kind' | 'id' | 'label' | 'date'> & {
    amount: number;
  })[];
  account: AdjustmentAccount | null;
  account_fixed: boolean;
  /** Traslado: el movimiento del otro banco. */
  counterpart?: { bank_account_name: string; date: string; description: string };
  /** El gasto que ya está en los libros y se pasa a este banco. */
  recorded?: {
    id: number;
    label: string;
    description: string;
    date: string;
    amount: number;
  }[];
  /** Otro registro por el mismo valor que conviene revisar antes de aprobar. */
  notice?: string;
  /** Descuento de tarjetas: se reparte según el soporte antes de aprobar. */
  parts?: AdjustmentPart[];
}

export interface AdjustmentPart {
  concept: string;
  label: string;
  account: AdjustmentAccount | null;
}

export interface AppliedAdjustment {
  id: number;
  concept: string;
  label: string;
  amount: number;
  movements: number;
  /** Las cuentas a las que fue: varias si se repartió. */
  parts: {
    label: string;
    amount: number;
    account: AdjustmentAccount | null;
  }[];
  accounting_entry_id: number | null;
  entry_number: string | null;
  voided: boolean;
  approved_by: string | null;
  approved_at: string;
}

export interface ReconciliationAdjustments {
  can_adjust: boolean;
  ai: 'available' | 'no_quota' | 'off';
  can_ask_ai: number;
  causes: ReconciliationCause[];
  proposals: AdjustmentProposal[];
  applied: AppliedAdjustment[];
}

export interface AdjustmentChoice {
  key: string;
  bank_transaction_ids: number[];
}

export interface AdjustmentApproval extends AdjustmentChoice {
  account_id?: number;
  amount: number;
  parts?: { concept: string; account_id: number; amount: number }[];
  /** Obligatorio si alguna parte es una retención. */
  withheld_by?: WithheldBy;
}

/** Quien practicó la retención: el banco o la pasarela. */
export interface WithheldBy {
  tax_id: string;
  name: string;
}

export interface ReconciliationReview {
  id: number;
  bank_account_id: number;
  bank_account?: BankAccount;
  period_start: string;
  period_end: string;
  status: BankReconciliation['status'];
  basis: ReconciliationBasis | null;
  /** `null` = cuenta compartida que concilia otra persona. */
  opening_balance: number | null;
  statement_balance: number | null;
  reconciled_balance: number | null;
  difference: number | null;
  previous_method: boolean;
  can_operate: boolean;
  can_complete: boolean;
  books: ReconciliationBooks | null;
  /** Saldo final − (saldo inicial + movimientos importados). */
  statement_gap?: number | null;
  /** Parte de la diferencia que no sale de ningún pendiente. */
  unidentified?: number | null;
  /** Cruzado con registros de después del periodo. */
  later_matched?: number | null;
  has_invalid_matches?: boolean;
  closings?: ReconciliationClosing[];
  /** Solo en lo cerrado: lo que pasó al periodo siguiente. */
  closing_pending?: {
    bank: ReconciliationPendingItem[];
    records: ReconciliationPendingItem[];
  } | null;
  can_reopen?: boolean;
  matches: ReconciliationReviewMatch[];
  bank_transactions: ReconciliationReviewLine[];
  supports: ReconciliationSupport[];
  summary: {
    matched: number;
    unmatched_bank: number;
    unmatched_accounting: number;
    difference: number | null;
  };
}

export interface ImportStatementResult {
  imported: number;
  duplicates_skipped: number;
  errors: string[];
}

/** QUI-1330 — lo que la persona escribe o confirma al cargar un extracto. */
export interface StatementOptions {
  password?: string;
  opening_balance?: number;
  closing_balance?: number;
  include_similar?: boolean;
  /** Cuántos parecidos vio la persona al marcarlo. */
  similar_seen?: number;
}

/** QUI-1330 — extracto leído, antes de cargarlo. */
export interface StatementPreview {
  transactions: {
    date: string;
    description: string;
    amount: number;
    type: 'credit' | 'debit';
  }[];
  total_parsed: number;
  duplicates_found: number;
  new_transactions: number;
  errors: string[];
  account_number?: string | null;
  opening_balance: number | null;
  closing_balance: number | null;
  statement: {
    bank: { code: string; name: string; tested: boolean } | null;
    account_check: 'match' | 'mismatch' | 'unknown';
    period_start: string;
    period_end: string;
    period_source: 'header' | 'movements';
    read_method: 'rules' | 'ai';
    credits: number;
    debits: number;
    gap: number | null;
    break_at: string | null;
    similar: number;
    /** Hay líneas sin leer: el saldo impreso no se puede cambiar. */
    balances_locked?: { opening: boolean; closing: boolean };
    /** El archivo nombra otro banco fuera del encabezado: solo avisa. */
    other_bank?: string | null;
    problem:
      | 'account_mismatch'
      | 'bank_mismatch'
      | 'balances_missing'
      | 'balances_mismatch'
      | null;
  };
}

/** QUI-1330 — extracto original guardado. */
export interface BankStatementFile {
  id: number;
  file_name: string;
  period_start: string | null;
  period_end: string | null;
  has_file: boolean;
}

export interface AutoMatchResult {
  total_matched: number;
  /** De esos, los que conviene revisar. */
  probable_matches?: number;
  remaining_unmatched_bank: number;
  remaining_unmatched_accounting: number;
}

// ── Unassigned Payments (E.2 — CP-POLLO-ARABE-727 / QUI-728) ───────
export interface AssignableBankAccount {
  id: number;
  name: string;
  bank_name: string;
  account_number: string;
}

export interface UnassignedPayment {
  payment_id: number;
  order_id: number;
  order_number: string | null;
  amount: number;
  currency: string | null;
  state: string;
  paid_at: string | null;
  payment_method: string | null;
  payment_method_display: string | null;
  gateway_reference: string | null;
  customer_alias: string | null;
}

/**
 * El listado de pagos sin asignar agrega `total_amount` a la meta: es la suma
 * del CONJUNTO filtrado, no de la página. Sumarlo en el cliente sobre las filas
 * visibles daba el total de 25 de 80 pagos.
 */
export interface UnassignedPaymentsResponse
  extends PaginatedApiResponse<UnassignedPayment> {
  meta: PaginatedApiResponse<UnassignedPayment>['meta'] & {
    total_amount: number;
  };
}

// ── Fixed Assets ────────────────────────────────────────────────
export interface FixedAssetCategory {
  id: number;
  name: string;
  default_useful_life_months: number;
  default_depreciation_method: 'straight_line' | 'declining_balance';
  default_salvage_percentage: number;
  /** Depreciación acumulada propia (subcuenta 1592xx); null = mapeo. */
  depreciation_account_code?: string | null;
  /** Gasto por depreciación propio (auxiliar de 5160, 5165, 5260, 5265 o 73); null = mapeo. */
  expense_account_code?: string | null;
  /** Cuenta del activo propia (auxiliar 15xx, no 1592/1597); null = mapeo de la baja. */
  asset_account_code?: string | null;
  is_active: boolean;
}

export interface FixedAsset extends OrganizationOwnership {
  id: number;
  category_id?: number;
  category?: FixedAssetCategory;
  asset_number: string;
  name: string;
  description?: string;
  acquisition_date: string;
  acquisition_cost: number;
  salvage_value: number;
  useful_life_months: number;
  depreciation_method: 'straight_line' | 'declining_balance';
  status: 'active' | 'fully_depreciated' | 'retired' | 'disposed';
  accumulated_depreciation: number;
  book_value?: number;
  depreciation_start_date?: string;
  retirement_date?: string;
  disposal_date?: string;
  disposal_amount?: number;
  notes?: string;
  created_at: string;
}

export interface DepreciationEntry {
  id: number;
  fixed_asset_id: number;
  period_date: string;
  depreciation_amount: number;
  accumulated_total: number;
  book_value: number;
  accounting_entry_id?: number;
  status: 'pending' | 'posted';
  created_at: string;
}

export interface DepreciationScheduleEntry {
  month: number;
  period_date: string;
  depreciation_amount: number;
  accumulated_total: number;
  book_value: number;
}

export interface AssetReportRow {
  id: number;
  asset_number: string;
  name: string;
  category_name?: string;
  acquisition_cost: number;
  accumulated_depreciation: number;
  book_value: number;
  status: string;
  useful_life_months: number;
}

// ── Budgets ─────────────────────────────────────────────────────
export interface Budget extends OrganizationOwnership {
  id: number;
  fiscal_period_id: number;
  fiscal_period?: FiscalPeriod;
  name: string;
  description?: string;
  status: 'draft' | 'approved' | 'active' | 'closed';
  variance_threshold?: number;
  store_id?: number;
  budget_lines?: BudgetLine[];
  approved_at?: string;
  created_at: string;
}

export interface BudgetLine {
  id: number;
  budget_id: number;
  account_id: number;
  account?: ChartAccount;
  month_01: number;
  month_02: number;
  month_03: number;
  month_04: number;
  month_05: number;
  month_06: number;
  month_07: number;
  month_08: number;
  month_09: number;
  month_10: number;
  month_11: number;
  month_12: number;
  total_budgeted: number;
}

export interface VarianceRow {
  account_id: number;
  account_code: string;
  account_name: string;
  budgeted: number;
  actual: number;
  variance: number;
  variance_pct: number;
}

export interface MonthlyTrendData {
  month: number;
  budgeted_total: number;
  actual_total: number;
}

export interface VarianceAlert {
  account_id: number;
  account_code: string;
  account_name: string;
  budgeted: number;
  actual: number;
  variance: number;
  variance_pct: number;
}

// ── Consolidation ───────────────────────────────────────────────
export interface ConsolidationSession {
  id: number;
  fiscal_period_id: number;
  fiscal_period?: FiscalPeriod;
  name: string;
  session_date: string;
  status: 'draft' | 'in_progress' | 'completed' | 'cancelled';
  notes?: string;
  completed_at?: string;
  adjustments_count?: number;
  intercompany_count?: number;
  created_at: string;
}

export interface IntercompanyTransaction {
  id: number;
  session_id: number;
  from_store_id: number;
  from_store?: { id: number; name: string };
  to_store_id: number;
  to_store?: { id: number; name: string };
  entry_id: number;
  account_id: number;
  account?: ChartAccount;
  amount: number;
  eliminated: boolean;
  eliminated_at?: string;
}

export interface ConsolidationAdjustment {
  id: number;
  session_id: number;
  account_id: number;
  account?: ChartAccount;
  type: 'elimination' | 'reclassification' | 'adjustment';
  debit_amount: number;
  credit_amount: number;
  description: string;
  store_id?: number;
}

export interface ConsolidatedReport {
  stores?: Array<{ store: { id: number; name: string }; balance: any }>;
  combined: any;
  adjustments: ConsolidationAdjustment[];
  consolidated: any;
}

export interface CreateConsolidationSessionDto {
  fiscal_period_id: number;
  name: string;
  notes?: string;
}

export interface CreateConsolidationAdjustmentDto {
  account_id: number;
  type: 'elimination' | 'reclassification' | 'adjustment';
  debit_amount: number;
  credit_amount: number;
  description: string;
}

/** FT2 · RT4.1: libro auxiliar por cuenta y por tercero (`reports/auxiliary-ledger`). */
export interface AuxiliaryLedgerLine {
  /** Solo para abrir el asiento; nunca se pinta. */
  entry_id: number;
  entry_number: string;
  entry_date: string;
  entry_description: string | null;
  line_description: string | null;
  source: EntrySource | null;
  third_party_name: string | null;
  third_party_tax_id: string | null;
  third_party_display: string | null;
  store_name: string | null;
  /** FV6 fix1: nombre del centro de costo de la línea. */
  cost_center_name?: string | null;
  debit_amount: number;
  credit_amount: number;
  running_balance: number;
}

export interface AuxiliaryLedgerAccount {
  account_code: string;
  account_name: string;
  nature: 'debit' | 'credit' | string;
  nature_label: string;
  opening_balance: number;
  total_debit: number;
  total_credit: number;
  closing_balance: number;
  lines: AuxiliaryLedgerLine[];
}

export interface AuxiliaryLedgerReport {
  account: { code: string; name: string } | null;
  third_party: { name: string | null; tax_id: string | null; display: string | null } | null;
  /** FV6 fix1: centro de costo elegido. */
  cost_center?: { code: string; name: string } | null;
  date_from: string | null;
  date_to: string | null;
  accounts: AuxiliaryLedgerAccount[];
  totals: { opening_balance: number; total_debit: number; total_credit: number; closing_balance: number };
  lines_truncated: boolean;
  line_limit: number;
}
