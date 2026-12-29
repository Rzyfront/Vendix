import type {
  CascadeRunInput,
  CascadeRunResult,
} from '../classify/cascade/cascade.types';
import type {
  StagingDecisionDraft,
  StagingDecisionRecord,
} from '../staging/import-staging-decisions.service';
import type {
  StagingCapacityOutcome,
  StagingExtractedRow,
  StagingTableInput,
} from '../staging/import-staging-writer.service';
import type { StagingRunRecord, StagingTableRecord } from '../staging/staging.types';

/**
 * What stages 3–7 of the analysis (§3.1) use from the rest of the importer.
 *
 * `analysis/` never imports the target registry, the adapters nor the load
 * (guardrail of `architecture.spec.ts`), and the cascade and the staging
 * services read the registry. So the lane depends on these tokens and
 * `ImportsModule` binds them with `useExisting` to the real services: same
 * instances, no wrapper.
 */

/** Cascade and its persistence → `ImportCascadeService`. */
export abstract class ImportCascadePort {
  abstract run(
    input: CascadeRunInput,
  ): Promise<CascadeRunResult & { table_ids: Map<string, bigint> }>;
}

/** Idempotent staging writes → `ImportStagingWriterService`. */
export abstract class ImportStagingWriterPort {
  abstract reserveCapacity(run: StagingRunRecord, newRows: number): Promise<StagingCapacityOutcome>;
  abstract ensureTable(run: StagingRunRecord, table: StagingTableInput): Promise<bigint | null>;
  abstract resumeFrom(run: StagingRunRecord, tableId: bigint): Promise<number>;
  abstract writeRows(
    run: StagingRunRecord,
    table: Pick<StagingTableRecord, 'id' | 'source_id' | 'table_key'>,
    rows: readonly StagingExtractedRow[],
  ): Promise<number>;
  /** `checkpoint` runs between pages and throws once the run was cancelled or timed out. */
  abstract prepareTable(
    run: StagingRunRecord,
    tableId: bigint,
    checkpoint?: () => Promise<void>,
    /** {@link documentTables} read before the change: they are validated too. */
    regrouped?: readonly bigint[],
  ): Promise<void>;
  /** Several tables that got their module together (u4-09): what depends on them, once. */
  abstract prepareTables(run: StagingRunRecord, tableIds: readonly bigint[], checkpoint?: () => Promise<void>): Promise<void>;
  /** Tables that share a document with any of `tableIds` (u4-07): read before these leave the run. */
  abstract documentTables(run: StagingRunRecord, tableIds: readonly bigint[]): Promise<bigint[]>;
  /** Once per file with tables of a document, after the last one was prepared. */
  abstract checkDocuments(run: StagingRunRecord, sourceId?: number, checkpoint?: () => Promise<void>): Promise<void>;
  /** «¿A qué módulo va esta tabla?»; without `options`, every module that is on, the one it has, or leaving it out. */
  abstract askTarget(
    run: StagingRunRecord,
    tableId: bigint,
    options?: { value: string; label: string }[],
    again?: boolean,
  ): Promise<void>;
  /** One «¿A qué módulo va?» per group of pages with neither a module nor a question; `skip`: tables still being read (by default, the ones of the pages waiting for the AI). */
  abstract askUndecided(run: StagingRunRecord, skip?: ReadonlySet<bigint>): Promise<void>;
  /** Checks and recounts what the AI read; `true` when a `row_limit` card took the run to review. */
  abstract closeAiRead(run: StagingRunRecord): Promise<boolean>;
  abstract reconcileCorrectedTable(
    run: StagingRunRecord,
    oldTableId: bigint,
    newTableId: bigint,
    checkpoint?: () => Promise<void>,
  ): Promise<number>;
}

/** Check of an upload that went straight to S3 (> 5 MB, §11.2) → `ImportIngestService`. */
export abstract class ImportStoredSourcePort {
  /**
   * Throws `VendixHttpException` when the file did not arrive or is not the
   * announced one; any other error is S3 not answering.
   */
  abstract verifyStoredSource(
    target: { organization_id: number; store_id: number; public_id: string },
    input: { s3_key: string; sha256: string; size_bytes?: number },
  ): Promise<{ s3_version_id: string | null }>;
}

/** Alert to the platform team → `PlatformAlertService`. Never throws; ids and figures, never a value of the file. */
export abstract class ImportAnalysisAlertPort {
  abstract capture(event: {
    source: 'job';
    process: string;
    errorType: string;
    severity: 'critical';
    title: string;
    message: string;
    details: Record<string, unknown>;
    storeId: number;
    organizationId: number;
    groupKey: string;
    context: { module: string; action: string; origin: string };
  }): void;
}

/** Decision cards of the run → `ImportStagingDecisionsService`. */
export abstract class ImportDecisionCardsPort {
  abstract blockingOpen(runId: number): Promise<number>;
  abstract ensure(run: StagingRunRecord, draft: StagingDecisionDraft): Promise<StagingDecisionRecord>;
  abstract obsoleteTable(runId: number, tableId: bigint): Promise<void>;
  /** The ones of `tableIds` with a live card of a kind. */
  abstract asked(runId: number, tableIds: readonly bigint[], kind: StagingDecisionDraft['kind']): Promise<Set<bigint>>;
}
