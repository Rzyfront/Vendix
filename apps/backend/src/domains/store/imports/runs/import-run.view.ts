import {
  IMPORT_FORMAT_CLASSES,
  isImportMovementKind,
  isImportRunStatus,
  isImportTargetKey,
  type ImportFormatClass,
  type ImportRunContext,
  type ImportRunOrigin,
  type ImportRunStatus,
  type ImportRunView,
  type ImportSourceView,
  type StageProgress,
} from '../contracts/imports-contract';

/** `import_runs.origin` as it is stored; the full view tells `importer` or `vex`. */
export type ImportRunStoredOrigin = Exclude<ImportRunOrigin, 'importer'> | 'ui' | 'api';

/** File of {@link ImportRunCreatedView}. */
export interface ImportRunCreatedSource extends Pick<ImportSourceView, 'file_name'> {
  source_id: string;
  size_bytes: number;
  format: ImportSourceView['format'] | null;
  sha256: string | null;
  deleted: boolean;
}

/**
 * What creating or cancelling a run answers: the run before any file is read.
 * `GET store/imports/:public_id` serves the whole `ImportRunView`.
 */
export interface ImportRunCreatedView extends Pick<ImportRunView, 'public_id' | 'status' | 'revision' | 'undo_until'> {
  origin: ImportRunStoredOrigin;
  context: ImportRunContext | null;
  stage_progress: StageProgress[];
  sources: ImportRunCreatedSource[];
  tables: unknown[];
  pending_decisions: number;
  ai_usage: { classifier_calls: number; llm_tokens: number; units_charged: number };
  queue_position: number | null;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
}

/** Row of `import_runs` as this module reads it (numeric ids stay inside). */
export interface ImportRunRow {
  id: number;
  public_id: string;
  store_id: number;
  organization_id: number;
  user_id: number;
  origin: string;
  context: unknown;
  status: string;
  /** Reason of a `needs_input` (§3.5); `null` otherwise. */
  needs_input_reason?: string | null;
  /** Not null = the run already wrote (a `partial` continuation, §13.2). */
  completed_at?: Date | null;
  /** «Dividir en 2» (§12.1): group and part of the run; `null` when it is whole. */
  split_group_id?: string | null;
  split_part?: number | null;
  revision: number;
  stage_progress: unknown;
  ai_usage: unknown;
  expires_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** Row of `import_sources` as the view reads it. */
export interface ImportSourceRow {
  id: number;
  sha256: string;
  file_name: string;
  size_bytes: bigint | number;
  format_class: string | null;
  deleted_at: Date | null;
}

const ORIGINS: readonly ImportRunStoredOrigin[] = ['ui', 'vex', 'api'];

export const toImportRunStatus = (value: string): ImportRunStatus => {
  if (!isImportRunStatus(value)) {
    // A status outside the contract is a data defect, never a silent default.
    throw new Error(`import_runs.status fuera del contrato: ${value}`);
  }
  return value;
};

export const toImportRunContext = (value: unknown): ImportRunContext | null => {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (!isImportTargetKey(raw.module)) return null;
  return isImportMovementKind(raw.movement)
    ? { module: raw.module, movement: raw.movement }
    : { module: raw.module };
};

const toAiUsage = (value: unknown): ImportRunCreatedView['ai_usage'] => {
  const raw = (value && typeof value === 'object' ? value : {}) as Record<
    string,
    unknown
  >;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    classifier_calls: n(raw.classifier_calls),
    llm_tokens: n(raw.llm_tokens),
    units_charged: n(raw.units_charged),
  };
};

const toFormat = (value: string | null): ImportFormatClass | null =>
  value && (IMPORT_FORMAT_CLASSES as readonly string[]).includes(value)
    ? (value as ImportFormatClass)
    : null;

/**
 * `source_id` is the file's sha256: it is already the last segment of the
 * S3 key (`importSourceS3Key`) and, unlike the numeric row id, not enumerable.
 */
export const toImportSourceView = (row: ImportSourceRow): ImportRunCreatedSource => ({
  source_id: row.sha256,
  file_name: row.file_name,
  size_bytes: Number(row.size_bytes),
  format: toFormat(row.format_class),
  sha256: row.sha256,
  deleted: row.deleted_at != null,
});

/**
 * Public view of a run (`GET store/imports/:public_id`, polling fallback of
 * SSE). Only `public_id` identifies it: no numeric run, store, organization or
 * user id leaves the backend. Tables, decisions, queue position and the undo
 * window are filled by the units that own them (f1-07, f1-09, f0-13, f1-19).
 */
export const toImportRunView = (
  run: ImportRunRow,
  sources: ImportSourceRow[] = [],
): ImportRunCreatedView => ({
  public_id: run.public_id,
  status: toImportRunStatus(run.status),
  revision: run.revision,
  origin: (ORIGINS as readonly string[]).includes(run.origin)
    ? (run.origin as ImportRunStoredOrigin)
    : 'ui',
  context: toImportRunContext(run.context),
  stage_progress: Array.isArray(run.stage_progress)
    ? (run.stage_progress as StageProgress[])
    : [],
  sources: sources.map(toImportSourceView),
  tables: [],
  pending_decisions: 0,
  ai_usage: toAiUsage(run.ai_usage),
  queue_position: null,
  created_at: run.created_at.toISOString(),
  updated_at: run.updated_at.toISOString(),
  expires_at: run.expires_at ? run.expires_at.toISOString() : null,
  undo_until: null,
});
