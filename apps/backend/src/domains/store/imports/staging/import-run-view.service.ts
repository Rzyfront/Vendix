import { Injectable, Logger, Optional } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { generateSlug, slugLookupCandidates } from '@common/utils/slug.util';
import { localDateString, resolveStoreTimezoneOrDefault } from '@common/utils/store-timezone.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { parseBooleanCell } from '../../products/services/product-type-cell.util';
import { isPayrollArchiveKind, missingPayrollPermissions, type ImportArchiveTargetCard } from '../archive/import-archive-payroll';
import { ImportStockEntryCheck } from '../accounting/import-stock-entry.check';
import { importWaitingTable } from '../apply/import-apply-approvals';
import { importLoadModules, importPagesDone, readApplyCursor, type ImportPagesDb } from '../apply/import-apply-pages';
import { stockColumnMovement, type ImportApplyHandlerHooks } from '../apply/import-apply.types';
import { AiConsentService } from '../ai/ai-consent.service';
import { AiPauseService } from '../analysis/ai-pause.service';
import { ImportPlanCapabilitiesService } from '../ai/import-plan-capabilities.service';
import { maskClassifierCell } from '../classify/masker';
import {
  IMPORT_ALL_OR_NOTHING_TARGETS,
  IMPORT_LIMITS,
  IMPORT_ORIGINAL_MAX_AGE_HOURS,
  importCanContinueUntil,
  importRunCanExtend,
} from '../contracts/import-decisions';
import { VENDIX_TEMPLATE_SYSTEM } from '../classify/cascade/rule-level';
import { IMPORT_FORMAT_TARGETS } from '../classify/cascade/target-catalog';
import { historyEvidence, isChosenHistoryTarget, isHistoryRecord, isPastStock, tableNameOf, type HistoryEvidence } from '../classify/cascade/signatures';
import { IMPORT_TARGET_LABELS } from '../classify/cascade/target-labels';
import {
  IMPORT_FORMAT_CLASSES,
  IMPORT_SOURCE_ERROR_CODES,
  IMPORT_TARGET_KEYS,
  IMPORT_TARGET_MOVEMENTS,
  importCanLoad,
  importTargetEnabled,
  isImportMovementKind,
  isImportTargetKey,
  isImportDeferredKind,
  isImportUnsupportedKind,
  isNeedsInputReason,
  type FieldSpec,
  type FieldSpecType,
  type ImportAiBatchReason,
  type ImportDecisionView,
  type ImportDocumentCheckView,
  type ImportDocumentHeaderField,
  type ImportExistingFieldChange,
  type ImportExistingMatch,
  type ImportExtractedBy,
  type ImportFormatClass,
  type ImportRelationView,
  type ImportRowAction,
  type ImportRowChoice,
  type ImportRowIssue,
  type ImportRowStatus,
  type ImportRunActionId,
  type ImportRunCounters,
  type ImportRunFailureCode,
  type ImportRunStatus,
  type ImportRunView,
  type ImportSourceErrorCode,
  type ImportSourceView,
  type ImportStockEntryView,
  type ImportTableCounts,
  type ImportTableNotice,
  type ImportTableView,
  type ImportTargetKey,
  type MovementKind,
  type NeedsInputReason,
  type RelationSpec,
} from '../contracts/imports-contract';
import type { ApplyCtx, ImportTargetHandler } from '../contracts/import-target-handler.types';
import { importAiReadOn, importTableScopeRejection, type ImportScopedTable } from '../common/import-scope';
import { importLargeOn, importLoadRowLimit, importPeriodsOf, importRowLimit, type ImportRowLimit } from '../extract/tabular/tabular-limits';
import { isDocumentTable, printedAmount } from '../extract/document/document-extraction.validator';
import { DOCUMENT_HEADER_LABELS } from '../extract/document/pdf-text-table.extractor';
import { failedAiPages, fixedPages, handwrittenPages, improvablePages, rereadFailedPages, type HandwrittenTable } from '../extract/document/reread-pages';
import { documentLinesDeliveryView } from '../adapters/document-lines/document-lines-delivery';
import { taxIssueForReader } from '../adapters/products-tax-change';
import {
  IMPORT_EXISTING_CODES,
  IMPORT_MATCHED_OTHER_STORE,
  hasExistingHooks,
  importKeepsExisting,
  importMatchedByFilter,
  type ImportExistingDetail,
  type ImportExistingHooks,
  type ImportMatchFilter,
  type ImportMatchIssue,
} from '../match/import-existing.types';
import {
  IMPORT_CHOICE_TARGETS,
  IMPORT_CHOSEN_MOVEMENT,
  IMPORT_CHOSEN_STOCK_MOVEMENT,
  choicesFor,
  importReadCtx,
  isChosenRow,
  isImportExistingChoice,
  shownChanges,
  shownFieldChanges,
} from '../match/import-existing-choice';
import { onlyReceivedXmlLeft } from '../extract/xml-ubl-derive/received-xml-close';
import { receivedXmlView, type ReceivedXmlView } from '../extract/xml-ubl-derive/received-xml-delivery';
import { ImportDuplicateFileCheck, type ImportDuplicateOf } from '../ingest/duplicate-file.check';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import { ImportRowOutcomesService } from '../outcomes/import-row-outcomes.service';
import type { ImportRunTally } from '../outcomes/import-row-outcomes.types';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { FiscalScopeService } from '../../../../common/services/fiscal-scope.service';
import { booksReader, viewerReadsBooks } from '../accounting/shared-books';
import { subledgersCardWithFigures, subledgersCardWithoutFigures } from '../adapters/accounting/subledgers-card';
import { ASK_WHO_READS_BOOKS, SUBLEDGERS_KIND, subledgersCardStores, withoutBookFigures } from '../adapters/import-subledgers-answer';
import { importCanReadTarget } from '../reports/import-report-permissions';
import type { ImportRevertHandler } from '../revert/import-revert.service';
import type { ImportApplyDb } from '../apply/import-apply.repository';
import { toImportRunStatus } from '../runs/import-run.view';
import { UNDONE_PERIOD, currentPeriodPart } from '../split/import-periods.rules';
import { IMPORT_SPLIT_PREVIOUS_DONE, importFilesRowLimit } from '../split/import-split.rules';
import { ImportRunAccessService, stagingEditLease } from './import-run-access.service';
import { ImportStagingDecisionsService, type StagingDecisionRecord } from './import-staging-decisions.service';
import { IMPORT_LOOKUPS, ImportStagingRepository, importLookupBy, type StagingRowCount, type StagingTenant } from './import-staging.repository';
import { ImportStagingValidationService } from './import-staging-validation.service';
import { importProgressSummary, importRunAiTokens, importStagesOf } from '../progress/import-progress.event';
import {
  autoMapColumns,
  applyStructural,
  cellForField,
  cellsOfColumn,
  compileLayout,
  entryRef,
  fieldReadings,
  figureRefs,
  layoutRow,
  readColumnMap,
  readLayoutOps,
  readRaw,
  tableColumns,
  virtualColumns,
  writtenTexts,
  type StagingColumn,
} from './staging-layout';
import {
  BATCHES_CARD,
  IMPORT_TARGET_NOTICES,
  STAGING_IGNORED_TABLE_STATUSES,
  STAGING_UNCONFIRMABLE_TABLE_STATUSES,
  STOCK_HISTORY_KEY,
  stockHistoryMessage,
  importPendingAnalysis,
  isStagingTableReplaced,
  withNewReference,
  type StagingLayoutOp,
  type StagingRowRecord,
  isAdvancesTable,
  type StagingRunRecord,
  type StagingTableRecord,
} from './staging.types';

/** Notices with the value, number or month of an entry: the same permission as in the undo. */
const ENTRY_NOTICES: ReadonlySet<string> = new Set([
  IMPORT_TARGET_NOTICES.initialStockWaiting,
  IMPORT_TARGET_NOTICES.initialStockMissing,
  IMPORT_TARGET_NOTICES.initialStockElsewhere,
]);
/** Of an import read before its notice had a text without figures. */
const ASK_FOR_DETAIL = 'Hay un aviso sobre tu inventario inicial en contabilidad. Pide el detalle a quien pueda ver los asientos';

/** Who may not read entries gets what happens and what to do, without the figures. */
function noticeFor({ key, params }: ImportTableNotice, readsEntries: boolean): ImportTableNotice {
  if (!ENTRY_NOTICES.has(key)) return params ? { key, params } : { key };
  const { general = ASK_FOR_DETAIL, ...full } = params ?? {};
  return { key, params: readsEntries ? full : { message: general } };
}

/** The errors of a load about the balances, without their figures for who may not read them. */
const booksIssueFor = <T extends { message: string }>(issue: T, readsBooks: boolean): T => (readsBooks ? issue : { ...issue, message: withoutBookFigures(issue.message) });

/** Column of a table in the run view: its field and its own movement (`column_movement`). */
export interface StagingTableColumnSummary {
  column: string;
  field: string | null;
  movement?: MovementKind;
  /** Name of the column in the file, only of one with its own `movement`. */
  header?: string;
}

/** `ImportTableView` plus the mapped columns (`columns[].movement`, §7.6). */
export type StagingTableView = ImportTableView & {
  columns: StagingTableColumnSummary[];
  /** Rows that repeat a record and are not loaded (§18.4.1); inside `counts.skip`. */
  existing: ImportExistingCounts;
  /** Only kept, in the archive of the import: «Se guarda para consulta» (§18.3). */
  destination?: 'archive';
  /** …and the modules «Cambiar destino» offers for it; empty when it goes to none. */
  move_to?: ImportTargetKey[];
  /** «No importar esta hoja»: the person left it out; its rows stay and it can come back. */
  left_out?: true;
  /** Opened by hand for a page and still with nothing written in it, blank rows included. */
  unwritten?: true;
  /** Rows the file brings in a table that is not loaded: nobody staged them, so `counts` is 0. */
  received_rows?: number;
  /** Only an electronic document (XML): it is registered in Received documents, not loaded (u3-18). */
  received_document?: ReceivedXmlView;
  /** Employees only: accesses to Vendix the load creates, each with its email (§14.4). */
  new_accesses?: number;
};

export interface ImportExistingCounts {
  /** «Ya existe». */
  existing: number;
  /** «Posible repetido». */
  possible: number;
  /** Customers of another store of the organization. */
  other_store: number;
  /**
   * Of each group, what happens to its rows as they are chosen now (§18.4.3).
   * The ones left are rows with something to correct. Absent when the table
   * repeats nothing.
   */
  choices?: Record<ImportExistingGroup, ImportExistingChoiceCounts>;
}

export type ImportExistingGroup = 'existing' | 'possible' | 'other_store';

export interface ImportExistingChoiceCounts {
  update: number;
  replace: number;
  /** «Crear aparte» still waiting for a code of its own; with one, the row is just another `create`. */
  create_separate: number;
  /** Left as they are, also when the choice does not apply to them. */
  keep: number;
}

const noChoices = (): ImportExistingChoiceCounts => ({ update: 0, replace: 0, create_separate: 0, keep: 0 });

/** What a repeated row does as it is chosen now; `null` while it has something else to correct. */
function choiceInEffect({ action, existing_choice }: StagingRowCount): keyof ImportExistingChoiceCounts | null {
  if (action === 'skip') return 'keep';
  if (action === 'update') return existing_choice === 'replace' ? 'replace' : 'update';
  return action === 'error' && existing_choice === 'create_separate' ? 'create_separate' : null;
}

/**
 * A movement of an included table the person cannot load (§5.5 «Cargar»,
 * re-checked in the preview and at confirm, §3.1 etapa 8). A
 * `column_movement` is an inventory adjustment of the same group, so it is
 * checked as `inventory_adjustments`.
 */
export interface StagingMissingPermission {
  table_id: string;
  target: ImportTargetKey;
  movement: MovementKind;
  column?: string;
  message: string;
}

/** Row of `import_sources` as the view reads it. */
export interface StagingSourceRecord {
  id: number;
  file_name: string;
  mime?: string | null;
  size_bytes: bigint | number;
  sha256?: string | null;
  content_fingerprint?: string | null;
  s3_key?: string | null;
  format_class: string | null;
  storage_status: string;
  pages_total: number | null;
  pages_done: number | null;
  page_modes?: unknown;
  pages_pending: number[];
  pages_failed_ai: unknown;
  ai_batches: unknown;
  row_count_estimate: number | null;
  origin_ref: string | null;
  archive_key: string | null;
  archived_at: Date | null;
  archive_deleted_at: Date | null;
}

export interface StagingRowsQuery {
  page?: number;
  page_size?: number;
  status?: ImportRowStatus;
  action?: ImportRowAction;
  error_code?: string;
  /** With `error_code`: only the rows whose reason is about this field. */
  error_field?: string;
  /** With `error_code`: only the rows whose reason says exactly this. */
  error_message?: string;
  match?: ImportMatchFilter;
  /** «Solo filas con dudas»: what the reading of the document is not sure of (u4-03). */
  doubtful?: boolean;
  /** The rows the `duplicate` card asks about, each one beside the ones it repeats. */
  repeated?: boolean;
}

/** One reason of the rows that do not load, counted in the whole table. */
export interface StagingErrorGroupView {
  code: string;
  field: string | null;
  message: string;
  count: number;
  /** Each missing account is solved on its own: the cells of its first row. */
  cells?: StagingRowCell[];
}

/** Reasons told apart by their message, and how many of all are listed. */
const REASONS_APART = ['account_missing'];
const MAX_ERROR_GROUPS = 50;

export interface StagingRowCell {
  column: string;
  value: string;
  /** Taken from another cell of the row (the barcode, the NIT); the person can write over it. */
  derived?: true;
  /** Value of the matched record, when the update changes it. */
  before?: string;
  error?: { code: string; message: string };
  /** The reading of this cell is doubtful, and why (u4-03). */
  confidence?: 'low';
  doubt?: { code: string; message: string };
}

