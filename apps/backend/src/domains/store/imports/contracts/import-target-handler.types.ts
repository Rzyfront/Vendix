/**
 * Backend-only contracts of the universal importer (odd/tasks/importador-universal.md
 * §2.2, §2.4, §7, §9). Types only: no logic, no DB. Shared vocabulary lives in
 * `imports-contract.ts` (byte-identical mirror of libs/shared-types).
 */
import type { BulkImportEntityHandler } from '../../bulk-import/bulk-import.types';
import type {
  FieldSpec,
  ImportFormatClass,
  ImportRowValidation,
  ImportRunItem,
  ImportStagingRow,
  ImportTargetKey,
  MovementKind,
  RawTable,
  RelationSpec,
  RevertOutcome,
} from './imports-contract';

/**
 * Data of a job in `import-analyze` and in `bulk-upload-jobs` (type `import`).
 * The worker runs `RequestContextService.runIsolated(snapshot, …)` — never
 * `run` — and, before each handler, re-checks `handler.requiredPermission`
 * against `permissions` (pattern: bulk-upload-jobs.processor.ts).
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
}

/**
 * An importable module. Extends the legacy Vex handler contract so the
 * existing writers are reused untouched (dryRun/applyPage), and adds what the
 * gateway needs: schema, relations, ordering, matching, per-row revalidation,
 * the `before` snapshot and undo.
 *
 * `entity` is widened from `BulkImportEntity` to `ImportTargetKey` (a
 * superset, pinned by the contract spec) so targets that never had a Vex
 * handler (e.g. `inventory_adjustments`) fit the same registry.
 */
export interface ImportTargetHandler extends Omit<
  BulkImportEntityHandler,
  'entity'
> {
  readonly key: ImportTargetKey;
  readonly entity: ImportTargetKey;
  /** Movements this target supports (§3.1). */
  readonly movements: readonly MovementKind[];
  /** Destination schema: types, required, synonyms, examples. */
  readonly fields: readonly FieldSpec[];
  /** References to other targets or lookup entities. */
  readonly relations: readonly RelationSpec[];
  /** Targets that must load first (topological order of the load). */
  readonly dependsOn: readonly ImportTargetKey[];
  /** Alternative keys that identify an existing record (e.g. [['sku'], ['barcode']]). */
  readonly matchKeys: readonly (readonly string[])[];

  /**
   * Revalidates an edited subset of staging rows, plus the sibling rows that
   * share an old or new match key, to recompute in-file duplicates (§4.2).
   * The output is not one entry per input: rows with `status: 'excluded'` get
   * no entry, and siblings may be added (or left out when there are too many
   * to recompute exactly; they keep their stored validation).
   */
  validateRows(
    rows: ImportStagingRow[],
    scope: ImportValidateScope,
  ): Promise<ImportRowValidation[]>;

  /** Reads the fields about to change, before `applyPage` (§9.1). */
  snapshotBefore(
    ids: number[],
    fields: string[],
  ): Promise<Record<number, Record<string, unknown>>>;

  /**
   * `after_hash` of each written record, computed after `applyPage` over the
   * same fields given to `snapshotBefore` (§9.1 regla 1). Lives in the
   * contract so `before` and the hash share columns and canonical form.
   */
  computeAfterHashes(
    ids: number[],
    fields: string[],
  ): Promise<Record<number, string>>;

  /** Undoes one affected record; never deletes stock or accounting (§9.2). */
  revert(item: ImportRunItem): Promise<RevertOutcome>;
}

/** One source handed to an extractor. Content comes as a buffer or an S3 key. */
export interface ExtractorInput {
  source_id: string;
  file_name: string;
  mime: string;
  format: ImportFormatClass;
  size_bytes: number;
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

/** A format reader: turns one source into raw tables (§2.4 punto 2). */
export interface Extractor {
  readonly key: string;
  readonly formats: readonly ImportFormatClass[];
  canHandle(file: ExtractorInput): boolean;
  extract(file: ExtractorInput, ctx: ExtractorContext): Promise<RawTable[]>;
}
