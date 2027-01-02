import { createHash } from 'node:crypto';
import type {
  Decider,
  ImportDecisionKind,
  ImportDecisionOption,
  ImportRowAction,
  ImportRowIssue,
  ImportRowStatus,
  MovementKind,
  NeedsInputReason,
} from '../contracts/imports-contract';
import type { ImportExistingChoice } from '../contracts/import-decisions';
import type { ImportShownChanges } from '../match/import-existing-choice';

/**
 * Internal shapes of the staging unit (odd/tasks/importador-universal.md §4.6,
 * §7.6, u2-04). Only ids, field keys, column indexes, opaque `row_ref`s and
 * literal separators live in `layout_ops` / `column_map` (§4.2 rule 3).
 */

// ─── Targets that decide their table as a whole ─────────────────────────────

/** Shared by the calls of one validation of a table: what a target worked out once for all its pages. */
export interface ImportValidationPass {
  pass?: Map<string, unknown>;
}

// ─── Cards of a target ──────────────────────────────────────────────────────

/** A card a target opens about its own table (§6.2: the PUC). */
export interface ImportTargetCard {
  kind: ImportDecisionKind;
  impact: 'low' | 'high';
  /** Headline: «Se crearán 3 cuentas intermedias: 1105 Caja…». */
  message: string;
  options: ImportDecisionOption[];
  details: Record<string, unknown>;
  /** What the question is about: when it changes, the answer given before no longer holds. */
  subject?: string;
  /** What tells apart several cards of one kind (`account:1435`, §6.4); only for {@link importDecisionKey}. */
  column?: string;
}

/** `import_decisions.column` of how the products of a table are sold (u5-55), of kind `format`: it is of the whole table and not of one column. */
export const MEASURE_CARD = 'measure';
/** `column` of the cards that ask which service of Vendix a name of the file is (`service:corte`, u6-11): never the ref of a column. */
export const BOOKING_SERVICE_CARD = 'service:';
/** `column` of the card that asks which one loads when the batches of a file do not add up to its stock (u6-08): the total of a document has none. */
export const BATCHES_CARD = 'batches';

/**
 * Key of an answer among the ones of a table: its kind. `opening_double_count`
 * and `opening_includes_advances` ask one card per account, and
 * `opening_includes_subledgers` one for the stock, the receivables and the
 * payables: there it carries which (§6.4, §18.6.1). So does the `relation` card
 * of a booking, one per service the store does not have by that name (u6-11).
 * Next to the `location` card of a table, `location:new` asks whether to create
 * the warehouses it names (u6-07), and next to the total of a document,
 * `document_total:batches` compares the batches with the stock (u6-08).
 */
const COLUMN_KINDS: readonly string[] = ['opening_double_count', 'opening_includes_advances', 'opening_includes_subledgers', 'location'];
export const importDecisionKey = (kind: string, column?: string | null): string =>
  // How the products are sold (u5-55) is of the table; the rest of `format`, of a column.
  column &&
  (COLUMN_KINDS.includes(kind) ||
    (kind === 'format' && column === MEASURE_CARD) ||
    (kind === 'document_total' && column === BATCHES_CARD) ||
    (kind === 'relation' && column.startsWith(BOOKING_SERVICE_CARD)))
    ? `${kind}:${column}`
    : kind;

/**
 * §18.6.1: one card per account for the whole run (`table_id = null`). Here and
 * not in its adapter, which reads the staging: the staging needs it while it
 * loads, and a cycle would leave it `undefined` without an error.
 */
export const ADVANCES_KIND = 'opening_includes_advances' satisfies ImportDecisionKind;

/** Whether an answer to it asks to type CARGAR: the books have less than what it declares. */
export const isTypedAdvancesChoice = (value: string, details: unknown): boolean => {
  const missing = (details as { missing?: Record<string, unknown> } | null | undefined)?.missing;
  return Number(missing?.[value] ?? 0) > 0;
};

