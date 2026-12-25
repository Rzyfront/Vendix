/**
 * Backend-only contracts of the universal importer, version 2
 * (odd/tasks/importador-universal.md §3.5, prevails over UNITS). Types only:
 * no logic, no DB access. The shared vocabulary lives in `imports-contract.ts`
 * (byte-identical mirror of libs/shared-types); permissions per movement come
 * from its `IMPORT_TARGET_PERMISSIONS` table (§5.5).
 */
import type { Prisma } from '@prisma/client';
import type {
  EffectKind,
  FieldSpec,
  ImportDecisionKind,
  ImportDecisionOption,
  ImportFormatClass,
  ImportRowValidation,
  ImportRunEffect,
  ImportRunItem,
  ImportStagingRow,
  ImportTargetKey,
  LaterActivity,
  MovementKind,
  RawTable,
  RawTableChunk,
  RelationSpec,
  RevertOutcome,
} from './imports-contract';

/**
 * Data of a job in the importer queues. The worker runs
 * `RequestContextService.runIsolated(snapshot, …)` — never `run` — and, before
 * each handler, re-checks `handler.requiredPermission[movement]` against
 * `permissions` (pattern: bulk-upload-jobs.processor.ts).
 */
export interface ImportJobSnapshot {
  run_id: number;
  public_id: string;
  store_id: number;
  organization_id: number;
  user_id: number;
  roles: string[];
  permissions: string[];
  /** Fixed per run: `importRunRequestId(public_id)`. */
  request_id: string;
}

export interface ImportValidateScope {
  table_id: string;
  /** Run of the subset; when set, rows of other runs are ignored. */
  run_id?: number;
  movement?: MovementKind;
  /**
   * Resolved decision cards of the table, by kind (e.g.
   * `{ duplicate: 'keep_first' }`). Absent kinds count as unresolved.
   */
  decisions?: Partial<Record<ImportDecisionKind, string>>;
  /**
   * What the handler read of the other tables of the run, kept by it while one
   * pass validates the pages of this table.
   */
  pass?: Map<string, unknown>;
}

/**
 * Context of a load write. The runner opens the transaction; the handler
 * never opens another one when `tx` exists (Prisma does not nest).
 * - `atomicity: 'page'`: one tx per page with the business write,
 *   `import_run_items` and `import_run_effects` inside.
 * - `atomicity: 'table'`: one tx per table, with `applyPage`, `snapshotBefore`
 *   and `captureAfter` in the same `tx`.
 */
export interface ApplyCtx {
  tx: Prisma.TransactionClient;
  snapshot: ImportJobSnapshot;
  run_public_id: string;
}

/** Context of an undo: Serializable transaction per item (§9.3). */
export interface RevertCtx {
  tx: Prisma.TransactionClient;
  revert_public_id: string;
  now: Date;
}

/** One side effect reported by `applyPage`; the runner persists it. */
export interface ApplyRowEffect {
  kind: EffectKind;
  ref_table: string;
  ref_id: number | null;
  qty?: string;
  amount?: string;
  location_id?: number;
  /** Only `cost_price_change`. */
  value_before?: string;
  value_after?: string;
}

/** Outcome of one staging row written by `applyPage`. */
export interface ApplyRowResult {
  row_id: bigint;
  status: 'created' | 'updated' | 'skipped' | 'error';
  entity_id?: number;
  effects?: ApplyRowEffect[];
  /** Provisioning receipt (employees, never a password). */
  receipt?: object;
  error?: { code: string; field?: string; message: string };
}

/**
 * A record a handler writes in its catalog phase ({@link
 * ImportTargetHandler.prepareReferences}); the runner persists it as an
 * `import_run_items` row of the run, like the items of a page.
 */
export interface PreparedRunItem {
  entity: string;
  entity_id: number;
  action: 'created' | 'updated';
  before: Record<string, unknown> | null;
  after: Record<string, unknown>;
  after_hash: string;
  /** Staging rows that use it. */
  row_ids: number[];
  group_key: string | null;
}

/**
 * A card a handler needs on a table ({@link
 * ImportTargetHandler.decisionCards}). `details`: counts and flags, never the
 * values of the file.
 */
export interface ImportDecisionAsk {
  kind: ImportDecisionKind;
  impact: 'low' | 'high';
  options: ImportDecisionOption[];
  details?: Record<string, unknown>;
}

/** Rows of a table that make one record (a product and its variants). */
export interface RowGroup {
  /** Row of the record itself: without it the others have no parent. */
  head_row_id: number;
  /** `row_ref` of the head row (§4.6). */
  group_key: string;
  row_ids: number[];
  /** `store_parent_id`: the parent is a record of the store, not the head row. */
  node?: { store_parent_id?: number | null };
}