export interface StagingRowView {
  row_ref: string;
  row_number: number;
  row_version: number;
  action: ImportRowAction;
  status: ImportRowStatus;
  excluded: boolean;
  edited: boolean;
  cells: StagingRowCell[];
  issues: ImportRowIssue[];
  /** Values a reactivation replaces (`{ is_active: false }`, §9.4). */
  before?: Record<string, unknown>;
  /** Record an `update` row changes, or (`by`) what a repeated row matched. */
  match?: { id: number; label?: string; code?: string } | StagingExistingMatch;
  /** What the person does with the record it repeats, and the answers it accepts. */
  existing_choice?: ImportRowChoice;
  existing_choices?: ImportRowChoice[];
  /** What the file says different of the record it repeats; written only with «Actualizar» or «Reemplazar». */
  changes?: ImportExistingFieldChange[];
}

/** `ImportExistingMatch` without its changes, which go next to it in the row. */
export type StagingExistingMatch = Omit<ImportExistingMatch, 'changes'>;

export interface StagingRowsPageView {
  table_id: string;
  revision: number;
  page: number;
  page_size: number;
  total: number;
  rows: StagingRowView[];
  /** With `action: 'error'`: the reasons of the whole table, not only of this page. */
  error_groups?: StagingErrorGroupView[];
  /** Reasons that are not in `error_groups`: the list is cut. */
  error_groups_left?: number;
}

export interface StagingColumnView {
  column: string;
  header: string;
  samples: string[];
  field: string | null;
  decided_by: string;
  required_missing: boolean;
  movement?: string;
  relation?: { to_target: string; to_field: string };
  /**
   * The header names this field, but no row brings a value: the analysis
   * leaves it without a field, so «Reemplazar» does not clear that data.
   */
  empty_of?: { field: string; label: string };
}

export interface StagingColumnsView {
  table_id: string;
  revision: number;
  layout: 'grid' | 'raw' | null;
  columns: StagingColumnView[];
  /** Fields without a column the row fills from another cell; their cells are editable too. */
  derived_columns: { column: string; header: string; field: string }[];
  /** Required fields of the target without a column (§14.5 `column`). */
  required_missing: string[];
  /** Fields a column can be mapped to by hand (D20), and the names of `rows[].changes`. Empty without a target. */
  fields: StagingFieldView[];
  /** Ops in force: `PATCH …/layout` replaces the whole list, so an edit has to send these again. */
  layout_ops: StagingLayoutOp[];
  /** Whether the rows and columns themselves can be rearranged (`merge`, `header_row`, `drop_rows`). */
  structural: boolean;
}

/** A field as «Revisar» needs it to pick its control. */
export interface StagingFieldView {
  key: string;
  label: string;
  required: boolean;
  type: FieldSpecType;
  enum_values?: string[];
  description?: string;
}

/** Another part of a divided import, as `splitOf` reads it. */
interface SplitSibling {
  public_id: string;
  number: number;
  split_part: number | null;
  status: string;
  needs_input_reason: string | null;
  context?: unknown;
  confirmed_at?: Date | null;
  revision: number;
  id: number;
  tally?: unknown;
}

interface StagingRowMatches {
  labels: Map<number, { label: string; code: string }>;
  before: Map<number, Record<string, unknown>>;
  /** By staging row id. */
  existing: Map<number, ImportExistingDetail>;
}

const RELATION_SAMPLE_LIMIT = 2_000;

const toIso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** What the check of the document left in a table read from one (u4-03). */
const documentCheckOf = (table: Pick<StagingTableRecord, 'document_header'>): ImportDocumentCheckView | null => {
  const check = record(record(table.document_header).check);
  return typeof check.doubtful_rows === 'number' ? (check as unknown as ImportDocumentCheckView) : null;
};

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

/** `pages_failed_ai` as `[{ page, code }]` (tolerant of empty columns). */
export function failedPagesOf(value: unknown): { page: number; code: ImportAiBatchReason }[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((p) => p && typeof p === 'object' && Number.isInteger((p as { page?: unknown }).page))
    .map((p) => ({ page: (p as { page: number }).page, code: (p as { code: ImportAiBatchReason }).code }));
}

/** The AI is not reading nor waiting to go on: what it left half read stays like that (u6-23). */
const aiReadingEnded = (run: Pick<StagingRunRecord, 'status' | 'needs_input_reason'>): boolean =>
  run.status === 'ready' || (run.status === 'needs_input' && run.needs_input_reason === 'decisions');

/**
 * The pages still to solve ({@link failedAiPages}), with their reason. `ended`:
 * a page read by half counts too, but not while its reading can go on. One
 * written by hand in a table that loads is solved (§7.6).
 */
export function openFailedPages(
  source: Pick<StagingSourceRecord, 'id' | 'pages_failed_ai' | 'pages_pending' | 'ai_batches'>,
  tables: readonly HandwrittenTable[],
  ended: boolean,
): { page: number; code: ImportAiBatchReason }[] {
  const codes = new Map(failedPagesOf(source.pages_failed_ai).map((p) => [p.page, p.code]));
  const { pages_failed_ai, ai_batches } = source;
  const pages = failedAiPages({
    pages_failed_ai,
    ai_batches,
    pages_pending: ended ? source.pages_pending : [],
    handwritten: handwrittenPages(source.id, tables),
  });
  return pages.map((page) => ({ page, code: codes.get(page) ?? 'skipped' }));
}

/** A saved AI batch whose single page or strip was still cut (u4-02). */
export function hasTruncatedAiPage(batches: unknown): boolean {
  return (
    Array.isArray(batches) &&
    batches.some((b) => !!b && typeof b === 'object' && (b as { status?: unknown }).status === 'saved' && (b as { truncated?: unknown }).truncated === true)
  );
}

/**
 * Sources the AI reader failed as a whole (u4-02: HEIC, unreadable object,
 * class not read, AI configuration), from `import_runs.error_detail.sources`.
 */
export function sourceFailuresOf(errorDetail: unknown): Map<number, ImportSourceErrorCode> {
  const out = new Map<number, ImportSourceErrorCode>();
  const sources =
    errorDetail && typeof errorDetail === 'object' && Array.isArray((errorDetail as { sources?: unknown }).sources)
      ? ((errorDetail as { sources: unknown[] }).sources)
      : [];
  for (const s of sources) {
    if (!s || typeof s !== 'object') continue;
    const { source_id, code } = s as { source_id?: unknown; code?: unknown };
    if (Number.isInteger(source_id) && (IMPORT_SOURCE_ERROR_CODES as readonly unknown[]).includes(code)) {
      out.set(source_id as number, code as ImportSourceErrorCode);
    }
  }
  return out;
}

/**
 * «Aceptar la diferencia» of a sheet of entries (PERLA-U311 Q2): the load
 * writes it down although no row of the sheet loads, so the month may close.
 */
const acceptsStockDifference = (d: { kind: string; status: string; table_id: bigint | null }): boolean =>
  d.kind === 'stock_difference' && d.status === 'resolved' && d.table_id !== null;

/** The load is still to come, or going on. */
const LOAD_AHEAD_STATUSES: readonly ImportRunStatus[] = ['ready', 'needs_input', 'queued', 'applying'];

/**
 * The read side of the preview: `GET store/imports/:public_id`
 * (`ImportRunView` v2, §3.5 / §14.12), the 200-row page of a table and its
 * columns with 3 samples. Reads only; never calls AI.
 */
@Injectable()
export class ImportRunViewService {
  private readonly logger = new Logger(ImportRunViewService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly repo: ImportStagingRepository,
    private readonly registry: ImportTargetRegistry,
    private readonly decisions: ImportStagingDecisionsService,
    private readonly access: ImportRunAccessService,
    private readonly capabilities: ImportPlanCapabilitiesService,
    /** u4-04: live `ai_consent` (balance, % and §8.4 actions). */
    @Optional() private readonly aiConsent?: AiConsentService,
    /** u6-21: count of the run (absent in unit specs). */
    @Optional() private readonly outcomes?: ImportRowOutcomesService,
    /** u6-22: entries of the initial stock (absent in unit specs). */
    @Optional() private readonly stockEntry?: ImportStockEntryCheck,
    /** u5-10: files already loaded (absent in unit specs). */
    @Optional() private readonly duplicates?: ImportDuplicateFileCheck,
    /** u4-05: actions of the AI pauses (`ai_quota`, `subscription_state`, §8.5). */
    @Optional() private readonly aiPause?: AiPauseService,
    /** u5-31: which rows repeat inside the file (absent in unit specs that do not ask). */
    @Optional() private readonly validation?: ImportStagingValidationService,
    /** u5-61: whether the books are of the organization (absent in unit specs: the reader needs its permission). */
    @Optional() private readonly fiscalScope?: FiscalScopeService,
  ) {}

  // ─── Run view ───────────────────────────────────────────────────────────

  async view(
    run: StagingRunRecord,
  ): Promise<
    Omit<ImportRunView, 'tables'> & {
      tables: StagingTableView[];
      decisions: ImportDecisionView[];
      missing_permissions: StagingMissingPermission[];
    }
  > {
    const tenant = this.access.tenantOf(run);
    const [sources, tables, received, decisions, counts, plan] = await Promise.all([
      this.sources(run.id),
      this.tables(run.id),
      this.repo.receivedRows(tenant, run.id),
      this.decisions.list(run.id),
      this.repo.tableCounts(tenant, run.id),
      this.capabilities.forStore(run.store_id),
    ]);
    const duplicates = await this.duplicates?.duplicatesOf(run, sources);
    const isAuthor = this.access.isAuthor(run);
    const status = toImportRunStatus(run.status);
    const reason = isNeedsInputReason(run.needs_input_reason) ? run.needs_input_reason : null;
    const countsByTable = this.countsByTable(counts);
    const existingByTable = this.existingByTable(counts);
    const sourceById = new Map(sources.map((s) => [s.id, s]));
    // Document lines go to the assistant of POP or Remisiones (u3-16): the
    // server builds the link («Llevar al asistente», §14.4).
    const viewerCtx = this.access.context();
    const viewer = {
      is_author: isAuthor,
      permissions: viewerCtx.permissions ?? [],
      is_super_admin: !!viewerCtx.is_super_admin,
    };
    const openDecisions = decisions.filter((d) => d.status === 'open');
    const payroll = await this.hiddenPayroll(run, tables);
    // Every document registered and the import still open: its original could not be kept (u3-18).
    const xmlUnclosed = status === 'ready' && onlyReceivedXmlLeft(tables, sources, openDecisions);
    const unwritten = await this.unwrittenTables(run.id, tables);
    const accesses = this.access.isEditable(run) ? await this.newAccesses(run, tables) : new Map<bigint, number>();
    const readsEntries = importCanReadTarget('journal_entries', viewer.permissions, viewer.is_super_admin);
    const tableViews = tables.map((t) => {
      const view = this.tableView(this.access.isEditable(run), t, sourceById.get(t.source_id), countsByTable, existingByTable, readsEntries);
      const received_rows = received.get(t.id.toString());
      if (payroll.has(t.id)) {
        delete view.document_header;
        delete view.document_check;
      }
      return { ...view, ...(received_rows !== undefined ? { received_rows } : {}), ...(unwritten.has(t.id) ? { unwritten: true as const } : {}), ...(accesses.has(t.id) ? { new_accesses: accesses.get(t.id) } : {}), ...documentLinesDeliveryView(view, run, viewer), ...receivedXmlView(t, run, viewer, undefined, xmlUnclosed) };
    });
    const accepting = new Set(decisions.flatMap((d) => (acceptsStockDifference(d) ? [String(d.table_id)] : [])));
    const confirmMode = this.confirmMode(run, tables, openDecisions, countsByTable, accepting);
    const stockEntry = await this.stockEntryOf(run, tables);
    // §18.3, the accounts of the stock (§18.4.2) and its warehouse (§5.3.2):
    // the same refusal `confirm` gives, before the person tries.
    const canConfirm =
      !(confirmMode === 'load' && (stockEntry?.block || (stockEntry?.without_location ?? 0) > 0)) &&
      this.canConfirm(run, tables, sources, openDecisions, countsByTable, accepting) &&
      !(confirmMode === 'load' && (await this.historyToLoad(run, tables)));
    // §5.5: what the person asking cannot load blocks their «Importar».
    // Saving the file writes in no module, so it asks for no permission (§18.2).
    const missingPermissions = isAuthor && confirmMode === 'load'
      ? await this.missingLoadPermissions(run, tables, countsByTable, this.access.context().permissions ?? [])
      : [];
    const ctx = record(run.context);
    const draft = record(ctx.draft);
    const expiresAt = run.expires_at ?? new Date(run.created_at.getTime() + IMPORT_LIMITS.unconfirmedStagingTtlHours * 3_600_000);
    const editable = this.access.isEditable(run);
    const now = Date.now();
    const canContinueUntil = status === 'partial' ? importCanContinueUntil(run.undo_until) : null;
    // Live balance and §8.4 actions (u4-04); never a 500 for the pool.
    const ai = this.aiConsent
      ? await this.aiConsent.forView(run, sources as (StagingSourceRecord & { page_modes: unknown })[])
      : null;
    // §8.3: K's share of the live balance, only while Analizando shows it
    // (reuses the balance the consent card already read, if any).
    const classifierEstimate = this.classifierEstimate(run.ai_estimate);
    if (classifierEstimate && this.aiConsent && (status === 'uploaded' || status === 'analyzing')) {
      const balance = ai?.balance ?? (await this.aiConsent.balance(run.store_id));
      classifierEstimate.percent_of_available = AiConsentService.classifierPercentOfAvailable(
        classifierEstimate.tokens,
        balance,
      );
    }

    const split = run.split_group_id ? await this.splitOf(run) : undefined;
    return {
      public_id: run.public_id,
      number: run.number,
      origin: run.origin === 'vex' ? 'vex' : 'importer',
      status,
      needs_input_reason: status === 'needs_input' ? reason : null,
      failure_code: status === 'failed' ? ((run.failure_code as ImportRunFailureCode | null) ?? null) : null,
      available_actions: isAuthor
        ? this.actionsOf(run, sources, plan.ai_plan_enabled, canContinueUntil, ai?.actions ?? null, await this.pauseActions(run, sources), tables)
        : [],
      revision: run.revision,
      // While an edit is still writing its staging the preview is not whole (§7.6).
      // Part 2 of «Dividir» waits until part 1 ends (§12.1).
      can_confirm:
        isAuthor && canConfirm && missingPermissions.length === 0 && !stagingEditLease(run) && !split?.blocked_by_part,
      confirm_mode: confirmMode,
      missing_permissions: missingPermissions,
      close_reason: (run.close_reason as ImportRunView['close_reason']) ?? null,
      expires_at: expiresAt.toISOString(),
      can_extend:
        isAuthor &&
        editable &&
        importRunCanExtend({
          created_at: run.created_at,
          expires_at: expiresAt,
          manual_extension_used: draft.manual_extension_used === true,
        }),
      completed_at: toIso(run.completed_at),
      undo_until: toIso(run.undo_until),
      can_continue_until: toIso(canContinueUntil),
      detail_level: run.undo_until && run.undo_until.getTime() < now ? 'summary' : 'full',
      context_hint: isImportTargetKey(ctx.module) ? ctx.module : null,
      ...(split ? { split } : {}),
      ai_plan_enabled: plan.ai_plan_enabled,
      ai_consent: ai
        ? ai.ai_consent
        : run.ai_consent
        ? {
            ...(run.ai_consent as ImportRunView['ai_consent'] & object),
            available_state: 'unknown',
            percent_of_available: null,
          }
        : null,
      classifier_estimate: classifierEstimate,
      counters: this.counters(run.counters, run.ai_usage),
      // Same estimate and text as the `import.progress` stream, from the
      // persisted `stage_progress` (u2-09): the backup polling and another
      // tab see what the author's stream shows.
      ...importProgressSummary({
        public_id: run.public_id,
        status,
        needs_input_reason: reason,
        stage_progress: run.stage_progress,
      }),
      decisions_open: openDecisions.length,
      // §14.12: the cards themselves (id, options…), so the UI can answer them
      // with `PATCH …/decisions/:id`. Obsolete ones are history, not cards.
      decisions: await this.decisionViews(run, decisions.filter((d) => d.status !== 'obsolete' && !(d.table_id !== null && payroll.has(d.table_id))), tables),
      sources: this.sourceViews(run, sources, tables, this.loadRowLimit(tables, countsByTable), duplicates),
      tables: tableViews,
      relations: (await this.relations(run, tenant, tables, decisions)).map((r) => (payroll.has(BigInt(r.from_table_id)) ? { ...r, derived_preview: [] } : r)),
      stock_entry: stockEntry,
      ...(isAuthor ? await this.reconciled(run, tables, stockEntry) : {}),
      ...this.loadModules(run, status, tables),
      ...(await this.loadStop(run, status, reason)),
      ...(await this.newReferences(run, tables)),
      ...(await this.countsAgain(run, status, tables)),
      ...(await this.outcomes?.count(run)),
    };
  }