/** Notices a target gives about its own table (`ImportTableNotice.key`), worked out with every validation. */
export const IMPORT_TARGET_NOTICES = {
  /** «Débitos $X · Créditos $Y · Diferencia $Z» of an opening balance (§6.3). */
  openingTotals: 'imports.notice.opening_totals',
  /** The line «Cuadre de apertura» the person accepted (D16). */
  openingPlug: 'imports.notice.opening_plug',
  /** «Cargar 1.204 asientos cuadrados y descargar los 3 descuadrados» (§6.5). */
  journalEntries: 'imports.notice.journal_entries',
  /** «Esta contabilidad es de la organización: afecta a 4 tiendas» (§5.5, §6.6). */
  organizationAccounting: 'imports.notice.organization_accounting',
  /** Initial stock an import took out and could not bring back (§6.5.1 point 1.3). */
  initialStockWaiting: 'imports.notice.initial_stock_waiting',
  /** Inventory that a sheet did not bring and its import took out (PERLA-U311 Q2). */
  initialStockMissing: 'imports.notice.initial_stock_missing',
  /** Initial loads whose entry is not in the inventory account (PERLA-U311 Q3). */
  initialStockElsewhere: 'imports.notice.initial_stock_elsewhere',
  /** Entries that move inventory in accounts the initial stock does not use (PERLA-U311 N3). */
  inventoryOtherAccounts: 'imports.notice.inventory_other_accounts',
  /** Using a wallet books nothing in this store: the opening advances would stay open (PERLA-O6 e.9). */
  walletFlowOff: 'imports.notice.wallet_flow_off',
  /** Nobody hears of the bookings today, the usual reminders go out later, and what the file brings paid in advance (u6-11). */
  bookings: 'imports.notice.bookings',
  /** The payments and the delivery of a layaway plan book nothing in this store (PERLA-O6 e.9). */
  layawayFlowOff: 'imports.notice.layaway_flow_off',
} as const;
const TARGET_NOTICE_KEYS: ReadonlySet<unknown> = new Set(Object.values(IMPORT_TARGET_NOTICES));
export const isTargetNotice = (notice: unknown): boolean => TARGET_NOTICE_KEYS.has((notice as { key?: unknown } | null)?.key);

/** Warning of a row of Productos whose category or brand does not exist: the load creates it. */
export const IMPORT_NEW_REFERENCE = 'will_create_reference';
/** That notice with the name apart from its words: the screen does not read them. */
export interface ImportNewReferenceIssue extends ImportRowIssue {
  reference: string;
}
/** The notices a review left before they said it apart («Se creará la marca «Prueba».») get it when they are read. */
export function withNewReference<T extends ImportRowIssue>(issue: T): T {
  if (issue.code !== IMPORT_NEW_REFERENCE || (issue as Partial<ImportNewReferenceIssue>).reference) return issue;
  const reference = /^Se creará la (?:categoría|marca) «(.+)»\.$/.exec(issue.message)?.[1];
  return reference ? { ...issue, reference } : issue;
}

// ─── import_staging_rows.raw ────────────────────────────────────────────────

/**
 * `import_staging_rows.raw`: the row as it was extracted (`cells`, never
 * rewritten) plus the person's cell edits keyed by column ref («restaurar
 * celda» = drop the edit). `before` holds the values a reactivation replaces
 * («Se reactivará», §9.4). `layout_dropped` marks a row removed by a layout
 * op (`header_row` / `drop_rows`), so it comes back when the op is removed.
 */
/** Why an extractor doubts a row (AI page still cut, value not recovered). */
export interface StagingRowDoubt {
  code: string;
  message: string;
}

