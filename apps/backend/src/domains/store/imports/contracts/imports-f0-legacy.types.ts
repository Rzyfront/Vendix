/**
 * F0 shapes still served by the F0 runs endpoint and progress publisher.
 *
 * Backend-only bridge created by u0-03 when the shared contract moved to v2
 * (§3.5): the v2 `ImportRunView` / `ImportSourceView` / `ImportProgressEvent`
 * need columns that only exist after the u1-01 migration (number, counters,
 * ai_consent, needs_input_reason…). Until u2-09 (view + SSE v2) rewrites
 * `runs/import-run.view.ts` and `progress/import-progress.publisher.ts`, they
 * keep returning these F0 shapes.
 *
 * It also keeps the F0 handler shape (`ImportTargetHandlerF0`, with its
 * `ImportRunItemF0` / `RevertOutcomeF0`) for the adapters registered at boot
 * (`adapters/bulk-import-target.adapter.ts` and the party adapters): they
 * coexist with the legacy importers (D4) and are ported to the v2 handler by
 * u0-01 (base adapter) and u3-04 (party adapters), which then drop
 * `ImportTargetRegistry.registerF0` and these handler types.
 *
 * Delete each part with the unit that ports its consumers; nothing else may
 * import it.
 */
import type { BulkImportEntityHandler } from '../../bulk-import/bulk-import.types';
import type { ImportValidateScope } from './import-target-handler.types';
import type {
  FieldSpec,
  ImportFormatClass,
  ImportLookupEntity,
  ImportProvisioningReceipt,
  ImportRowValidation,
  ImportRowCounts,
  ImportRunContext,
  ImportRunStatus,
  ImportStageKey,
  ImportStagingRow,
  ImportTargetKey,
  MovementKind,
  RelationSpec,
  RevertBlockReason,
  StageProgress,
} from './imports-contract';

export type ImportRunOriginF0 = 'ui' | 'vex' | 'api';

export interface ImportSourceViewF0 {
  source_id: string;
  file_name: string;
  size_bytes: number;
  format: ImportFormatClass | null;
  sha256: string | null;
  deleted: boolean;
}

export interface ImportAiUsageF0 {
  classifier_calls: number;
  llm_tokens: number;
  units_charged: number;
}

export interface ImportRunViewF0 {
  public_id: string;
  status: ImportRunStatus;
  revision: number;
  origin: ImportRunOriginF0;
  context: ImportRunContext | null;
  stage_progress: StageProgress[];
  sources: ImportSourceViewF0[];
  tables: unknown[];
  pending_decisions: number;
  ai_usage: ImportAiUsageF0;
  queue_position: number | null;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
  undo_until: string | null;
}

export interface ImportProgressEventF0 {
  type: 'import.progress';
  public_id: string;
  status: ImportRunStatus;
  stage: ImportStageKey;
  percent: number;
  counts: ImportRowCounts;
  target?: ImportTargetKey;
  eta_seconds?: number | null;
  slow?: boolean;
}

// ─── F0 handler (until u0-01 / u3-04 port the adapters) ─────────────────────

/** F0 `import_run_items` row as the F0 adapters read it. */
export interface ImportRunItemF0 {
  id?: number;
  run_id: number;
  store_id: number;
  entity: ImportTargetKey | ImportLookupEntity;
  entity_id: number;
  action: 'created' | 'updated' | 'stock_moved' | 'posted' | 'provisioned';
  /** Only for `updated`: the changed fields before the import. */
  before: Record<string, unknown> | null;
  after_hash: string | null;
  /** Only for `provisioned`. */
  receipt: ImportProvisioningReceipt | null;
  reverted_at: string | null;
}

/** F0 per-item undo outcome. */
export interface RevertOutcomeF0 {
  status: 'reverted' | 'skipped' | 'blocked' | 'failed';
  reason?: RevertBlockReason;
  /** Spanish explanation for the history screen. */
  message?: string;
  /** Compensating record created instead of deleting (stock, accounting). */
  compensation?: { entity: string; entity_id: number };
}

/**
 * F0 importable module: extends the legacy Vex handler (single
 * `requiredPermission` string for every movement) and undoes one item at a
 * time. Registered only through `ImportTargetRegistry.registerF0`.
 */
export interface ImportTargetHandlerF0 extends Omit<
  BulkImportEntityHandler,
  'entity'
> {
  readonly key: ImportTargetKey;
  readonly entity: ImportTargetKey;
  readonly movements: readonly MovementKind[];
  readonly fields: readonly FieldSpec[];
  readonly relations: readonly RelationSpec[];
  readonly dependsOn: readonly ImportTargetKey[];
  readonly matchKeys: readonly (readonly string[])[];
  validateRows(
    rows: ImportStagingRow[],
    scope: ImportValidateScope,
  ): Promise<ImportRowValidation[]>;
  snapshotBefore(
    ids: number[],
    fields: string[],
  ): Promise<Record<number, Record<string, unknown>>>;
  computeAfterHashes(
    ids: number[],
    fields: string[],
  ): Promise<Record<number, string>>;
  revert(item: ImportRunItemF0): Promise<RevertOutcomeF0>;
}