  /**
   * Modules in the order the load takes them (the plan of the runner), with
   * what each one wrote. From the tables, committed with their pages, so
   * whoever opens the screen half way sees the same as the author's stream.
   */
  private loadModules(run: StagingRunRecord, status: ImportRunStatus, tables: readonly StagingTableRecord[]): Pick<ImportRunView, 'load_modules'> {
    if (!LOAD_AHEAD_STATUSES.includes(status)) return {};
    const own = tables.filter((t) => this.isIncluded(t) && isImportTargetKey(t.target_key));
    const known = [...new Set(own.map((t) => t.target_key as ImportTargetKey))].filter((key) => this.registry.has(key));
    if (known.length === 0) return {};
    const order = this.registry.loadOrder(known);
    const rank = (t: StagingTableRecord): number => (order.indexOf(t.target_key as ImportTargetKey) + 1 || order.length + 1);
    const planned = (t: StagingTableRecord): number => t.apply_order ?? Number.MAX_SAFE_INTEGER;
    const sorted = [...own].sort((a, b) => planned(a) - planned(b) || rank(a) - rank(b));
    const stage = importStagesOf(run.stage_progress).find((s) => s.stage === 'apply');
    const current = status === 'applying' && isImportTargetKey(stage?.target) ? stage.target : null;
    return {
      load_modules: importLoadModules(
        sorted.map((t) => ({ target_key: t.target_key, status: t.status, cursor: readApplyCursor(t.apply_cursor) })),
        current,
      ),
    };
  }

  /** An undone import whose entries somebody brought back in Contabilidad offers «Deshacer» again (PERLA-U311 N1). */
  private async countsAgain(run: StagingRunRecord, status: ImportRunStatus, tables: readonly StagingTableRecord[]): Promise<Pick<ImportRunView, 'counts_again'>> {
    if (status !== 'reverted' || !run.undo_until || run.undo_until.getTime() <= Date.now()) return {};
    for (const target of new Set(tables.map((t) => t.target_key))) {
      const handler = (isImportTargetKey(target) ? this.registry.get(target) : undefined) as Partial<ImportRevertHandler> | undefined;
      if ((await handler?.countsAgain?.(run, this.prisma as unknown as ImportApplyDb))?.length) return { counts_again: true };
    }
    return {};
  }

  /** Why the load is not going on: it waits for approvals, or it stopped with nothing written. */
  private async loadStop(
    run: StagingRunRecord,
    status: ImportRunStatus,
    reason: NeedsInputReason | null,
  ): Promise<Pick<ImportRunView, 'approval' | 'load_interrupted'>> {
    const detail = record(run.error_detail);
    if (status === 'needs_input' && reason === 'approval') {
      const { required, approved } = record(detail.approval);
      if (typeof required !== 'number' || typeof approved !== 'number') return {};
      const applied = run.completed_at !== null || (await importPagesDone(this.prisma as unknown as ImportPagesDb, run.store_id, run.id)) > 0;
      const waiting = importWaitingTable(detail);
      const adjustments = waiting ? await this.repo.pendingAdjustments(run, waiting) : 0;
      return {
        approval: { required, approved, ...(applied ? { applied: true as const } : {}), ...(adjustments > 0 ? { adjustments } : {}) },
      };
    }
    // Only a load leaves a `code` here: an analysis writes `sources` and `row_limit`.
    // An edit moves the revision: from then on it is another load the one to come.
    const untouched = run.confirmed_revision === null || run.confirmed_revision === run.revision;
    return status === 'ready' && typeof detail.code === 'string' && untouched ? { load_interrupted: true } : {};
  }

  /**
   * Categories and brands born from the columns of Productos (§14.4): the ones
   * the load will create, found as its writer does (`resolveCategory`,
   * `resolveBrand`), or the ones it already created.
   */
  private async newReferences(run: StagingRunRecord, tables: readonly StagingTableRecord[]): Promise<Pick<ImportRunView, 'new_references'>> {
    const found = this.access.isEditable(run) ? await this.referencesToCreate(run, tables) : await this.referencesCreated(run);
    return found.categories + found.brands > 0 ? { new_references: found } : {};
  }

  private async referencesCreated(run: StagingRunRecord): Promise<{ categories: number; brands: number }> {
    if (run.confirmed_revision === null) return { categories: 0, brands: 0 };
    const count = (entity: string) => this.prisma.import_run_items.count({ where: { run_id: run.id, entity, action: 'created' } });
    return { categories: await count('categories'), brands: await count('brands') };
  }

  private async referencesToCreate(
    run: StagingRunRecord,
    tables: readonly StagingTableRecord[],
  ): Promise<{ categories: number; brands: number }> {
    const products = tables.filter((t) => t.target_key === 'products' && t.movement !== 'price_update' && this.isIncluded(t));
    const tenant = this.access.tenantOf(run);
    const cells = await this.repo.newReferenceCells(tenant, run.id, products.map((t) => t.id));
    const { categories, brands } = await this.catalogMatches(tenant, cells);
    return { categories: categories.fresh, brands: brands.fresh };
  }

  /** How many different categories and brands `cells` name, and how many of them the store does not have. */
  private async catalogMatches(
    tenant: StagingTenant,
    cells: readonly { kind: 'categories' | 'brands'; value: string }[],
  ): Promise<Record<'categories' | 'brands', { named: number; fresh: number }>> {
    // Two sheets, or two spellings, of the same category create one.
    const categories = new Map<string, string[]>();
    const brands = new Set<string>();
    for (const { kind, value } of cells) {
      if (kind === 'brands') {
        brands.add(value.toLowerCase());
        continue;
      }
      for (const name of value.split(',').map((part) => part.trim().toLowerCase())) {
        const slug = generateSlug(name);
        if (slug) categories.set(slug, [...(categories.get(slug) ?? []), ...slugLookupCandidates(name)]);
      }
    }
    const known =
      categories.size + brands.size > 0
        ? await this.repo.catalogReferences(tenant, { slugs: [...new Set([...categories.values()].flat())], brands: [...brands] })
        : { slugs: new Set<string>(), brands: new Set<string>() };
    return {
      categories: { named: categories.size, fresh: [...categories.values()].filter((slugs) => !slugs.some((slug) => known.slugs.has(slug))).length },
      brands: { named: brands.size, fresh: [...brands].filter((name) => !known.brands.has(name)).length },
    };
  }

  /** New employees of the file that ask for an access: each one receives an email (§14.4 «Confirmar»). */
  private async newAccesses(run: StagingRunRecord, tables: readonly StagingTableRecord[]): Promise<Map<bigint, number>> {
    const out = new Map<bigint, number>();
    for (const table of tables) {
      if (table.target_key !== 'employees' || !this.isIncluded(table)) continue;
      const answers = await this.repo.createdValues(this.access.tenantOf(run), run.id, table.id, 'is_user');
      const n = answers.reduce((sum, { value, n }) => sum + (parseBooleanCell(value) === true ? n : 0), 0);
      if (n > 0) out.set(table.id, n);
    }
    return out;
  }

  /** Entries of the initial stock: what it will make, or what it made (§18.4.2). */
  private async stockEntryOf(run: StagingRunRecord, tables: StagingTableRecord[]): Promise<ImportStockEntryView | null> {
    if (!this.stockEntry) return null;
    if (this.access.isEditable(run)) {
      const loadsStock = tables.some(
        (t) => this.isIncluded(t) && (t.target_key === 'inventory_adjustments' || t.target_key === 'org_inventory_adjustments' || t.target_key === 'inventory_batches' || stockColumnMovement(t.column_map) !== null),
      );
      return loadsStock ? this.stockEntry.preview(run) : null;
    }
    return run.confirmed_revision === null ? null : this.stockEntry.result(run);
  }

  /**
   * §6.4: only the result of a load of opening balances, once its stock entries
   * are made. When none of them loaded, only if the stock of the import came in
   * without an entry because the person said the balance had it (D17): then it
   * is in no books, and the result has to say so.
   */
  private async reconciled(
    run: StagingRunRecord,
    tables: StagingTableRecord[],
    stock: ImportStockEntryView | null,
  ): Promise<Pick<ImportRunView, 'inventory_reconciliation'>> {
    if (!this.stockEntry || (run.status !== 'completed' && run.status !== 'partial')) return {};
    if ((stock?.in_process ?? 0) > 0) return {};
    const openings = tables.filter((t) => t.target_key === 'opening_balances' && this.isIncluded(t));
    if (openings.length === 0) return {};
    const unwritten = await this.unwrittenTables(run.id, openings);
    const loaded = openings.some((t) => t.status === 'applied' && !unwritten.has(t.id));
    if (!loaded && !(await this.stockEntry.leftWithoutEntry(run))) return {};
    const found = await this.stockEntry.reconciliation(run);
    // Equal figures: another live opening already has it.
    return { inventory_reconciliation: found && !loaded && !found.matches ? { ...found, opening_missing: true } : found };
  }

  /** What a partial load needs to go on with its stock (§18.4.2). */
  async stockEntryOnContinue(run: StagingRunRecord): ReturnType<ImportStockEntryCheck['onContinue']> {
    return (await this.stockEntry?.onContinue(run)) ?? { block: null };
  }

  async decisionsOf(run: StagingRunRecord): Promise<{ revision: number; decisions: ImportDecisionView[] }> {
    const tables = await this.tables(run.id);
    const payroll = await this.hiddenPayroll(run, tables);
    const rows = (await this.decisions.list(run.id)).filter((d) => d.table_id === null || !payroll.has(d.table_id));
    return { revision: run.revision, decisions: await this.decisionViews(run, rows, tables) };
  }

  /**
   * Tables with employees or payroll whoever asks may not see (§18.2): the
   * same rule as the original of the file. Its author wrote those figures and
   * has to be able to correct them.
   */
  private async hiddenPayroll(run: StagingRunRecord, tables: readonly StagingTableRecord[]): Promise<ReadonlySet<bigint>> {
    const ctx = this.access.context();
    if (this.access.isAuthor(run) || ctx.is_super_admin || tables.length === 0) return new Set();
    // Every card, obsolete too: «Cambiar de módulo» erases from the table what it was.
    const cards = (await this.prisma.import_decisions.findMany({
      where: { run_id: run.id, kind: 'target', table_id: { in: tables.map((t) => t.id) } },
      select: { table_id: true, suggested: true, chosen: true },
    })) as (ImportArchiveTargetCard & { table_id: bigint })[];
    const granted = ctx.permissions ?? [];
    return new Set(tables.filter((t) => missingPayrollPermissions(granted, t, cards.filter((card) => card.table_id === t.id)).length > 0).map((t) => t.id));
  }

  /** The table whose cells somebody asks for; 403 when they are of Nómina and may not see them. */
  private async readableTable(run: StagingRunRecord, tableId: bigint): Promise<StagingTableRecord> {
    const table = await this.table(run.id, tableId);
    if ((await this.hiddenPayroll(run, [table])).size === 0) return table;
    throw new VendixHttpException(
      ErrorCodes.SYS_FORBIDDEN_001,
      'Esta hoja tiene datos de empleados o de nómina. Para verla necesitas permiso para ver Nómina.',
    );
  }

  // ─── Rows of a table (200 per page) ────────────────────────────────────