export interface StagingRaw {
  cells: string[];
  /**
   * What the file says in the cells whose `cells` text is a reading of it
   * («3/4/90» kept as `1990-04-03`), by column index. That reading depends on
   * the WHOLE column, so one more row can change it: rows of two versions of a
   * file are compared by this text, and a decimal separator applies to it.
   */
  file?: Record<string, string>;
  /**
   * Column indexes whose cell is a number of the file, not a text: the decimal
   * separator the person chooses is for the texts of the column, never for it.
   */
  native?: string[];
  /** Column indexes of a count the file has merged over this row and others: only the first one has it. */
  merged?: string[];
  /** Row added by hand that came from the replaced version of the file: its `row_ref` there. */
  added_from?: string;
  /** Row of {@link isAdvancesTable}: `row_ref` of the booking that brought the money. */
  booking?: string;
  /** Row of {@link isAdvancesTable}: the customer its booking found; the balance is theirs. */
  customer?: AdvanceCustomer | null;
  /** Row of a booking that does not enter now: what the person had decided about its advance. */
  advance?: KeptAdvance;
  edits?: Record<string, string>;
  before?: Record<string, unknown>;
  /** What the preview showed that a chosen row changes; the load compares it. */
  shown?: ImportShownChanges;
  /** Record the person chose to change (`choiceRecordOf`): the choice is not for another one. */
  chosen_for?: string;
  layout_dropped?: boolean;
  /** Set by the extractor; survives revalidation (only `errors` is rebuilt). */
  doubt?: StagingRowDoubt;
  /** Cells (by index of `cells`) the model said it could not read clearly. */
  uncertain?: number[];
  /** Cells (by index of `cells`) with a value that could not be put back (`doubt`). */
  unrecovered?: number[];
  /**
   * Every doubt of the row as it is now, by column ref (`null` = the whole
   * row): written by the check of the document after each change (u4-03).
   */
  doubts?: { column: string | null; code: string; message: string }[];
}

// ─── import_tables.column_map ───────────────────────────────────────────────

/**
 * One column of `import_tables.column_map` (u2-02 writes the same shape):
 * `column_index` addresses the table after its structural layout ops; the
 * extra parts of a `split` carry `column_index: null`, `split_of` and
 * `split_part` (1 for the second part, as u2-02's `split_of`).
 */
export interface StagingColumnMapEntry {
  column_index: number | null;
  split_of?: number;
  split_part?: number;
  header?: string | null;
  field: string | null;
  confidence?: number | null;
  decided_by: Decider | string;
  /** `column_movement` (§5.3.2 b): quantity column inside Products. */
  movement?: MovementKind;
  /** Manual relation of this column (§7.6): target and its key field. */
  relation?: { to_target: string; to_field: string };
}

// ─── import_tables.layout_ops (§7.6, §7.7) ──────────────────────────────────

export type LayoutSeparator = ';' | '|' | '\t' | '  ' | { text: string };

export type StagingLayoutOp =
  | {
      op: 'split';
      col: number;
      separator: LayoutSeparator;
      /** Parts the widest row produced (computed by the server). */
      parts?: number;
      suggested_by?: string;
    }
  | {
      op: 'parse';
      col: number;
      date_order?: 'dmy' | 'mdy' | 'ymd';
      decimal?: ',' | '.';
      unit?: string;
      suggested_by?: string;
    }
  | { op: 'header_row'; row_ref: string; suggested_by?: string }
  | { op: 'merge'; cols: [number, number]; suggested_by?: string }
  | { op: 'drop_rows'; row_refs: string[]; suggested_by?: string };

export type LayoutInvalidReason =
  | 'column_out_of_range'
  | 'not_contiguous'
  | 'unknown_row'
  | 'grid_table'
  | 'invalid_op';

export interface LayoutInvalidDetail {
  index: number;
  reason: LayoutInvalidReason;
}

// ─── Row and table rows as the services read them ───────────────────────────

export interface StagingRowRecord {
  id: bigint;
  run_id: number;
  store_id: number;
  table_id: bigint;
  row_ref: string;
  row_number: number;
  group_key: string | null;
  data: unknown;
  raw: unknown;
  match_key: string | null;
  action: string;
  status: string;
  existing_id: number | null;
  /** What it matched of the store (`match/import-existing.types.ts`); the row is then `skip`. */
  matched_by?: string | null;
  /** What the person does with it (`IMPORT_EXISTING_CHOICES`). */
  existing_choice?: string | null;
  errors: unknown;
  edited: boolean;
  excluded: boolean;
  row_version: number;
  extraction_confidence: unknown;
}

