import type { BulkUploadType } from '../bulk-uploads/bulk-upload-log.types';
import type { BulkVariantStockResultDto } from '../products/dto';

/** Hard per-operation limit for Vex bulk imports (F1). */
export const BULK_IMPORT_MAX_RECORDS = 500;

/** Attachment reading page limit when inspecting spreadsheets. */
export const BULK_IMPORT_ATTACHMENT_PAGE_SIZE = 200;

/** Ephemeral session lifetime in Redis (seconds). */
export const BULK_IMPORT_SESSION_TTL_SECONDS = 3600;

export const BULK_IMPORT_ENTITIES = [
  'products',
  'customers',
  'suppliers',
  'menu_items',
  'recipes',
  'services',
  'employees',
  'memberships',
  // FV8 · TV8: asientos contables y saldos iniciales (importación fiscal de Vex).
  'journal_entries',
] as const;

export type BulkImportEntity = (typeof BULK_IMPORT_ENTITIES)[number];

/**
 * Live permission each apply route requires. The route decorator enforces it
 * through `PermissionsGuard`; `BulkImportService.apply` re-checks it against
 * the session's own `apply_endpoint`, so a session staged for one route can
 * never be written through another route with a weaker permission.
 */
export const BULK_IMPORT_APPLY_PERMISSIONS: Readonly<Record<string, string>> = {
  'store/bulk-import/products/apply': 'store:products:create',
  'store/bulk-import/customers/apply': 'store:customers:create',
  'store/bulk-import/suppliers/apply': 'store:inventory:suppliers:create',
  'store/bulk-import/menu-items/apply': 'store:menus:update',
  'store/bulk-import/recipes/apply': 'store:recipes:create',
  'store/bulk-import/services/apply': 'store:products:create',
  'store/bulk-import/service-stations/apply': 'store:reservations:update',
  'store/bulk-import/employees/apply': 'store:payroll:employees:bulk:upload',
  'store/bulk-import/memberships/apply': 'store:memberships:bulk_import',
  // FV8 · TV8: no HTTP route; only Vex's `apply_fiscal_import` applies it,
  // in process, after the preview and the explicit confirmation.
  'store/bulk-import/journal-entries/apply':
    'store:accounting:journal_entries:create',
};

export const BULK_IMPORT_MODES = ['create', 'update', 'upsert'] as const;
export type BulkImportMode = (typeof BULK_IMPORT_MODES)[number];

export const UNIQUENESS_RULES = ['reject', 'suffix', 'skip', 'update'] as const;
export type UniquenessRule = (typeof UNIQUENESS_RULES)[number];

export const ORPHAN_VARIANT_POLICIES = [
  'ask',
  'create_standalone',
  'discard',
] as const;
export type OrphanVariantPolicy = (typeof ORPHAN_VARIANT_POLICIES)[number];

export const SERVICE_IMPORT_KINDS = ['auto', 'plan', 'station'] as const;
export type ServiceImportKind = (typeof SERVICE_IMPORT_KINDS)[number];

export type MappingSource = 'explicit' | 'synonym' | 'content';

export interface MappedColumnEntry {
  header: string;
  field: string;
  source: MappingSource;
  confidence: number;
}

export interface UntrustedContentWarning {
  row: number;
  column: string;
  reason: string;
  excerpt: string;
}

export interface BulkImportRowIssue {
  row: number;
  field?: string;
  code: string;
  message: string;
  severity: 'error' | 'warning';
  suggestion?: string;
}

export interface BulkImportDuplicateResolution {
  row: number;
  original: string;
  resolved: string;
}

export interface BulkImportDuplicateGroup {
  field: string;
  value: string;
  rows: number[];
  resolution: UniquenessRule;
  proposed_values: BulkImportDuplicateResolution[];
}