  async rowsPage(run: StagingRunRecord, tableId: bigint, query: StagingRowsQuery): Promise<StagingRowsPageView> {
    const table = await this.readableTable(run, tableId);
    const pageSize = Math.min(
      Math.max(1, Math.floor(query.page_size ?? IMPORT_LIMITS.stagingPageSize)),
      IMPORT_LIMITS.stagingPageSize,
    );
    const page = Math.max(1, Math.floor(query.page ?? 1));
    const readsBooks = await booksReader(this.access.context(), this.fiscalScope)(table.target_key);
    const where: Record<string, unknown> = { run_id: run.id, table_id: tableId };
    if (query.status === 'excluded') where.excluded = true;
    else if (query.status) Object.assign(where, { status: query.status, excluded: false });
    if (query.action) Object.assign(where, { action: query.action, excluded: false });
    if (query.error_code) {
      where.errors = {
        array_contains: [
          {
            code: query.error_code,
            ...(query.error_field ? { field: query.error_field } : {}),
            // The reader got it without its figures: the code alone finds it.
            ...(query.error_message && !(!readsBooks && query.error_message.endsWith(ASK_WHO_READS_BOOKS)) ? { message: query.error_message } : {}),
          },
        ],
      };
      where.excluded = false;
    }
    if (query.match) {
      where.matched_by = importMatchedByFilter(query.match);
      where.excluded = false;
    }
    if (query.doubtful) Object.assign(where, { extraction_confidence: { not: null, lt: 1 }, excluded: false });

    const { total, rows } = query.repeated
      ? await this.repeatedPage(run, tableId, where, (page - 1) * pageSize, pageSize)
      : await this.plainPage(where, (page - 1) * pageSize, pageSize);
    const columns = [...(await this.columnsOf(run, table)), ...this.derivedColumnsOf(table)];
    const matches = await this.matchesOf(run, table, rows, columns);
    return {
      table_id: tableId.toString(),
      revision: run.revision,
      page,
      page_size: pageSize,
      total,
      rows: rows.map((row) => this.rowView(row, table, columns, matches, readsBooks)),
      ...(query.action === 'error' ? await this.errorGroups(run, table, columns, readsBooks) : {}),
    };
  }

  private async plainPage(where: Record<string, unknown>, skip: number, take: number): Promise<{ total: number; rows: StagingRowRecord[] }> {
    const [total, rows] = await Promise.all([
      this.prisma.import_staging_rows.count({ where }),
      this.prisma.import_staging_rows.findMany({ where, orderBy: { row_number: 'asc' }, skip, take }) as Promise<StagingRowRecord[]>,
    ]);
    return { total, rows };
  }

  /**
   * «Repetidos en el archivo»: each key together, in the order of the file. A
   * big table repeats more keys than the parameters a query takes, so the ids
   * come from SQL and only the ones of the page are read.
   */
  private async repeatedPage(
    run: StagingRunRecord,
    tableId: bigint,
    where: Record<string, unknown>,
    skip: number,
    take: number,
  ): Promise<{ total: number; rows: StagingRowRecord[] }> {
    const { keys, without } = await this.validation!.repeatedRows(run, tableId);
    let ids = await this.repo.rowIdsByKeys(this.access.tenantOf(run), run.id, tableId, keys, without);
    // With another filter as well, only the ones that pass it.
    if (ids.length > 0 && Object.keys(where).some((key) => !['run_id', 'table_id'].includes(key))) {
      const passing = (await this.prisma.import_staging_rows.findMany({ where, select: { id: true } })) as { id: bigint }[];
      const pass = new Set(passing.map((row) => row.id));
      ids = ids.filter((id) => pass.has(id));
    }
    const asked = ids.slice(skip, skip + take);
    if (asked.length === 0) return { total: ids.length, rows: [] };
    const found = (await this.prisma.import_staging_rows.findMany({
      where: { run_id: run.id, table_id: tableId, id: { in: asked } },
    })) as StagingRowRecord[];
    const byId = new Map(found.map((row) => [row.id, row]));
    return { total: ids.length, rows: asked.flatMap((id) => byId.get(id) ?? []) };
  }

  private async errorGroups(
    run: StagingRunRecord,
    table: StagingTableRecord,
    columns: StagingColumn[],
    readsBooks: boolean,
  ): Promise<Pick<StagingRowsPageView, 'error_groups' | 'error_groups_left'>> {
    const { reasons, total } = await this.repo.errorReasons(this.access.tenantOf(run), run.id, table.id, REASONS_APART, MAX_ERROR_GROUPS);
    const first = reasons.filter((reason) => REASONS_APART.includes(reason.code)).map((reason) => reason.row_id);
    const rows = first.length
      ? ((await this.prisma.import_staging_rows.findMany({ where: { run_id: run.id, table_id: table.id, id: { in: first } } })) as StagingRowRecord[])
      : [];
    const none: StagingRowMatches = { labels: new Map(), before: new Map(), existing: new Map() };
    const cells = new Map(rows.map((row) => [row.id.toString(), this.rowView(row, table, columns, none, readsBooks).cells]));
    const error_groups = reasons.map(({ row_id, ...reason }) => {
      const own = cells.get(row_id.toString());
      return { ...booksIssueFor(taxIssueForReader(reason), readsBooks), ...(own ? { cells: own } : {}) };
    });
    return { error_groups, ...(total > reasons.length ? { error_groups_left: total - reasons.length } : {}) };
  }

  /** Whether any row that would load has a value in `field` (§10.3, effective movements). */
  async fieldHasValues(run: StagingRunRecord, tableId: string, field: string): Promise<boolean> {
    return (await this.repo.distinctValues(this.access.tenantOf(run), run.id, BigInt(tableId), field, 1)).length > 0;
  }

  // ─── Columns with 3 samples ─────────────────────────────────────────────

  async columns(run: StagingRunRecord, tableId: bigint): Promise<StagingColumnsView> {
    const table = await this.readableTable(run, tableId);
    const columns = await this.columnsOf(run, table);
    const samples = await this.samplesOf(run, table, columns);
    const fields = this.fieldsOf(table);
    const mapped = new Set(columns.map((c) => c.field).filter(Boolean));
    const covered = this.headerCovered(table);
    const required_missing = fields.filter((f) => f.required && !mapped.has(f.key) && !covered.has(f.key)).map((f) => f.key);
    const empty = await this.emptyColumns(run, table, columns, samples);
    return {
      table_id: tableId.toString(),
      revision: run.revision,
      layout: table.layout === 'raw' ? 'raw' : table.layout === 'grid' ? 'grid' : null,
      columns: columns.map((c) => ({
        column: c.ref,
        header: c.header,
        samples: samples.get(c.ref) ?? [],
        field: c.field,
        decided_by: c.decided_by,
        required_missing: false,
        ...(c.movement ? { movement: c.movement } : {}),
        ...(c.relation ? { relation: c.relation } : {}),
        ...(empty.has(c.ref) ? { empty_of: empty.get(c.ref) } : {}),
      })),
      derived_columns: this.derivedColumnsOf(table).map((c) => ({ column: c.ref, header: c.header, field: c.field as string })),
      required_missing,
      fields: fields.map(({ key, label, required, type, enum_values, description }) => ({
        key,
        label,
        required,
        type,
        ...(enum_values?.length ? { enum_values } : {}),
        ...(description ? { description } : {}),
      })),
      layout_ops: readLayoutOps(table.layout_ops),
      structural: await this.isStructural(run.id, table),
    };
  }

  /** The first texts of each column, by its ref. */
  async samplesOf(run: StagingRunRecord, table: StagingTableRecord, columns: readonly StagingColumn[], each = 3): Promise<Map<string, string[]>> {
    const layout = compileLayout(readLayoutOps(table.layout_ops));
    const sampleRows = (await this.prisma.import_staging_rows.findMany({
      where: { run_id: run.id, table_id: table.id, excluded: false },
      orderBy: { row_number: 'asc' },
      take: 50,
    })) as StagingRowRecord[];
    const samples = new Map<string, string[]>();
    const readings = fieldReadings(this.fieldsOf(table));
    const figures = figureRefs(columns, readings);
    for (const row of sampleRows) {
      const raw = readRaw(row.raw);
      const values = layoutRow(row.row_ref, raw, layout, figures);
      if (!values) continue;
      const written = writtenTexts(raw, layout);
      for (const column of columns) {
        const list = samples.get(column.ref) ?? [];
        const v = cellForField(values[column.ref] ?? '', readings.get(column.field ?? ''), written[column.ref]);
        if (v && list.length < each) list.push(v);
        samples.set(column.ref, list);
      }
    }
    return samples;
  }

  /**
   * Columns nobody decided about, with a known header and without a value in
   * any row that loads. Only with a row that replaces its record: nothing else
   * clears data. Only the rows with something written in those columns are read.
   */
  private async emptyColumns(
    run: StagingRunRecord,
    table: StagingTableRecord,
    columns: StagingColumn[],
    samples: ReadonlyMap<string, readonly string[]>,
  ): Promise<Map<string, { field: string; label: string }>> {
    const fields = this.fieldsOf(table);
    const known = new Map(autoMapColumns(columns, fields).map((c) => [c.ref, c.field]));
    const left = new Set(
      columns.filter((c) => !c.field && c.decided_by !== 'user' && known.get(c.ref) && !samples.get(c.ref)?.length).map((c) => c.ref),
    );
    if (left.size === 0) return new Map();
    const replaced = await this.prisma.import_staging_rows.findFirst({
      where: { run_id: run.id, table_id: table.id, excluded: false, action: 'update', existing_choice: 'replace' },
      select: { id: true },
    });
    if (!replaced) return new Map();
    const layout = compileLayout(readLayoutOps(table.layout_ops));
    const tenant = this.access.tenantOf(run);
    const width = layout.merges.length ? await this.repo.maxWidth(tenant, run.id, table.id) : 0;
    let after: bigint | null = null;
    while (left.size > 0) {
      const refs = [...left];
      const cells = [...new Set(refs.flatMap((ref) => cellsOfColumn(ref, layout, width)))];
      const rows = await this.repo.rowsWithCells(tenant, run.id, table.id, { cells, refs: [...refs, ...refs.map((ref) => ref.replace(/^~(\d+).*$/, '$1'))] }, after, IMPORT_LIMITS.validatePageSize);
      for (const row of rows) {
        // A layout may still leave without a value what the file says.
        const values = layoutRow(row.row_ref, readRaw(row.raw), layout);
        if (values) for (const ref of refs) if (String(values[ref] ?? '').trim()) left.delete(ref);
      }
      if (rows.length < IMPORT_LIMITS.validatePageSize) break;
      after = rows[rows.length - 1].id;
    }
    return new Map(
      [...left].map((ref) => {
        const field = known.get(ref) as string;
        return [ref, { field, label: fields.find((f) => f.key === field)?.label ?? field }];
      }),
    );
  }

  /** Tables without a grid of their own: `raw` ones and pasted text, never what the AI read (§7.6). */
  async isStructural(runId: number, table: Pick<StagingTableRecord, 'table_key' | 'layout' | 'source_id'>): Promise<boolean> {
    if (table.table_key.startsWith('ai-')) return false;
    if (table.layout === 'raw') return true;
    const source = await this.prisma.import_sources.findFirst({
      where: { id: table.source_id, run_id: runId },
      select: { format_class: true },
    });
    return source?.format_class === 'text';
  }

  /** Rule of the repeated rows of the table (§18.4.1), or `null`. */
  private existingHooks(table: Pick<StagingTableRecord, 'target_key' | 'movement'>): ImportExistingHooks | null {
    if (!table.target_key || !isImportTargetKey(table.target_key) || !importKeepsExisting(table.movement)) return null;
    const handler = this.registry.get(table.target_key);
    return hasExistingHooks(handler) ? handler : null;
  }

  /** Cells of the SKU or the supplier code when the file has no column for it (`@sku`). */
  derivedColumnsOf(table: Pick<StagingTableRecord, 'target_key' | 'movement' | 'column_map'>): StagingColumn[] {
    const fields = this.existingHooks(table)?.derivedFields ?? [];
    if (fields.length === 0) return [];
    const labels = new Map(this.fieldsOf(table).map((field) => [field.key, field.label]));
    const mapped = readColumnMap(table.column_map).map((entry) => ({ field: entry.field ?? null }));
    return virtualColumns(fields, mapped).map(({ ref, field }) => ({
      ref,
      column_index: null,
      header: labels.get(field) ?? field,
      field,
      decided_by: 'rule',
    }));
  }

  /** Every column of a table after its layout (shared with the edit service). */
  async columnsOf(run: StagingRunRecord, table: StagingTableRecord): Promise<StagingColumn[]> {
    const layout = compileLayout(readLayoutOps(table.layout_ops));
    const map = readColumnMap(table.column_map);
    const maxIndex = map.reduce((m, e) => (typeof e.column_index === 'number' ? Math.max(m, e.column_index + 1) : m), 0);
    const width = Math.max(
      await this.repo.maxWidth(this.access.tenantOf(run), run.id, table.id),
      maxIndex + layout.merges.length,
    );
    let headerCells: string[] | null = null;
    if (layout.headerRowRef) {
      const header = (await this.prisma.import_staging_rows.findFirst({
        where: { run_id: run.id, table_id: table.id, row_ref: layout.headerRowRef },
      })) as StagingRowRecord | null;
      if (header) headerCells = applyStructural(readRaw(header.raw).cells, layout);
    }
    return tableColumns(width, map, layout, headerCells);
  }

  /**
   * §18.3 · the table is history, whatever module it is in now. The analysis
   * already said it for its tables (the person's answer to a doubtful one
   * counts); an unmarked one is read here.
   */
  async isStockHistory(run: StagingRunRecord, table: StagingTableRecord): Promise<boolean> {
    const known = record(table.decided_by)[STOCK_HISTORY_KEY];
    if (typeof known === 'boolean') return known;
    return isPastStock(table.unsupported_kind) || isPayrollArchiveKind(table.unsupported_kind) || this.readsAsHistory(run, table);
  }

  /**
   * §18.3 · whether a table of history may go to `target`: only the purchases
   * already made, to «Compras», when the person says so (D18).
   */
  async historyMayGoTo(run: StagingRunRecord, table: StagingTableRecord, target: string | null): Promise<boolean> {
    if (table.unsupported_kind) return isChosenHistoryTarget(table.unsupported_kind, target);
    // Without rows yet it is what the cascade reads next, which checks it again.
    const evidence = target === null ? null : await this.historyEvidence(run, table);
    if (isHistoryRecord(evidence)) return isChosenHistoryTarget(evidence.kind, target);
    // Its columns do not say it for sure (the export of another system, by its profile):
    // the mark does, and only purchases already made keep it inside a module.
    return record(table.decided_by)[STOCK_HISTORY_KEY] === true && table.target_key === target && isChosenHistoryTarget('purchases_history', target);
  }