export interface StagingTableRecord {
  id: bigint;
  run_id: number;
  store_id: number;
  organization_id: number;
  source_id: number;
  table_key: string;
  locator: string | null;
  target_key: string | null;
  movement: string | null;
  source_system: string | null;
  column_map: unknown;
  decided_by: unknown;
  status: string;
  deferred_kind: string | null;
  unsupported_kind: string | null;
  is_payroll?: boolean;
  is_manual: boolean;
  layout: string | null;
  layout_ops: unknown;
  document_header: unknown;
  row_count: number;
  /** Written by the load (§4.6). */
  apply_order?: number | null;
  apply_cursor?: unknown;
  created_at?: Date;
}

/**
 * `import_tables.decided_by` key: whether the table is history (§18.3), as the
 * analysis or the last change of its header row read it. It survives a change
 * of module and a retry. Without it, the table is read when it is needed.
 */
export const STOCK_HISTORY_KEY = 'stock_history';
/** Why a table of history does not load, naming the header or the sheet that says it is. */
export function stockHistoryMessage(cause: { column?: string; sheet?: string } = {}): string {
  const said = cause.column
    ? `La columna «${cause.column}» muestra que esta tabla es un historial`
    : cause.sheet
      ? `El nombre «${cause.sheet}» indica que esta tabla es un historial`
      : 'Esta tabla es un historial';
  return `${said}: lo que ya pasó no se carga como productos, clientes ni existencias. Tu archivo queda guardado.`;
}

/** `import_runs.context` key: sources added since the last analysis (§3.1 etapa 0). */
export const IMPORT_PENDING_ANALYSIS_KEY = 'pending_analysis_sources';

/**
 * `import_runs.context` key: the sources the current «Analizar» covers (the
 * ones that were pending). Empty = analyze every source (first analysis).
 * The analysis pipeline reads it so only an added or corrected file is read.
 */
export const IMPORT_ANALYSIS_SOURCES_KEY = 'analysis_sources';

/** Sources of the run still waiting for «Analizar»: the run cannot be confirmed. */
export function importPendingAnalysis(run: Pick<StagingRunRecord, 'context'>): number[] {
  const context = run.context && typeof run.context === 'object' && !Array.isArray(run.context)
    ? (run.context as Record<string, unknown>)
    : {};
  const list = context[IMPORT_PENDING_ANALYSIS_KEY];
  return Array.isArray(list) ? list.filter((v): v is number => typeof v === 'number') : [];
}

export interface StagingRunRecord {
  id: number;
  public_id: string;
  store_id: number;
  organization_id: number;
  user_id: number;
  number: number;
  origin: string;
  context: unknown;
  status: string;
  needs_input_reason: string | null;
  revision: number;
  row_count: number | null;
  counters: unknown;
  ai_consent: unknown;
  ai_estimate: unknown;
  /** `import_runs.ai_usage`: «IA usada» of `counters.ai_tokens` (u2-09). */
  ai_usage?: unknown;
  expires_at: Date | null;
  confirmed_revision: number | null;
  confirmed_at?: Date | null;
  completed_at: Date | null;
  undo_until: Date | null;
  close_reason: string | null;
  failure_code: string | null;
  split_group_id: string | null;
  split_part: number | null;
  /** «Corregir ahora»: the run whose rows this one retries. */
  parent_run_id?: number | null;
  /** Count per table and total, written when the load ends (§18.1, u6-21). */
  tally?: unknown;
  stage_progress: unknown;
  /** Rows an assistant set aside when it confirmed (`ImportVexRowReservation`, u5-12a). */
  vex_row_reservation?: unknown;
  /** `{ sources: [{ source_id, code, message }] }` from the AI reader (u4-02). */
  error_detail?: unknown;
  created_at: Date;
  updated_at: Date;
}