/** A row a handler derives for another target (e.g. «Cantidad» → stock). */
export interface DerivedTargetRow {
  /** Source staging row: the runner keeps its `row_ref` and `group_key`. */
  row_id: number;
  row_ref: string;
  group_key: string;
  data: Record<string, unknown>;
}

/**
 * An importable module (§3.5). Wraps the writer the legacy path already uses
 * (C1): a new business rule goes into the writer and both paths get it.
 *
 * Registry rules (u0-03): a handler whose movement has no permission list, an
 * empty one, or a writing target without `revertPermission` is rejected at
 * boot (`importHandlerPermissionProblems`); `assertPermissions` DENIES when a
 * list is `undefined` or empty.
 */
export interface ImportTargetHandler {
  readonly key: ImportTargetKey;
  /** Subset of `IMPORT_TARGET_MOVEMENTS[key]`. */
  readonly movements: readonly MovementKind[];
  /** Destination schema: types, required, synonyms, examples. */
  readonly fields: readonly FieldSpec[];
  /** References to other targets or lookup entities. */
  readonly relations: readonly RelationSpec[];
  /** Targets that must load first (topological order of the load, §5.4). */
  readonly dependsOn: readonly ImportTargetKey[];
  /** Alternative keys that identify an existing record (e.g. [['sku'], ['barcode']]). */
  readonly matchKeys: readonly (readonly string[])[];
  /** «Cargar» column of §5.5, per movement (every permission of the list). */
  readonly requiredPermission: Readonly<
    Partial<Record<MovementKind, readonly string[]>>
  >;
  /**
   * «Deshacer» column of §5.5 (besides `store:imports:revert`); `null` only
   * for targets that write nothing (document lines, received XML).
   */
  readonly revertPermission: readonly string[] | null;
  /** `'table'` for chart of accounts, opening balances and journal entries (D9). */
  readonly atomicity: 'page' | 'table';
  /**
   * Most rows a page of this target may carry, when 100
   * (`IMPORT_LIMITS.applyPageSize`) do not fit in the page transaction. The
   * runner takes the lower of the two. A group is never split: one bigger
   * than the page travels alone.
   */
  readonly maxRowsPerPage?: number;
  /** Declared per target in §5.3.1. */
  readonly undo: 'exact' | 'best_effort';

  impact(movement: MovementKind): 'low' | 'high';

  /**
   * Required fields that «Datos del documento» supplies for this table, so
   * the preview does not ask for a column (`required_missing`, `can_confirm`).
   * Only for handlers that fold a document (header + lines) into one record
   * (e.g. a receipt → one expense); their `validateRows` must then enforce
   * those fields from the header. Absent = every required field needs a column.
   */
  headerCoveredFields?(table: { document_header: unknown; column_map: unknown }): readonly string[];

  /** Kinds {@link decisionCards} may ask for; the staging closes the ones it stops asking. */
  readonly decisionKinds?: readonly ImportDecisionKind[];

  /**
   * Cards the table needs before it loads (a supplier nobody knows, u4-07).
   * Asked after the projection and before `validateRows`; a card already
   * answered must still be returned while the question stands. A handler with
   * this hook decides the table as a whole: an edited row validates it all.
   */
  decisionCards?(scope: { table_id: string; run_id: number }): Promise<ImportDecisionAsk[]>;

  /**
   * Other tables of the run that make ONE record with this one (the pages of
   * an invoice): they are validated again when this one changes.
   */
  documentTables?(scope: { table_id: string; run_id: number }): Promise<string[]>;

  /**
   * Revalidates an edited subset of staging rows (pages of ≤ 500), plus the
   * sibling rows that share an old or new match key, to recompute in-file
   * duplicates. Rows with `status: 'excluded'` get no entry; siblings may be
   * added (or left out when there are too many to recompute exactly).
   */
  validateRows(
    rows: ImportStagingRow[],
    scope: ImportValidateScope,
  ): Promise<ImportRowValidation[]>;

  /**
   * Last pass over every validated row of the subset and its siblings, with
   * their data (e.g. group-level rules); the default changes nothing.
   */
  refineValidations?(
    validations: ImportRowValidation[],
    rows: ImportStagingRow[],
    scope: ImportValidateScope,
  ): Promise<ImportRowValidation[]>;