  /** What the columns and the first rows of the table say, without looking at its mark. */
  async readsAsHistory(run: StagingRunRecord, table: StagingTableRecord): Promise<boolean> {
    return isHistoryRecord(await this.historyEvidence(run, table));
  }

  /** The refusal of a table of history, with the column or the sheet that says it is. */
  async stockHistoryMessage(run: StagingRunRecord, table: StagingTableRecord): Promise<string> {
    // Set aside by the analysis: it has no rows, only the column that said it, or the name of its sheet.
    const said = (Array.isArray(table.column_map) ? table.column_map : []).map(record).find((c) => c.history === true);
    if (typeof said?.header === 'string') return stockHistoryMessage({ column: said.header });
    if (table.unsupported_kind && record(record(table.decided_by).target).decided_by === 'rule' && !table.source_system) {
      return stockHistoryMessage({ sheet: tableNameOf(table.locator) });
    }
    const evidence = await this.historyEvidence(run, table);
    return stockHistoryMessage(isHistoryRecord(evidence) ? evidence.cause : {});
  }

  private async historyEvidence(run: StagingRunRecord, table: StagingTableRecord): Promise<HistoryEvidence | null> {
    // Typed by hand, or a recognised export of another system: it is what its profile said.
    if (table.is_manual || (table.source_system && table.source_system !== VENDIX_TEMPLATE_SYSTEM)) return null;
    const columns = await this.columnsOf(run, table);
    const layout = compileLayout(readLayoutOps(table.layout_ops));
    const rows = (await this.prisma.import_staging_rows.findMany({
      where: { run_id: run.id, table_id: table.id },
      orderBy: { row_number: 'asc' },
      // One more, to know whether the table goes on.
      take: IMPORT_LIMITS.validatePageSize + 1,
    })) as StagingRowRecord[];
    const cells = rows.slice(0, IMPORT_LIMITS.validatePageSize).flatMap((row) => {
      const values = layoutRow(row.row_ref, readRaw(row.raw), layout);
      return values ? [columns.map((c) => values[c.ref] ?? '')] : [];
    });
    return historyEvidence(columns.map((c) => c.header ?? ''), tableNameOf(table.locator), cells, {
      // As the analysis: a table with more rows than these may have some that are not over.
      ...(rows.length > IMPORT_LIMITS.validatePageSize ? { beyond: 'current' as const } : {}),
      today: localDateString(new Date(), await resolveStoreTimezoneOrDefault(this.prisma, run.store_id)),
    });
  }

  /** The first table of history that would load, or `null`. */
  async historyToLoad(run: StagingRunRecord, tables: StagingTableRecord[]): Promise<StagingTableRecord | null> {
    for (const table of tables) {
      if (!this.isIncluded(table) || !(await this.isStockHistory(run, table))) continue;
      if (!(await this.historyMayGoTo(run, table, table.target_key))) return table;
    }
    return null;
  }

  /** Required fields «Datos del documento» supplies for `table` (handler hook; none by default). */
  headerCovered(table: Pick<StagingTableRecord, 'target_key' | 'document_header' | 'column_map'>): Set<string> {
    if (!table.target_key || !isImportTargetKey(table.target_key)) return new Set();
    // Optional hook of the v2 handler; F0 handlers never declare it.
    const handler = this.registry.get(table.target_key) as Partial<ImportTargetHandler> | undefined;
    return new Set(handler?.headerCoveredFields?.(table) ?? []);
  }

  /**
   * «Continuar» of a document whose header was already erased (§4.4): the
   * first table with rows left to load that its handler can no longer read.
   */
  async erasedDocument(run: StagingRunRecord): Promise<{ table_id: string; message: string } | null> {
    const found = (await this.tables(run.id)).flatMap((table) => {
      if (!this.isIncluded(table) || table.status === 'applied' || table.status === 'failed') return [];
      if (!isImportTargetKey(table.target_key)) return [];
      // Optional hook of the v2 handler; F0 handlers never declare it.
      const handler = this.registry.get(table.target_key) as Partial<ImportTargetHandler> | undefined;
      const message = handler?.documentHeaderErased?.(table);
      return message ? [{ table_id: table.id.toString(), message }] : [];
    });
    if (found.length === 0) return null;
    const counts = this.countsByTable(await this.repo.tableCounts(this.access.tenantOf(run), run.id));
    return found.find(({ table_id }) => (counts.get(table_id)?.create ?? 0) + (counts.get(table_id)?.update ?? 0) > 0) ?? null;
  }

  fieldsOf(table: Pick<StagingTableRecord, 'target_key'>): readonly FieldSpec[] {
    if (!table.target_key || !isImportTargetKey(table.target_key)) return [];
    return (this.registry.get(table.target_key)?.fields ?? []) as readonly FieldSpec[];
  }

  async table(runId: number, tableId: bigint): Promise<StagingTableRecord> {
    const table = (await this.prisma.import_tables.findFirst({
      where: { id: tableId, run_id: runId },
      omit: { row_ledger: true },
    })) as StagingTableRecord | null;
    // A table replaced by a corrected file is gone from the preview.
    if (!table || isStagingTableReplaced(table)) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    return table;
  }

  // ─── can_confirm (§4.6, §7.6, §13.4) ────────────────────────────────────

  canConfirm(
    run: StagingRunRecord,
    tables: StagingTableRecord[],
    sources: StagingSourceRecord[],
    open: { table_id: bigint | null }[],
    counts: Map<string, ImportTableCounts>,
    /** Tables whose only news may be a difference the person accepted ({@link acceptsStockDifference}). */
    accepting: ReadonlySet<string> = new Set(),
  ): boolean {
    if (run.status !== 'ready') return false;
    // A file added or corrected after the analysis waits for «Analizar».
    if (importPendingAnalysis(run).length > 0) return false;
    if (open.some((d) => d.table_id === null)) return false;
    // D9: an accounting table loads whole or not at all. A row with an error
    // has to be fixed or excluded (or its table left out) first.
    const wholeOrNothing = (t: StagingTableRecord): boolean => IMPORT_ALL_OR_NOTHING_TARGETS.includes(t.target_key ?? '');
    if (tables.some((t) => this.isIncluded(t) && wholeOrNothing(t) && (counts.get(t.id.toString())?.error ?? 0) > 0)) return false;
    const failedSources = new Set(sources.filter((s) => openFailedPages(s, tables, true).length > 0).map((s) => s.id));
    if (this.confirmMode(run, tables, open, counts, accepting) === 'save_only') {
      // Nothing to load: the file is kept whole, once it was read (§18.2).
      return failedSources.size === 0 && !tables.some((t) => STAGING_UNCONFIRMABLE_TABLE_STATUSES.includes(t.status));
    }
    const included = tables.filter((t) => this.isIncluded(t));
    if (this.scopedTables(included, counts).some((t) => importTableScopeRejection(t))) return false;
    let loadable = 0;
    for (const table of included) {
      if (STAGING_UNCONFIRMABLE_TABLE_STATUSES.includes(table.status)) return false;
      if (failedSources.has(table.source_id)) return false;
      if (open.some((d) => d.table_id !== null && d.table_id.toString() === table.id.toString())) return false;
      const handler = table.target_key && isImportTargetKey(table.target_key) ? this.registry.get(table.target_key) : null;
      if (!handler) return false;
      const mapped = new Set(readColumnMap(table.column_map).map((c) => c.field).filter(Boolean));
      const covered = this.headerCovered(table);
      if ((handler.fields as readonly FieldSpec[]).some((f) => f.required && !mapped.has(f.key) && !covered.has(f.key))) return false;
      const c = counts.get(table.id.toString());
      loadable += (c?.create ?? 0) + (c?.update ?? 0) + (accepting.has(table.id.toString()) ? 1 : 0);
    }
    // The cap again at confirm time: it holds whatever card was answered.
    if (this.loadRowLimit(tables, counts)) return false;
    return loadable > 0;
  }

  /**
   * §18.2 · `load` while a row can load or the person still has to answer
   * something; `save_only` when all of it is out of scope, repeated,
   * excluded or with errors. Once confirmed, the mode it was confirmed with;
   * a run that came back to review (queue failure, retry) is asked again.
   */
  confirmMode(
    run: StagingRunRecord,
    tables: StagingTableRecord[],
    open: { table_id: bigint | null }[],
    counts: Map<string, ImportTableCounts>,
    accepting: ReadonlySet<string> = new Set(),
  ): ImportRunView['confirm_mode'] {
    const reviewing = this.access.isEditable(run) || run.status === 'uploaded' || run.status === 'analyzing';
    const confirmed = reviewing ? null : record(record(run.context).confirm).mode;
    if (confirmed === 'load' || confirmed === 'save_only') return confirmed;
    if (run.status !== 'ready' || tables.length === 0) return 'load';
    const live = tables.filter((t) => !STAGING_IGNORED_TABLE_STATUSES.includes(t.status));
    const asks = open.some((d) => d.table_id === null || live.some((t) => t.id.toString() === d.table_id?.toString()));
    const loads = live.some((t) => {
      const c = this.isIncluded(t) ? counts.get(t.id.toString()) : undefined;
      return (c?.create ?? 0) + (c?.update ?? 0) > 0 || (this.isIncluded(t) && accepting.has(t.id.toString()));
    });
    return asks || loads ? 'load' : 'save_only';
  }

  /** `max_rows` of the scope over the rows of the tables that load (§16.1). The advances of the bookings are not rows of the file (u6-38). */
  loadRowLimit(tables: StagingTableRecord[], counts: Map<string, ImportTableCounts>): ImportRowLimit | undefined {
    let rows = 0;
    for (const table of tables.filter((t) => this.isIncluded(t) && !isAdvancesTable(t))) {
      const c = counts.get(table.id.toString());
      rows += (c?.total ?? 0) - (c?.excluded ?? 0);
    }
    return importLoadRowLimit(rows);
  }

  /**
   * What each table that loads would write, as the scope gate reads it. A
   * table without a movement (an old draft) counts the ones its rows imply.
   */
  scopedTables(tables: StagingTableRecord[], counts: Map<string, ImportTableCounts>): ImportScopedTable[] {
    return tables
      .filter((t) => this.isIncluded(t))
      .map((t) => ({
        target_key: t.target_key,
        movements: [
          ...(isImportTargetKey(t.target_key) ? this.tableMovements(t, t.target_key, counts.get(t.id.toString())) : []),
          ...this.tableColumnsSummary(t).map((c) => c.movement),
        ].filter((m): m is MovementKind => !!m),
      }));
  }

  /** `scopedTables` of a run read from the database (continue, retry). */
  async scopedTablesOf(run: StagingRunRecord): Promise<ImportScopedTable[]> {
    const [tables, counts] = await Promise.all([
      this.tables(run.id),
      this.repo.tableCounts(this.access.tenantOf(run), run.id),
    ]);
    return this.scopedTables(tables, this.countsByTable(counts));
  }

  /**
   * §5.5 «Cargar» per movement (§3.1 etapa 8): every included table's
   * movement — without one, the row actions it would apply — and every
   * `column_movement` (an `inventory_adjustments` item of the same group)
   * against the granted permissions, and what the target asks for besides
   * (`loadPermissions`). Empty = the person can load it all.
   */
  async missingLoadPermissions(
    run: Pick<StagingRunRecord, 'organization_id' | 'store_id'>,
    tables: StagingTableRecord[],
    counts: Map<string, ImportTableCounts>,
    granted: readonly string[],
  ): Promise<StagingMissingPermission[]> {
    const out: StagingMissingPermission[] = [];
    const deny = (table: StagingTableRecord, target: ImportTargetKey, movement: MovementKind, column?: string, where = '') =>
      out.push({
        table_id: table.id.toString(),
        target,
        movement,
        ...(column !== undefined ? { column } : {}),
        message: `No tienes permiso para cargar ${IMPORT_TARGET_LABELS[target] ?? target}${where}.`,
      });
    for (const table of tables) {
      if (!this.isIncluded(table) || !isImportTargetKey(table.target_key)) continue;
      // The bookings load without the balances they bring: the load leaves this table out and says why (u6-38).
      if (isAdvancesTable(table)) continue;
      const target = table.target_key;
      // «Cargar» never writes it: «Registrar en Documentos recibidos» asks for its own permission (u3-18).
      if (target === 'received_documents_xml') continue;
      const movements = this.tableMovements(table, target, counts.get(table.id.toString()));
      for (const movement of movements) {
        if (!importCanLoad(target, movement, granted)) deny(table, target, movement);
      }
      const besides = await this.loadPermissionsOf(run, target);
      if (movements.length > 0 && !out.some((m) => m.table_id === table.id.toString()) && !besides.every((permission) => granted.includes(permission))) {
        deny(table, target, movements[0], undefined, ' en la contabilidad de la organización');
      }
      // The quantity of the products the store already had goes in as a count (§18.4.3).
      const counted: MovementKind[] = table.movement === 'create' && movements.includes(IMPORT_CHOSEN_MOVEMENT) ? [IMPORT_CHOSEN_STOCK_MOVEMENT] : [];
      for (const column of this.tableColumnsSummary(table)) {
        if (!column.movement) continue;
        const denied = [column.movement, ...counted].find((movement) => !importCanLoad('inventory_adjustments', movement, granted));
        if (denied) deny(table, 'inventory_adjustments', denied, column.column);
      }
    }
    return out;
  }

  /** What a target asks for besides §5.5 «Cargar», by whose accounting it moves. */
  private async loadPermissionsOf(run: Pick<StagingRunRecord, 'organization_id' | 'store_id'>, target: ImportTargetKey): Promise<readonly string[]> {
    const handler = this.registry.get(target) as Partial<ImportApplyHandlerHooks> | undefined;
    return (await handler?.loadPermissions?.({ organization_id: run.organization_id, store_id: run.store_id })) ?? [];
  }

  /** Same check on «Continuar», only for the rows the load still has to write. */
  async missingPermissionsOnContinue(run: StagingRunRecord): Promise<StagingMissingPermission[]> {
    if (record(record(run.context).confirm).mode === 'save_only') return [];
    const [tables, counts] = await Promise.all([
      this.tables(run.id),
      this.repo.tableCounts(this.access.tenantOf(run), run.id, { ahead: true }),
    ]);
    const pending = tables.filter((t) => t.status !== 'applied' && t.status !== 'failed');
    return this.missingLoadPermissions(run, pending, this.countsByTable(counts), this.access.context().permissions ?? []);
  }