/** One row update the validation writes back in a single statement. */
export interface StagingRowUpdate {
  id: bigint;
  data?: Record<string, unknown>;
  raw?: StagingRaw;
  match_key?: string | null;
  action?: ImportRowAction;
  status?: ImportRowStatus;
  existing_id?: number | null;
  matched_by?: string | null;
  existing_choice?: ImportExistingChoice;
  errors?: ImportRowIssue[];
  excluded?: boolean;
  /** `null` clears it: the row has no doubts. */
  extraction_confidence?: number | null;
}

/** Statuses (and reasons) in which the preview can be edited (§7.6). */
export const STAGING_EDITABLE_REASONS: readonly NeedsInputReason[] = [
  'decisions',
  'ai_consent',
  'ai_quota',
  'ai_unavailable',
];

/** `decided_by` key of a table replaced by a corrected file (§3.1 etapa 0): the preview hides it. */
export const STAGING_REPLACED_BY_KEY = 'replaced_by';

/** A table a corrected file replaced: gone from the preview and from every count. */
export function isStagingTableReplaced(table: { decided_by: unknown }): boolean {
  const d = table.decided_by;
  return !!d && typeof d === 'object' && !Array.isArray(d) && (d as Record<string, unknown>)[STAGING_REPLACED_BY_KEY] != null;
}

// ─── Advances of the bookings (u6-38) ───────────────────────────────────────

const ADVANCES_KEY_PREFIX = 'adv-';
/** Width of `import_tables.table_key`. */
const TABLE_KEY_MAX = 64;

/** `table_key` of the balances in favour a sheet of bookings brings; it survives «Reintentar» and «Dividir». */
export function advancesTableKey(sheet_key: string): string {
  const key = `${ADVANCES_KEY_PREFIX}${sheet_key}`;
  if (key.length <= TABLE_KEY_MAX) return key;
  return `${ADVANCES_KEY_PREFIX}${createHash('sha256').update(sheet_key).digest('hex').slice(0, 40)}`;
}

/** A table of balances the importer made from the advances of a sheet of bookings: it follows that sheet. */
export const isAdvancesTable = (table: { is_manual?: boolean | null; table_key: string }): boolean =>
  !!table.is_manual && table.table_key.startsWith(ADVANCES_KEY_PREFIX);

/** {@link isAdvancesTable} for Prisma: `NOT: ADVANCES_TABLE_WHERE` leaves them out. */
export const ADVANCES_TABLE_WHERE = { is_manual: true, table_key: { startsWith: ADVANCES_KEY_PREFIX } };

/** One balance of that table: the booking it comes from and its cells, in the order of its columns. */
export interface BookingAdvance {
  booking: string;
  row_number: number;
  cells: string[];
  /** `null`: who books is only a contact. */
  customer: AdvanceCustomer | null;
}

/**
 * Where what a booking brings paid goes: `table` = to the balances in favour
 * of this same import; `stuck` = it is there and cannot load yet; `left` =
 * there the person answered not to load it; `denied` = whoever loads may not
 * load them; `apart` = the person loads it later, because the target is off or
 * they left that table, or that row, out. The row of the booking says it with
 * the code `advance_<route>`.
 */
export type AdvanceRoute = 'table' | 'stuck' | 'left' | 'denied' | 'apart';

/** Whoever the booking resolved to; `id: null` = a row of the sheet of customers of this same import. */
export interface AdvanceCustomer {
  id: number | null;
  document: string | null;
  name: string;
}

export interface KeptAdvance {
  cells: string[];
  customer: AdvanceCustomer | null;
  edits: Record<string, string>;
  excluded: boolean;
}

/** `decided_by` key of a sheet of bookings: header its table of advances had when it was left without rows. */
export const ADVANCES_HEADER_KEY = 'advances_header';

/** Table statuses that never load nor count (§4.6). */
export const STAGING_IGNORED_TABLE_STATUSES: readonly string[] = [
  'skipped',
  'deferred',
  'unsupported',
];

/** Table statuses that keep a run from confirming (§7.6, §13.4). */
export const STAGING_UNCONFIRMABLE_TABLE_STATUSES: readonly string[] = [
  'pending_ai',
  'rereading',
];