  /**
   * Groups the rows of a whole table form, for a target where several rows
   * make one record. The runner stores each `group_key` on its staging rows
   * before the first page, so a page always carries whole groups.
   */
  previewTree?(rows: ImportStagingRow[]): Promise<readonly RowGroup[]>;

  /**
   * Catalog phase of a page, for a target whose writer runs on its own
   * connection (`undo: 'best_effort'`, e.g. products): creates or reactivates
   * the references the page needs (categories, brands, a record an import
   * undo archived) and returns one item per record it wrote.
   *
   * Runner contract when present: call it with the page's rows in its OWN
   * transaction, persist the returned items in it, and COMMIT before
   * `applyPage` — the writer only sees committed rows, and a reference left
   * uncommitted in the page transaction makes the writer wait on it. The
   * handler checks it and fails those rows closed otherwise.
   */
  prepareReferences?(
    rows: ImportStagingRow[],
    ctx: ApplyCtx,
    decisions?: ImportValidateScope['decisions'],
  ): Promise<PreparedRunItem[]>;

  /**
   * The page runs in READ COMMITTED when the handler has `prepareReferences`
   * (it reads back what its writer committed through `ctx.tx`).
   */
  applyPage(rows: ImportStagingRow[], ctx: ApplyCtx): Promise<ApplyRowResult[]>;

  /**
   * Rows this page derives for the stock target (`inventory_adjustments`,
   * §5.4): the runner loads them right after the page, with that target's
   * handler, the same `group_key` and `source_module = imports:<run>`.
   */
  stockRows?(rows: ImportStagingRow[], results: ApplyRowResult[]): DerivedTargetRow[];

  /** Reads the fields about to change, inside `ctx.tx`, before `applyPage`. */
  snapshotBefore(
    ids: number[],
    fields: string[],
    ctx: ApplyCtx,
  ): Promise<Record<number, object>>;

  /** Same fields after `applyPage` (source of `after` and `after_hash`). */
  captureAfter(
    ids: number[],
    fields: string[],
    ctx: ApplyCtx,
  ): Promise<Record<number, object>>;

  /** Probe of later activity: never writes, never throws (§9.3). */
  laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]>;

  /** Undoes affected records; never deletes stock or accounting (§9.2). */
  revert(
    items: ImportRunItem[],
    effects: ImportRunEffect[],
    ctx: RevertCtx,
  ): Promise<RevertOutcome[]>;

  /**
   * Stores a run of organization scope writes to (u2-05 takes one lock set
   * per store); absent = the run's store only.
   */
  affectedStoreIds?(rows: ImportStagingRow[]): Promise<number[]>;
}

/** Source metadata an extractor decides on. */
export interface ImportSourceMeta {
  source_id: number;
  file_name: string;
  mime: string;
  format: ImportFormatClass;
  size_bytes: number;
}

/** One source handed to an extractor. Content comes as a buffer or an S3 key. */
export interface ExtractorInput extends ImportSourceMeta {
  buffer?: Buffer;
  s3_key?: string;
}

export interface ExtractorContext {
  store_id: number;
  /** Store locale used by the normalizer (numbers, dates). */
  locale: string;
  /** Quota key for AI extraction: `importQuotaKey(public_id)`. */
  quota_key?: string;
  signal?: AbortSignal;
}

/** A format reader, by chunks: never the whole table in memory. */
export interface Extractor {
  readonly key: string;
  canHandle(src: ImportSourceMeta): boolean;
  extract(input: ExtractorInput, ctx: ExtractorContext): AsyncIterable<RawTableChunk>;
}

/**
 * D10: one contract for every target. Batch by batch; when the pool cuts, the
 * remaining pages go to `import_sources.pages_pending` (§4.6).
 */
export interface DocumentReader {
  readonly key: string;
  readonly formats: readonly ('pdf_text' | 'pdf_scan' | 'image')[];
  read(
    input: ExtractorInput,
    hint: { target?: ImportTargetKey; fields?: FieldSpec[] },
    ctx: ExtractorContext,
  ): AsyncIterable<RawTable>;
}

/** Typed `choice` question of the classifier (K, §3.3). */
export interface TypedQuestion {
  id: string;
  kind: 'target' | 'movement' | 'column' | 'relation' | 'source_system' | 'format';
  column?: number;
  options: string[];
}

/** The ONLY thing sent to the external classifier (§3.4 rule 9). */
export interface ClassifierPayload {
  table_id: string;
  headers: string[];
  /** ≤ `CLASSIFIER_SAMPLE_ROWS` rows, already masked (u2-01). */
  sample: string[][];
  masked_columns: number[];
  questions: TypedQuestion[];
}