  /** The movement of a table, or (none chosen) the ones its row actions imply. */
  private tableMovements(
    table: StagingTableRecord,
    target: ImportTargetKey,
    counts: ImportTableCounts | undefined,
  ): MovementKind[] {
    if (isImportMovementKind(table.movement)) {
      // Rows of a table that only creates whose record the person chose to change (§18.4.3).
      const chosen = table.movement === 'create' && IMPORT_CHOICE_TARGETS.includes(target) && (counts?.update ?? 0) > 0;
      return chosen ? [table.movement, IMPORT_CHOSEN_MOVEMENT] : [table.movement];
    }
    const allowed = IMPORT_TARGET_MOVEMENTS[target] ?? [];
    const implied: MovementKind[] = [];
    if (allowed.includes('create') && (counts?.create ?? 0) > 0) implied.push('create');
    if (allowed.includes('update') && (counts?.update ?? 0) > 0) implied.push('update');
    if (implied.length > 0) return implied;
    return allowed.length > 0 ? [allowed.includes('create') ? 'create' : allowed[0]] : [];
  }

  isIncluded(table: Pick<StagingTableRecord, 'status' | 'target_key'>): boolean {
    return !!table.target_key && !STAGING_IGNORED_TABLE_STATUSES.includes(table.status);
  }

  /** Tables read with AI (L): `table_key` with prefix `ai-` (§7.6). */
  hasAiTables(tables: Pick<StagingTableRecord, 'table_key' | 'status' | 'target_key'>[]): boolean {
    return tables.some((t) => this.isIncluded(t) && t.table_key.startsWith('ai-'));
  }

  async sources(runId: number): Promise<StagingSourceRecord[]> {
    return (await this.prisma.import_sources.findMany({
      where: { run_id: runId },
      orderBy: { id: 'asc' },
    })) as StagingSourceRecord[];
  }

  /** Without `row_ledger`: it may weigh several MB and only the count reads it (`outcomes/`). */
  async tables(runId: number): Promise<StagingTableRecord[]> {
    const tables = (await this.prisma.import_tables.findMany({
      where: { run_id: runId },
      omit: { row_ledger: true },
      orderBy: { id: 'asc' },
    })) as StagingTableRecord[];
    return tables.filter((t) => !isStagingTableReplaced(t));
  }

  countsByTable(
    rows: StagingRowCount[],
  ): Map<string, ImportTableCounts> {
    const out = new Map<string, ImportTableCounts>();
    for (const row of rows) {
      const key = row.table_id.toString();
      const c = out.get(key) ?? { total: 0, create: 0, update: 0, skip: 0, error: 0, warning: 0, excluded: 0 };
      c.total += row.n;
      if (row.excluded) c.excluded += row.n;
      else {
        if (row.action === 'create') c.create += row.n;
        else if (row.action === 'update') c.update += row.n;
        else if (row.action === 'skip') c.skip += row.n;
        else if (row.action === 'error') c.error += row.n;
        if (row.status === 'warning') c.warning += row.n;
      }
      out.set(key, c);
    }
    return out;
  }

  /** Repeated rows of each table by what they matched. */
  existingByTable(rows: readonly StagingRowCount[]): Map<string, ImportExistingCounts> {
    const out = new Map<string, ImportExistingCounts>();
    for (const row of rows) {
      if (row.excluded || !row.matched_by) continue;
      const c: ImportExistingCounts = out.get(row.table_id.toString()) ?? { existing: 0, possible: 0, other_store: 0 };
      const group: ImportExistingGroup =
        row.matched_by === IMPORT_MATCHED_OTHER_STORE ? 'other_store' : row.matched_by === 'name' ? 'possible' : 'existing';
      c[group] += row.n;
      c.choices ??= { existing: noChoices(), possible: noChoices(), other_store: noChoices() };
      const choice = choiceInEffect(row);
      if (choice) c.choices[group][choice] += row.n;
      out.set(row.table_id.toString(), c);
    }
    return out;
  }

  /** Tables «Escribir a mano» of a page where nobody wrote anything: their blank rows would be left out in silence. */
  private async unwrittenTables(runId: number, tables: readonly StagingTableRecord[]): Promise<Set<bigint>> {
    const manual = tables.filter((t) => t.is_manual && !STAGING_IGNORED_TABLE_STATUSES.includes(t.status) && isDocumentTable(t));
    const written = await Promise.all(
      manual.map((t) => this.prisma.import_staging_rows.findFirst({ where: { run_id: runId, table_id: t.id, edited: true }, select: { id: true } })),
    );
    return new Set(manual.filter((_, i) => !written[i]).map((t) => t.id));
  }

  // ─── Pieces ─────────────────────────────────────────────────────────────

  private extractedBy(table: StagingTableRecord, source: StagingSourceRecord | undefined): ImportExtractedBy {
    // Its rows come from the file: they are left out, not deleted.
    if (isAdvancesTable(table)) return 'sheet';
    if (table.is_manual) return 'manual';
    if (table.table_key.startsWith('ai-')) return 'ai';
    const format = source?.format_class ?? '';
    if (format.startsWith('pdf') || format === 'text') return 'pdf_text';
    return 'sheet';
  }

  private decisionViews(run: StagingRunRecord, decisions: readonly StagingDecisionRecord[], tables: readonly StagingTableRecord[]): Promise<ImportDecisionView[]> {
    return Promise.all(
      decisions.map(async (d) => {
        const view = this.decisionView(d, tables);
        if (view.kind !== SUBLEDGERS_KIND) return view;
        if (await this.readsBooksOf(run, d)) return subledgersCardWithFigures(view);
        return subledgersCardWithoutFigures(view);
      }),
    );
  }

  /** Whether whoever asks may see the figures of the balances of this card, of every store it names (PERLA-ASIENTOS 8). */
  readsBooksOf(run: StagingRunRecord, card: StagingDecisionRecord): Promise<boolean> {
    return viewerReadsBooks(this.access.context(), this.access.tenantOf(run), this.fiscalScope, subledgersCardStores(card.suggested));
  }

  /**
   * A card with what is not stored in it: the figures of a total that does not
   * match are data of the document (§4.2 rule 3), read from its table.
   */
  private decisionView(d: StagingDecisionRecord, tables: readonly StagingTableRecord[]): ImportDecisionView {
    const view = this.decisions.toView(d);
    // The card of the batches says its own figures (u6-08).
    if (view.kind !== 'document_total' || view.column === BATCHES_CARD) return view;
    const table = tables.find((t) => t.id.toString() === view.table_id);
    const total = table ? documentCheckOf(table)?.total : undefined;
    if (!total?.message) return view;
    const { printed, expected, difference } = total;
    return { ...view, details: { ...view.details, reason: total.message, printed, expected, difference } };
  }

  /**
   * The modules a table of the archive may be moved to today. The same rules
   * as the move itself (`planMove`), read from the table alone.
   */
  private archiveMoves(table: StagingTableRecord): ImportTargetKey[] {
    const kind = isImportUnsupportedKind(table.unsupported_kind) ? table.unsupported_kind : 'other';
    if (kind === 'hidden_sheet') return [];
    const mark = record(table.decided_by)[STOCK_HISTORY_KEY];
    // A voucher that does not say what it was; only the mark tells it from a sheet nobody knows.
    if (kind === 'other' && mark !== false) return [];
    const history = isPastStock(kind) || isPayrollArchiveKind(kind) || mark === true;
    return IMPORT_TARGET_KEYS.filter(
      (key) =>
        this.registry.has(key) &&
        importTargetEnabled(key) &&
        !IMPORT_FORMAT_TARGETS.has(key) &&
        (!history || isChosenHistoryTarget(kind, key)),
    );
  }

  private tableView(
    editable: boolean,
    table: StagingTableRecord,
    source: StagingSourceRecord | undefined,
    counts: Map<string, ImportTableCounts>,
    existing: Map<string, ImportExistingCounts>,
    readsEntries: boolean,
  ): StagingTableView {
    const decidedBy = record(table.decided_by);
    const ignored = decidedBy.ignored_reason;
    const header = this.documentHeaderView(table);
    const check = documentCheckOf(table);
    const notices = ((Array.isArray(decidedBy.notices) ? decidedBy.notices : []) as ImportTableNotice[]).map((n) => noticeFor(n, readsEntries));
    return {
      table_id: table.id.toString(),
      source_id: table.source_id,
      locator: table.locator ?? '',
      target: table.target_key && isImportTargetKey(table.target_key) ? table.target_key : null,
      movement: isImportMovementKind(table.movement) ? table.movement : null,
      source_system: table.source_system,
      decided_by: typeof record(decidedBy.target).decided_by === 'string'
        ? (record(decidedBy.target).decided_by as string)
        : typeof decidedBy.by === 'string'
          ? (decidedBy.by as string)
          : 'rule',
      extracted_by: this.extractedBy(table, source),
      layout: table.layout === 'raw' ? 'raw' : table.layout === 'grid' ? 'grid' : null,
      ...(header ? { document_header: header } : {}),
      ...(check ? { document_check: check } : {}),
      ...(table.status === 'skipped' && (ignored === 'totals' || ignored === 'empty' || ignored === 'duplicate')
        ? { ignored_reason: ignored }
        : table.status === 'skipped'
          ? { left_out: true as const }
          : {}),
      ...(isImportDeferredKind(table.deferred_kind) ? { deferred_kind: table.deferred_kind } : {}),
      ...this.archiveView(table, editable),
      counts: counts.get(table.id.toString()) ?? {
        total: 0,
        create: 0,
        update: 0,
        skip: 0,
        error: 0,
        warning: 0,
        excluded: 0,
      },
      existing: existing.get(table.id.toString()) ?? { existing: 0, possible: 0, other_store: 0 },
      columns: this.tableColumnsSummary(table),
      ...(notices.length ? { notices } : {}),
    };
  }

  /**
   * A table without a module is one of the archive (§18.3). An old import may
   * have it without a kind this version knows: it is read as «other», and
   * nothing is written.
   */
  private archiveView(table: StagingTableRecord, editable: boolean): Pick<StagingTableView, 'unsupported_kind' | 'destination' | 'move_to'> {
    const known = isImportUnsupportedKind(table.unsupported_kind) ? table.unsupported_kind : null;
    if (!known && table.status !== 'unsupported') return {};
    return {
      unsupported_kind: known ?? 'other',
      destination: 'archive',
      move_to: editable ? this.archiveMoves(table) : [],
    };
  }

  /**
   * Mapped columns of a table as served in `GET …/:public_id`, with the
   * `column_movement` choice (`columns[].movement`, §7.6): the quantity
   * column of a Products table can be initial stock while `movement` of the
   * table stays as it was.
   */
  tableColumnsSummary(table: Pick<StagingTableRecord, 'column_map'>): StagingTableColumnSummary[] {
    const out: StagingTableColumnSummary[] = [];
    for (const entry of readColumnMap(table.column_map)) {
      const ref = entryRef(entry);
      if (ref === null || (!entry.field && !entry.movement)) continue;
      out.push({
        column: ref,
        field: entry.field ?? null,
        ...(isImportMovementKind(entry.movement)
          ? { movement: entry.movement, ...(entry.header ? { header: entry.header } : {}) }
          : {}),
      });
    }
    return out;
  }

  /**
   * `document_header` (§7.6): detected pairs (u4-01) + what the person
   * assigned (`{ <field>: { value } | { header_key } }`), as view fields.
   */
  documentHeaderView(table: StagingTableRecord): ImportTableView['document_header'] | null {
    const stored = table.document_header;
    if (!stored) return null;
    const detected = Array.isArray(stored)
      ? (stored as Record<string, unknown>[])
      : Array.isArray(record(stored).detected)
        ? (record(stored).detected as Record<string, unknown>[])
        : Array.isArray(record(stored).fields)
          ? (record(stored).fields as Record<string, unknown>[])
          : [];
    const assigned = record(record(stored).assigned);
    const fields: ImportDocumentHeaderField[] = [];
    const keys = new Set<string>([
      ...detected.map((d) => String(d.key)),
      ...Object.keys(assigned),
    ]);
    // Two «Total» with other figures: the one the card talks about.
    const compared = record(record(record(stored).check).total).printed;
    for (const key of keys) {
      const pairs = detected.filter((d) => d.key === key);
      const pair = pairs.find((d) => typeof d.value === 'string' && typeof compared === 'number' && printedAmount(d.value) === compared) ?? pairs[0];
      const choice = record(assigned[key]);
      let value = typeof pair?.value === 'string' ? pair.value : '';
      let extracted_by: ImportExtractedBy = (pair?.extracted_by as ImportExtractedBy) ?? 'pdf_text';
      if (typeof choice.value === 'string') {
        value = choice.value;
        extracted_by = 'manual';
      } else if (typeof choice.header_key === 'string') {
        const linked = detected.find((d) => d.key === choice.header_key);
        value = typeof linked?.value === 'string' ? linked.value : '';
        extracted_by = (linked?.extracted_by as ImportExtractedBy) ?? 'pdf_text';
      }
      fields.push({
        key,
        label: (DOCUMENT_HEADER_LABELS as Record<string, string>)[key] ?? (typeof pair?.label === 'string' ? pair.label : key),
        value,
        extracted_by,
        required: false,
      });
    }
    return fields.length ? { fields } : null;
  }