export interface BulkProductVariantsSummary {
  parent_count: number;
  variant_count: number;
  expanded_from_columns: boolean;
  attribute_axes: string[];
  orphan_variants: Array<{
    row: number;
    parent_sku: string;
    sku?: string;
    name?: string;
    attributes?: Record<string, string>;
  }>;
  tier_conflict_rows: number[];
  orphan_policy: OrphanVariantPolicy;
  /** Variants (in rows that apply) declaring stock > 0, loaded as initial load. */
  variants_with_stock?: number;
  /** Units those variants declare; never the parent's stock spread or multiplied. */
  variant_stock_units?: number;
  /** Parent rows whose own stock is ignored because the product has variants. */
  parent_stock_ignored_rows?: number[];
}

/** Variant stock outcome of an apply page (or of the whole session). */
export interface BulkVariantStockSummary {
  loaded_variants: number;
  loaded_units: number;
  not_loaded_variants: number;
  /** Not-loaded variants per reason code (e.g. VARIANT_STOCK_NOT_OVERWRITTEN). */
  not_loaded_by_reason: Record<string, number>;
}

/** Columns of the file that say the same price, cost, salary or quantity: the person picks one. */
export interface RivalColumns {
  field: string;
  columns: string[];
}

export interface BulkImportColumnMapResult {
  entity: BulkImportEntity;
  file_name: string;
  sheet_name: string;
  total_file_rows: number;
  window_start: number;
  window_end: number;
  has_more_rows: boolean;
  headers: string[];
  mapped: MappedColumnEntry[];
  unmapped_with_data: string[];
  missing_required: string[][];
  rivals: RivalColumns[];
  sample_rows: Record<string, string>[];
  untrusted_warnings: UntrustedContentWarning[];
  suggested_uniqueness_rule?: UniquenessRule;
  detected_duplicates: BulkImportDuplicateGroup[];
}

export interface BulkPreparedRow {
  /** 1-based row number in the source file or inline array. */
  row_number: number;
  /** Validated & normalized payload ready for entity apply. */
  data: Record<string, unknown>;
  /** Action decided during dry-run. */
  action: 'create' | 'update' | 'skip' | 'error';
  /** Existing record ID if action === 'update'. */
  existing_id?: number;
  /** Issues specific to this row. */
  issues: BulkImportRowIssue[];
}

export interface BulkImportSessionSummary {
  total_rows: number;
  valid_rows: number;
  invalid_rows: number;
  warning_rows: number;
  will_create: number;
  will_update: number;
  will_skip: number;
}

export type BulkImportSessionStatus =
  | 'ready'
  | 'needs_decision'
  | 'applying'
  | 'completed'
  | 'partial'
  | 'failed';

export interface BulkImportApplyPageRecord {
  offset: number;
  limit: number;
  idempotency_key: string;
  applied_at: string;
  successful: number;
  created: number;
  updated: number;
  failed: number;
  skipped: number;
  variant_stock?: BulkVariantStockSummary;
}

export interface BulkImportSessionRecord {
  session_id: string;
  store_id: number;
  organization_id: number | null;
  user_id: number;
  entity: BulkImportEntity;
  upload_type: BulkUploadType;
  apply_endpoint: string;
  mode: BulkImportMode;
  attachment_id?: string;
  file_name: string;
  file_hash: string;
  sheet_name: string;
  total_file_rows: number;
  window_start: number;
  window_end: number;
  has_more_rows: boolean;
  column_mapping: MappedColumnEntry[];
  unmapped_with_data: string[];
  missing_required: string[][];
  uniqueness_rule: UniquenessRule;
  orphan_variant_policy: OrphanVariantPolicy;
  initial_load_requires_ack?: boolean;
  /**
   * Verbatim entry of `pending_decisions` that asks what to do with orphan
   * variants. It is the only decision an apply settles by itself, through
   * `orphan_variant_policy`; every other pending decision needs a new dry-run.
   */
  orphan_decision?: string;
  summary: BulkImportSessionSummary;
  rows: BulkPreparedRow[];
  issues: BulkImportRowIssue[];
  duplicates: BulkImportDuplicateGroup[];
  untrusted_warnings: UntrustedContentWarning[];
  variants_summary?: BulkProductVariantsSummary;
  duplicate_file_warning?: {
    id: number;
    created_at: string;
    file_name: string;
    status: string;
  } | null;
  /** Extra handler-specific context (e.g. default menu/section, service_kind). */
  handler_meta?: Record<string, unknown>;
  status: BulkImportSessionStatus;
  pending_decisions: string[];
  applied_pages: BulkImportApplyPageRecord[];
  applied_row_numbers: number[];
  created_at: string;
  updated_at: string;
}