  /**
   * The files with their `row_limit`. Until they are read, the cap counts them
   * all together, as «Analizar» does, and the biggest one shows it. After that,
   * the one over the reading cap by itself, or the biggest one when what is
   * over is the run as a whole.
   */
  private sourceViews(
    run: StagingRunRecord,
    sources: StagingSourceRecord[],
    tables: StagingTableRecord[],
    load?: ImportRowLimit,
    duplicates?: ReadonlyMap<number, ImportDuplicateOf>,
  ): ImportSourceView[] {
    const failures = sourceFailuresOf(run.error_detail);
    const pending = new Set(importPendingAnalysis(run));
    const stored = record(run.error_detail).row_limit as ImportRowLimit | undefined;
    // With the big migrations on, only the tables of a file say whether it is too much (u6-12).
    const unread = !importLargeOn() && (run.status === 'uploaded' || (run.status === 'analyzing' && !stored)) ? importFilesRowLimit(run, sources) : null;
    const limitOf = (s: StagingSourceRecord): ImportRowLimit | undefined =>
      unread ? (s.id === unread.source_id ? unread.limit : undefined) : this.readLimitOf(s, stored);
    const views = sources.map((s) => this.sourceView(s, failures, pending.has(s.id), limitOf(s), duplicates?.get(s.id), tables, aiReadingEnded(run)));
    const limit = stored ?? load;
    if (!limit || views.some((v) => v.row_limit)) return views;
    const replaced = new Set(sources.map((s) => /^replaces_source:(\d+)$/.exec(s.origin_ref ?? '')?.[1]).filter(Boolean));
    const biggest = sources
      .filter((s) => !replaced.has(String(s.id)))
      .reduce<StagingSourceRecord | null>((top, s) => (!top || (s.row_count_estimate ?? 0) > (top.row_count_estimate ?? 0) ? s : top), null);
    return views.map((v) => (v.source_id === biggest?.id ? { ...v, row_limit: limit } : v));
  }

  /**
   * `row_limit` of one file already read, by its count (u2-10). Once divided it says so.
   * An analysis asked to divide that ended without a limit found that what
   * the file loads fits in one import: its count alone says nothing any more.
   */
  private readLimitOf(s: StagingSourceRecord, stored?: ImportRowLimit): ImportRowLimit | undefined {
    const limit = importRowLimit(s.row_count_estimate ?? 0);
    // Read whole and only kept, or its entries already shared out (u6-12). With
    // ways out for a big file, the biggest one says them for the run.
    if (importLargeOn() && (!stored || stored.large_options)) return undefined;
    if (!limit || limit.can_split === false) return limit;
    if (!stored) return undefined;
    if (stored.can_split === null) return limit;
    return { ...limit, can_split: stored.can_split, ...(stored.reason ? { reason: stored.reason } : {}) };
  }

  private sourceView(
    s: StagingSourceRecord,
    failures: Map<number, ImportSourceErrorCode>,
    /** Saved and waiting for «Analizar». */
    pending: boolean,
    limit: ImportRowLimit | undefined,
    duplicate_of?: ImportDuplicateOf,
    tables: readonly StagingTableRecord[] = [],
    reading_ended = false,
  ): ImportSourceView {
    const format = (IMPORT_FORMAT_CLASSES as readonly string[]).includes(s.format_class ?? '')
      ? (s.format_class as ImportFormatClass)
      : ('sheet' as ImportFormatClass);
    const rereadFailed = rereadFailedPages(s);
    const failedPages = openFailedPages(s, tables, reading_ended);
    const fixed = fixedPages({ ...s, handwritten: handwrittenPages(s.id, tables) });
    return {
      source_id: s.id,
      file_name: s.file_name,
      format,
      size: Number(s.size_bytes),
      pages_total: s.pages_total,
      pages_done: s.pages_done,
      // A page is in one list only: one read by half has to be solved, not waited for.
      pages_unread: (s.pages_pending ?? []).filter((page) => !failedPages.some((f) => f.page === page)),
      pages_failed_ai: failedPages,
      ...(rereadFailed.length ? { pages_reread_failed: rereadFailed } : {}),
      ...(fixed.length ? { pages_not_rereadable: fixed } : {}),
      // A source the AI reader failed as a whole shows why (§7.2); the
      // run offers «Escribir a mano» (`actionsOf`).
      ...(failures.has(s.id)
        ? { status: 'failed', error: { code: failures.get(s.id) as ImportSourceErrorCode } }
        : { status: pending && s.storage_status === 'stored' ? 'pending_analysis' : s.storage_status }),
      original: s.archive_deleted_at ? 'deleted' : s.archive_key && s.archived_at ? 'kept' : 'none',
      ...(duplicate_of ? { duplicate_of } : {}),
      ...(limit ? { row_limit: limit } : {}),
    };
  }

  /** §8.5 actions of a run paused by the AI (live pool); `null` otherwise. */
  private async pauseActions(
    run: StagingRunRecord,
    sources: StagingSourceRecord[],
  ): Promise<ImportRunActionId[] | null> {
    const reason = run.needs_input_reason;
    if (!this.aiPause || run.status !== 'needs_input') return null;
    if (reason !== 'ai_quota' && reason !== 'subscription_state') return null;
    const resetsAt = (run as StagingRunRecord & { ai_resets_at?: Date | null }).ai_resets_at ?? null;
    return this.aiPause.actionsFor(
      { ...run, ai_resets_at: resetsAt },
      sources.map((s) => ({ id: s.id, storage_status: s.storage_status, pages_pending: s.pages_pending ?? [] })),
    );
  }

  /** Ids of §8.5 / §14.9 the author can act on now; others get `[]`. */
  private actionsOf(
    run: StagingRunRecord,
    sources: StagingSourceRecord[],
    aiPlanEnabled: boolean,
    canContinueUntil: Date | null,
    /** §8.4 actions of `ai_consent` computed with the live balance (u4-04). */
    consentActions: ImportRunActionId[] | null = null,
    /** §8.5 actions of `ai_quota` / `subscription_state` with the live pool (u4-05). */
    pauseActions: ImportRunActionId[] | null = null,
    /** Tables of the run: a page written by hand is not offered to be read again (u4-06). */
    tables: StagingTableRecord[] = [],
  ): ImportRunActionId[] {
    const out = new Set<ImportRunActionId>();
    const reason = run.needs_input_reason;
    if (run.status === 'needs_input') {
      if (reason === 'ai_consent' && consentActions) {
        consentActions.forEach((id) => out.add(id));
      } else if (reason === 'ai_consent') {
        if (aiPlanEnabled) {
          out.add('read_all');
          out.add('read_range');
        }
        out.add('skip_ai');
        out.add('manual_entry');
      } else if ((reason === 'ai_quota' || reason === 'subscription_state') && pauseActions) {
        pauseActions.forEach((id) => out.add(id));
      } else if (reason === 'ai_quota') {
        out.add('continue_partial');
        out.add('manual_entry');
      } else if (reason === 'ai_unavailable') {
        out.add('skip_ai');
        out.add('manual_entry');
      } else if (reason === 'subscription_state') {
        // Never a top-up: the subscription blocks, not the balance (§8.5).
        out.add('go_to_subscription');
        out.add('skip_ai');
      }
    }
    if (this.access.isEditable(run) && sources.some((s) => openFailedPages(s, tables, aiReadingEnded(run)).length > 0)) {
      out.add('exclude_pages');
      out.add('manual_entry');
    }
    // `POST …/pages/reread` (u4-06, §7.6): only where it is accepted, with
    // the original still stored, the AI read switched on and a plan with AI.
    if (importAiReadOn() && aiPlanEnabled && aiReadingEnded(run)) {
      const stored = sources
        .filter((s) => s.storage_status === 'stored')
        .map((s) => ({ ...s, handwritten: handwrittenPages(s.id, tables) }));
      if (stored.some((s) => failedAiPages(s).length > 0)) out.add('retry_pages');
      if (stored.some((s) => improvablePages(s).length > 0)) out.add('improve_pages');
    }
    // A page read by AI that was still cut (§7.2 «Respuesta cortada»): its
    // rows are doubtful and the person may write the rest by hand.
    if (this.access.isEditable(run) && sources.some((s) => hasTruncatedAiPage(s.ai_batches))) {
      out.add('manual_entry');
    }
    // A source the AI reader failed as a whole (HEIC, unreadable…): its
    // pages can be written by hand (IMPORT_SOURCE_ERROR_CODES).
    const failedSources = sourceFailuresOf(run.error_detail);
    if (this.access.isEditable(run) && sources.some((s) => failedSources.has(s.id))) {
      out.add('manual_entry');
    }
    if (run.status === 'partial' && canContinueUntil && canContinueUntil.getTime() > Date.now()) {
      out.add('continue_partial');
    }
    return [...out];
  }

  private async splitOf(run: StagingRunRecord): Promise<ImportRunView['split']> {
    const siblings = (await this.prisma.import_runs.findMany({
      where: { split_group_id: run.split_group_id, id: { not: run.id } },
      select: { public_id: true, number: true, split_part: true, status: true, needs_input_reason: true, context: true, confirmed_at: true, revision: true, id: true, tally: true },
      orderBy: { id: 'asc' },
    })) as SplitSibling[];
    if (importPeriodsOf(run.context)) return this.periodsOf(run, siblings);
    const part = run.split_part === 2 ? 2 : 1;
    const previous = part === 2 ? siblings.find((s) => s.split_part === 1) : undefined;
    return {
      group_id: run.split_group_id as string,
      part,
      total: 2,
      requested: true,
      // «Carga primero la parte 1» (§12.1, the rule of `assertConfirmOrder`).
      ...(previous && !IMPORT_SPLIT_PREVIOUS_DONE.includes(previous.status as ImportRunStatus)
        ? { blocked_by_part: 1 as const }
        : {}),
      siblings: siblings.map((s) => ({
        public_id: s.public_id,
        number: s.number,
        part: s.split_part === 2 ? 2 : 1,
        status: toImportRunStatus(s.status),
        ...(s.status === 'needs_input' && s.needs_input_reason === 'approval' ? { waits_approval: true as const } : {}),
      })),
    };
  }

  /** The parts of a file of entries by year and month, with one progress for all (§18.2, u6-12). */
  private async periodsOf(run: StagingRunRecord, siblings: readonly SplitSibling[]): Promise<ImportRunView['split']> {
    const all = [...siblings, run as SplitSibling]
      .filter((p) => p === run || !importPeriodsOf(p.context)?.made_again)
      .sort((a, b) => (a.split_part ?? 0) - (b.split_part ?? 0));
    const part = run.split_part ?? 1;
    const first = all.find((p) => p.split_part === 1);
    const plan = importPeriodsOf(first?.context)?.plan;
    const previous = all.find((p) => p.split_part === part - 1);
    const started = !!first?.confirmed_at;
    /** Only the part whose turn it is may wait for somebody: the ones before it already loaded. */
    const turn = started ? currentPeriodPart(all) : undefined;
    const waits = (p: SplitSibling): boolean => {
      if (['partial', 'failed', 'cancelled', 'expired', 'needs_input', ...UNDONE_PERIOD].includes(p.status)) return true;
      const periods = importPeriodsOf(p.context);
      if (['uploaded', 'ready'].includes(p.status) && periods?.stopped) return true;
      return p.status === 'ready' && p.split_part !== 1 && p.revision !== periods?.auto_revision;
    };
    const stopped = turn && waits(turn) ? turn : undefined;
    const out = started ? await this.periodRowsLeftOut(run, all) : new Map<number, number>();
    const parts = plan?.parts.map((p) => {
      const rows = out.get(all.find((run) => run.split_part === p.part)?.id ?? 0);
      return rows ? { ...p, left_out_rows: rows } : p;
    });
    const until = stopped ? await this.periodFilesUntil(run) : null;
    const leftOut = (p: SplitSibling) => (importPeriodsOf(p.context)?.left_out ? { left_out: true as const } : {});
    return {
      group_id: run.split_group_id as string,
      part,
      total: plan?.parts.length ?? all.length,
      requested: true,
      ...(previous && !IMPORT_SPLIT_PREVIOUS_DONE.includes(previous.status as ImportRunStatus) ? { blocked_by_part: part - 1 } : {}),
      ...leftOut(run as SplitSibling),
      siblings: all
        .filter((p) => p !== run)
        .map((p) => ({
          public_id: p.public_id,
          number: p.number,
          part: p.split_part ?? 1,
          status: toImportRunStatus(p.status),
          ...(p.status === 'needs_input' && p.needs_input_reason === 'approval' ? { waits_approval: true as const } : {}),
          ...leftOut(p),
        })),
      ...(plan ? { periods: { ...plan, parts: parts ?? [], started, ...(stopped ? { stopped_at: stopped.split_part ?? 1 } : {}), ...(until ? { files_until: until.toISOString() } : {}) } } : {}),
    };
  }

  /** Lines of each part that loaded without them, by its run. A total or a line in zero had nothing to load. */
  private async periodRowsLeftOut(run: StagingRunRecord, parts: readonly SplitSibling[]): Promise<Map<number, number>> {
    // The count of the load says which ones are worth asking about.
    const some = parts.filter((p) => {
      const outcomes = (p.tally as ImportRunTally | null | undefined)?.total?.outcomes;
      return p.status === 'completed' && !!outcomes && outcomes.error + outcomes.pending + outcomes.excluded > 0;
    });
    if (!some.length) return new Map();
    const rows = await importScopedQueryRaw<{ run_id: number; n: number }[]>(
      this.prisma.withoutScope(),
      importScopedSql`SELECT o."run_id", COUNT(*)::int AS n FROM "import_row_outcomes" o
        WHERE ${tenantSql({ store_id: run.store_id }, 'o')} AND o."run_id" = ANY(${some.map((p) => p.id)}::int[])
          AND o."outcome" IN ('error', 'pending', 'excluded') AND COALESCE(o."failure_code", '') NOT IN ('total_row', 'zero_balance')
        GROUP BY o."run_id"`,
    );
    return new Map(rows.map(({ run_id, n }) => [run_id, n]));
  }

  /** The files of a group go together when the oldest one still kept reaches its cap (D5). */
  private async periodFilesUntil(run: StagingRunRecord): Promise<Date | null> {
    const oldest = async (where: { deleted_at?: null }): Promise<Date | null> =>
      (
        await this.prisma.import_sources.findFirst({
          where: { split_group_id: run.split_group_id, ...where },
          select: { created_at: true },
          orderBy: { created_at: 'asc' },
        })
      )?.created_at ?? null;
    const from = (await oldest({ deleted_at: null })) ?? (await oldest({}));
    return from && new Date(from.getTime() + IMPORT_ORIGINAL_MAX_AGE_HOURS * 3_600_000);
  }

  private classifierEstimate(value: unknown): ImportRunView['classifier_estimate'] {
    const est = record(value);
    const tokens = num(est.tokens_max) || num(est.tokens);
    return tokens > 0 ? { tokens, percent_of_available: null } : null;
  }

  /** `ai_tokens` live from `ai_usage`, same as the stream (u2-09). */
  private counters(value: unknown, aiUsage: unknown): ImportRunCounters {
    const c = record(value);
    return {
      created: num(c.created),
      updated: num(c.updated),
      skipped: num(c.skipped),
      errors: num(c.errors),
      reverted: num(c.reverted),
      blocked: num(c.blocked),
      ai_tokens: importRunAiTokens(value, aiUsage),
    };
  }

  /**
   * `relations[]` (§3.5): manual relations (column → target and its key,
   * §7.6) and the target's declared ones whose field is mapped, with how
   * many values match another table of the run or a record of the store.
   */
  async relations(
    run: StagingRunRecord,
    tenant: StagingTenant,
    tables: StagingTableRecord[],
    decisions: StagingDecisionRecord[] = [],
  ): Promise<ImportRelationView[]> {
    const out: ImportRelationView[] = [];
    const relationCards = decisions
      .filter((d) => d.kind === 'relation' && d.status !== 'obsolete' && d.table_id !== null)
      .map((d) => this.decisions.toView(d));
    for (const table of tables.filter((t) => this.isIncluded(t))) {
      const map = readColumnMap(table.column_map);
      const declared = (this.registry.get(table.target_key as ImportTargetKey)?.relations ?? []) as readonly RelationSpec[];
      const pairs = new Map<string, { field: string; to_target: string; to_field: string; column?: string }>();
      for (const spec of declared) {
        const mapped = map.find((c) => c.field === spec.field);
        if (mapped) {
          pairs.set(spec.field, {
            field: spec.field,
            to_target: spec.target,
            to_field: spec.target_field,
            // Its column, so the person can change it from its line (§14.5).
            column: entryRef(mapped) ?? undefined,
          });
        }
      }
      for (const entry of map) {
        if (entry.relation && entry.field) {
          pairs.set(entry.field, {
            field: entry.field,
            to_target: entry.relation.to_target,
            to_field: entry.relation.to_field,
            column: entryRef(entry) ?? undefined,
          });
        }
      }
      for (const pair of pairs.values()) {
        if (!isImportTargetKey(pair.to_target)) continue;
        // Warehouses are only looked up until their module is on (u6-01b).
        if (pair.to_target === 'locations' && !importTargetEnabled(pair.to_target)) continue;
        const values = await this.repo.distinctValues(tenant, run.id, table.id, pair.field, RELATION_SAMPLE_LIMIT);
        const fresh = await this.unmatched(run, tenant, tables, table, pair, values);
        // The `relation` card of this table (and column, when it names one).
        const card = relationCards.find(
          (d) => d.table_id === table.id.toString() && (!d.column || !pair.column || d.column === pair.column),
        );
        out.push({
          ...(card ? { decision_id: card.id } : {}),
          from_table_id: table.id.toString(),
          to_target: pair.to_target,
          ...(pair.column ? { from_column: pair.column } : {}),
          to_field: pair.to_field,
          new_count: fresh.length,
          matched_count: values.length - fresh.length,
          derived_preview: fresh.slice(0, 3).map((v) => maskClassifierCell(v)),
        });
      }
    }
    return out;
  }

  /** Which of `values` are neither in another table of the run nor in a record of the store. */
  private async unmatched(
    run: StagingRunRecord,
    tenant: StagingTenant,
    tables: StagingTableRecord[],
    table: StagingTableRecord,
    pair: { to_target: string; to_field: string },
    values: string[],
  ): Promise<string[]> {
    const peers = tables.filter((t) => t.id !== table.id && t.target_key === pair.to_target && this.isIncluded(t)).map((t) => t.id);
    const matched = await this.repo.valuesInTables(tenant, run.id, peers, pair.to_field, values);
    const base = IMPORT_LOOKUPS[pair.to_target];
    const lookup = base ? importLookupBy(base, pair.to_field) : null;
    if (lookup) {
      const rest = values.filter((v) => !matched.has(v));
      const hits = await this.repo.lookup(lookup, tenant, rest);
      for (const [key, hit] of hits) if (!hit.inactive || lookup.reactivate) matched.add(key);
    }
    return values.filter((v) => !matched.has(v));
  }

  /**
   * «18 coinciden · 6 nuevas» of a relation the person is choosing (§14.5),
   * before saving it. Same count as {@link relations}; it writes nothing.
   */
  async relationPreview(
    run: StagingRunRecord,
    tableId: bigint,
    query: { column: string; to_target: string; to_field: string },
  ): Promise<{ matched_count: number; new_count: number }> {
    const table = await this.readableTable(run, tableId);
    const column = (await this.columnsOf(run, table)).find((c) => c.ref === query.column);
    const target = isImportTargetKey(query.to_target) ? this.registry.get(query.to_target) : undefined;
    // What a product names without a module of its own: found by name, like the load does.
    const catalog = query.to_target === 'categories' || query.to_target === 'brands' ? query.to_target : null;
    if (!column || !(catalog ? query.to_field === 'name' : target?.fields.some((f) => f.key === query.to_field))) {
      throw new VendixHttpException(ErrorCodes.IMPORT_ROW_INVALID, 'Elige una columna de esta tabla y un campo del otro módulo.');
    }
    const tenant = this.access.tenantOf(run);
    const values = column.field
      ? await this.repo.distinctValues(tenant, run.id, table.id, column.field, RELATION_SAMPLE_LIMIT)
      : await this.columnValues(run, table, column.ref);
    if (catalog) {
      const { named, fresh } = (await this.catalogMatches(tenant, values.map((value) => ({ kind: catalog, value }))))[catalog];
      return { matched_count: named - fresh, new_count: fresh };
    }
    const fresh = await this.unmatched(run, tenant, await this.tables(run.id), table, query, values);
    return { matched_count: values.length - fresh.length, new_count: fresh.length };
  }

  /** Different values of a column without a field, compared as {@link ImportStagingRepository.distinctValues} does. */
  private async columnValues(run: StagingRunRecord, table: StagingTableRecord, ref: string): Promise<string[]> {
    const layout = compileLayout(readLayoutOps(table.layout_ops));
    const out = new Set<string>();
    let after: bigint | null = null;
    for (;;) {
      const rows = (await this.prisma.import_staging_rows.findMany({
        where: { run_id: run.id, table_id: table.id, excluded: false, ...(after !== null ? { id: { gt: after } } : {}) },
        orderBy: { id: 'asc' },
        take: IMPORT_LIMITS.validatePageSize,
        select: { id: true, row_ref: true, raw: true },
      })) as Pick<StagingRowRecord, 'id' | 'row_ref' | 'raw'>[];
      for (const row of rows) {
        const value = String(layoutRow(row.row_ref, readRaw(row.raw), layout)?.[ref] ?? '').trim().toLowerCase();
        if (value) out.add(value);
        if (out.size >= RELATION_SAMPLE_LIMIT) return [...out];
      }
      if (rows.length < IMPORT_LIMITS.validatePageSize) return [...out];
      after = rows[rows.length - 1].id;
    }
  }

  private async matchesOf(
    run: StagingRunRecord,
    table: StagingTableRecord,
    rows: StagingRowRecord[],
    columns: StagingColumn[],
  ): Promise<StagingRowMatches> {
    const labels = new Map<number, { label: string; code: string }>();
    const before = new Map<number, Record<string, unknown>>();
    const existing = await this.existingOf(run, table, rows);
    // A chosen row shows its own «antes y después» (`raw.shown`).
    const updates = rows.filter((r) => r.action === 'update' && r.existing_id !== null && !r.matched_by);
    if (updates.length === 0 || !table.target_key) return { labels, before, existing };
    const lookup = IMPORT_LOOKUPS[table.target_key];
    if (lookup) {
      const keys = updates
        .map((r) => record(r.data)[lookup.key_field])
        .filter((v): v is string | number => v !== undefined && v !== null)
        .map((v) => String(v).trim().toLowerCase());
      const hits = await this.repo.lookup(lookup, this.access.tenantOf(run), [...new Set(keys)]);
      for (const [code, hit] of hits) labels.set(hit.id, { label: hit.label, code });
    }
    const handler = isImportTargetKey(table.target_key) ? this.registry.get(table.target_key) : undefined;
    const fields = columns.map((c) => c.field).filter((f): f is string => !!f);
    if (handler && fields.length) {
      try {
        const snapshot = await (
          handler as unknown as {
            snapshotBefore(ids: number[], fields: string[], ctx: ApplyCtx): Promise<Record<number, Record<string, unknown>>>;
          }
        ).snapshotBefore(
          updates.map((r) => r.existing_id as number),
          fields,
          this.readCtx(run),
        );
        for (const [id, values] of Object.entries(snapshot ?? {})) before.set(Number(id), record(values));
      } catch (err) {
        this.logger.debug(`before of ${table.target_key} not available: ${(err as Error)?.message}`);
      }
    }
    return { labels, before, existing };
  }

  /** Label and changes of the records the rows of the page repeat, as they are now. */
  private async existingOf(
    run: StagingRunRecord,
    table: StagingTableRecord,
    rows: StagingRowRecord[],
  ): Promise<Map<number, ImportExistingDetail>> {
    const hooks = this.existingHooks(table);
    const matched = rows.flatMap((row) =>
      row.matched_by && row.existing_id !== null
        ? [{ id: Number(row.id), existing_id: row.existing_id, matched_by: row.matched_by, data: record(row.data) }]
        : [],
    );
    if (!hooks || matched.length === 0) return new Map();
    try {
      return await hooks.describeExisting(matched, this.readCtx(run));
    } catch (err) {
      // The row still says what it repeats; only the comparison is missing.
      this.logger.warn(`existing records of ${table.target_key} not available: ${(err as Error)?.message}`);
      return new Map();
    }
  }

  /**
   * Read-only context for `snapshotBefore` outside the load: the store-scoped
   * client as `tx` and the run's tenant explicit (adapters such as employees
   * read `ctx.tx` and `ctx.snapshot.organization_id`).
   */
  private readCtx(run: StagingRunRecord): ApplyCtx {
    return importReadCtx(this.prisma, run, this.access.context());
  }

  private rowView(
    row: StagingRowRecord,
    table: StagingTableRecord,
    columns: StagingColumn[],
    matches: StagingRowMatches,
    readsBooks: boolean,
  ): StagingRowView {
    const layout = compileLayout(readLayoutOps(table.layout_ops));
    const raw = readRaw(row.raw);
    const readings = fieldReadings(this.fieldsOf(table));
    const values = layoutRow(row.row_ref, raw, layout, figureRefs(columns, readings)) ?? {};
    const written = writtenTexts(raw, layout);
    const stored = Array.isArray(row.errors) ? (row.errors as ImportMatchIssue[]) : [];
    const issues: ImportRowIssue[] = stored.map(({ match: _match, late: _late, ...issue }: ImportMatchIssue & { late?: unknown }) => withNewReference(booksIssueFor(taxIssueForReader(issue), readsBooks)));
    const data = record(row.data);
    const derivedFields = new Set(stored.filter((i) => i.code === IMPORT_EXISTING_CODES.derived).map((i) => i.field));
    // The doubts of the reading (AI page still cut, value not recovered, a
    // total that does not match, §7.2) live in `raw` because revalidation
    // rebuilds `errors`. `raw.doubt` alone: a row not checked yet.
    const doubts = row.excluded ? [] : (raw.doubts ?? (raw.doubt ? [{ column: null, ...raw.doubt }] : []));
    for (const { code, message } of doubts) {
      if (!issues.some((i) => i.code === code)) issues.push({ code, message, severity: 'warning' });
    }
    const prior = row.existing_id !== null ? matches.before.get(row.existing_id) : undefined;
    const reactivated = record(raw.before);
    const cells: StagingRowCell[] = columns.map((column) => {
      // As it will be loaded: a code that looks like a date shows the code.
      const read = cellForField(values[column.ref] ?? '', readings.get(column.field ?? ''), written[column.ref]);
      const derived = !read && !!column.field && derivedFields.has(column.field);
      const value = derived ? String(data[column.field as string] ?? '') : read;
      const error = column.field ? issues.find((i) => i.field === column.field && i.severity === 'error') : undefined;
      const doubt = doubts.find((d) => d.column === column.ref);
      const was = column.field && prior ? prior[column.field] : undefined;
      return {
        column: column.ref,
        value,
        ...(derived ? { derived: true as const } : {}),
        ...(was !== undefined && was !== null && String(was) !== value ? { before: String(was) } : {}),
        ...(error ? { error: { code: error.code, message: error.message } } : {}),
        ...(doubt ? { confidence: 'low' as const, doubt: { code: doubt.code, message: doubt.message } } : {}),
      };
    });
    const detail = matches.existing.get(Number(row.id));
    // What the load compares with, not what the record says while it is read.
    const shown = isChosenRow({ action: row.action as ImportRowAction, matched_by: row.matched_by }) ? shownChanges(raw) : null;
    const match = row.matched_by
      ? {
          ...(stored.find((i) => i.match)?.match ?? { by: row.matched_by as StagingExistingMatch['by'] }),
          ...(row.existing_id !== null ? { existing_id: row.existing_id } : {}),
          ...(detail ? { label: detail.label } : {}),
        }
      : row.existing_id !== null
        ? {
            id: row.existing_id,
            ...(matches.labels.get(row.existing_id) ?? {}),
          }
        : undefined;
    return {
      row_ref: row.row_ref,
      row_number: row.row_number,
      row_version: row.row_version,
      action: row.action as ImportRowAction,
      status: (row.excluded ? 'excluded' : row.status) as ImportRowStatus,
      excluded: row.excluded,
      edited: row.edited,
      cells,
      issues,
      ...(Object.keys(reactivated).length ? { before: reactivated } : {}),
      ...(match ? { match } : {}),
      ...(row.matched_by
        ? {
            existing_choice: isImportExistingChoice(row.existing_choice) ? row.existing_choice : 'keep',
            existing_choices: choicesFor(row),
          }
        : {}),
      // A key taken from another cell is not something the file says.
      ...(shown ? { changes: shownFieldChanges(shown) } : detail ? { changes: detail.changes.filter((change) => !derivedFields.has(change.field)) } : {}),
    };
  }
}