export interface BulkImportDryRunInput {
  entity: BulkImportEntity;
  mode: BulkImportMode;
  attachment_id?: string;
  rows?: Record<string, unknown>[];
  sheet?: string;
  row_offset: number;
  row_limit: number;
  column_mapping?: Record<string, string>;
  uniqueness_rule: UniquenessRule;
  orphan_variant_policy: OrphanVariantPolicy;
  service_kind?: ServiceImportKind;
  default_menu_name?: string;
  default_section_name?: string;
  create_missing_dishes?: boolean;
  initial_load_ack?: boolean;
  /**
   * FV8 · TV8: journal entries only. When set, every row is a line of ONE
   * opening-balance entry dated on this cut-off day (AAAA-MM-DD).
   */
  opening_balance_date?: string;
}

export interface BulkImportDryRunContext {
  store_id: number;
  organization_id: number | null;
  user_id: number;
  permissions: string[];
  /** Parsed raw rows for the current window (each entry has row_number & mapped values). */
  raw_rows: Array<{ row_number: number; raw: Record<string, string>; mapped: Record<string, string> }>;
  headers: string[];
  mapped_columns: MappedColumnEntry[];
  unmapped_with_data: string[];
  missing_required: string[][];
  untrusted_warnings: UntrustedContentWarning[];
  input: BulkImportDryRunInput;
}

export interface BulkImportHandlerDryRunOutput {
  upload_type?: BulkUploadType;
  apply_endpoint?: string;
  rows: BulkPreparedRow[];
  issues: BulkImportRowIssue[];
  duplicates: BulkImportDuplicateGroup[];
  variants_summary?: BulkProductVariantsSummary;
  initial_load_requires_ack?: boolean;
  pending_decisions: string[];
  /** See `BulkImportSessionRecord.orphan_decision`. */
  orphan_decision?: string;
  handler_meta?: Record<string, unknown>;
}

export interface BulkImportApplyRowResult {
  row: number;
  status: 'created' | 'updated' | 'skipped' | 'failed';
  id?: number;
  label?: string;
  code?: string;
  message?: string;
  /** Products: which variants received their stock and which did not, and why. */
  variant_stock?: BulkVariantStockResultDto;
}

export interface BulkImportApplyOptions {
  offset: number;
  limit: number;
  idempotency_key: string;
  skip_invalid: boolean;
  orphan_variant_policy?: OrphanVariantPolicy;
  initial_load_ack?: boolean;
  /** Authenticated NestJS request user, forwarded to existing bulk services. */
  user?: unknown;
}

export interface BulkImportApplyResult {
  session_id: string;
  entity: BulkImportEntity;
  idempotency_key: string;
  replayed: boolean;
  status: 'completed' | 'partial' | 'failed';
  total_session_rows: number;
  processed_in_page: number;
  successful: number;
  created: number;
  updated: number;
  failed: number;
  skipped: number;
  remaining_rows: number;
  next_offset: number | null;
  done: boolean;
  results: BulkImportApplyRowResult[];
  variant_stock?: BulkVariantStockSummary;
}

export interface BulkImportEntityHandler {
  readonly entity: BulkImportEntity;
  readonly defaultUploadType: BulkUploadType;
  readonly defaultApplyEndpoint: string;
  readonly requiredPermission: string;

  dryRun(ctx: BulkImportDryRunContext): Promise<BulkImportHandlerDryRunOutput>;

  applyPage(
    session: BulkImportSessionRecord,
    rows: BulkPreparedRow[],
    options: BulkImportApplyOptions,
  ): Promise<BulkImportApplyRowResult[]>;
}
