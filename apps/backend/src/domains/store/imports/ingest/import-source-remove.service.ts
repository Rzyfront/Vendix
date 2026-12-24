import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { AuditService } from '@common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { S3Service } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  replacedSourceId,
  selectAnalysisSources,
  type FastLaneSourceRow,
} from '../analysis/analysis-sources';
import { ownsImportArchiveKey } from '../cleanup/import-archive-key';
import { purgeS3Versions } from '../cleanup/import-s3-purge';
import { importScopedQueryRaw, importScopedSql, importScopedTx } from '../common/import-tenant-sql';
import { IMPORT_ENABLED_SCOPE } from '../contracts/import-decisions';
import { IMPORT_BLOCKING_DECISION_KINDS, IMPORTS_S3_PREFIX } from '../contracts/imports-contract';
import { importLoadRowLimit, importRunRowLimit, type ImportRowLimit } from '../extract/tabular/tabular-limits';
import { stagingEditLease } from '../staging/import-run-access.service';
import {
  IMPORT_ANALYSIS_SOURCES_KEY,
  IMPORT_PENDING_ANALYSIS_KEY,
  STAGING_EDITABLE_REASONS,
  STAGING_IGNORED_TABLE_STATUSES,
  importPendingAnalysis,
  isStagingTableReplaced,
  type StagingRunRecord,
} from '../staging/staging.types';

/** A run holds up to 50.000 staging rows: more than the 5 s Prisma gives by default. */
const TX_OPTIONS = { maxWait: 5_000, timeout: 30_000 } as const;

/** Formats without columns: the AI lane reads them, never the staging of the fast one. */
const NOT_TABULAR: readonly string[] = ['pdf', 'image'];

const ONLY_FILE_TEXT = 'Es el único archivo de esta importación. Si no lo quieres cargar, descarta la importación.';
const ONLY_READABLE_TEXT =
  'Es el único archivo que pudimos leer. Agrega otro antes de quitarlo o, si no quieres cargar nada, descarta la importación.';
const EDIT_IN_FLIGHT_TEXT = 'Se está guardando otro cambio de esta importación; intenta de nuevo en un momento.';

interface SourceRow extends FastLaneSourceRow {
  sha256: string;
  archive_key: string | null;
}

const SOURCE_SELECT = {
  id: true,
  s3_key: true,
  sha256: true,
  file_name: true,
  mime: true,
  size_bytes: true,
  origin_ref: true,
  format_class: true,
  lane: true,
  row_count_estimate: true,
  pages_pending: true,
  archive_key: true,
} as const;

interface TableRow {
  id: bigint;
  source_id: number;
  status: string;
  row_count: number;
  is_manual: boolean;
  decided_by: unknown;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};

/** Files the last analysis could not read (`error_detail.sources`). */
function failedSourceIds(run: Pick<StagingRunRecord, 'error_detail'>): Set<number> {
  const list = record(run.error_detail).sources;
  return new Set((Array.isArray(list) ? list : []).map((f) => Number(record(f).source_id)));
}

/**
 * The files that count, as a partial analysis sees them (0 is no file): not
 * the ones a corrected version replaced; a correction that could not be read
 * replaces nothing.
 */
function liveSources(
  sources: readonly SourceRow[],
  pending: readonly number[],
  failed: ReadonlySet<number>,
): FastLaneSourceRow[] {
  const { selected, kept } = selectAnalysisSources(sources, [0, ...pending], new Set(), failed);
  return [...selected, ...kept];
}

/** Files can be removed where they can be added: before confirming, never while analyzing (§7.6). */
function admitsRemoval(run: Pick<StagingRunRecord, 'status' | 'needs_input_reason'>): boolean {
  return (
    run.status === 'uploaded' ||
    run.status === 'ready' ||
    (run.status === 'needs_input' && (STAGING_EDITABLE_REASONS as readonly string[]).includes(run.needs_input_reason ?? ''))
  );
}

/**
 * «Quitar archivo» (§14.4, §14.9, u6-27): takes one file out of an import
 * that has not been confirmed, with everything read from it.
 *
 * - One transaction under the lock of the run: rows, cards, tables and the
 *   file go, the `row_limit` notice goes unless what is left is still over, and the
 *   revision goes up. What is left without its rows in the preview (the
 *   analysis stopped at the cap, or its corrected version is the file that
 *   goes) waits for «Analizar», so the run cannot be confirmed without it.
 * - The working copy in `imports/` goes after the commit, only if no other
 *   file points at the same object. If S3 fails the file stays removed: the
 *   purge of the run's prefix deletes the copy when the import ends
 *   (`ImportSourceDisposalService`). `imports-archive/` is never touched.
 */
@Injectable()
export class ImportSourceRemoveService {
  private readonly logger = new Logger(ImportSourceRemoveService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    private readonly audit: AuditService,
  ) {}

  /**
   * `loaded` is the run its AUTHOR asked for (`ImportRunAccessService.authored`).
   * With `revision` the change only applies to that version of the preview.
   */
  async remove(loaded: StagingRunRecord, sourceId: number, revision?: number): Promise<{ revision: number }> {
    const store = { store_id: loaded.store_id };
    const done = await importScopedTx(
      this.prisma,
      store,
      async (tx, tenant) => {
        await importScopedQueryRaw(
          tx,
          importScopedSql`SELECT "id" FROM "import_runs" WHERE "id" = ${loaded.id} AND ${tenant} FOR UPDATE`,
        );
        const run = (await tx.import_runs.findFirst({ where: { id: loaded.id, ...store } })) as StagingRunRecord | null;
        if (!run) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
        const sources = (await tx.import_sources.findMany({
          where: { run_id: run.id, ...store },
          select: SOURCE_SELECT,
          orderBy: { id: 'asc' },
        })) as SourceRow[];
        const source = sources.find((s) => s.id === sourceId);
        if (!source) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND);
        this.assertRemovable(run, sources, revision);
        await this.assertSomethingReadable(tx, run, source, sources);

        const rest = await this.deleteSource(tx, run, source, sources);
        const next = await this.afterRemoval(tx, run, source, sources, rest);
        await tx.import_runs.updateMany({ where: { id: run.id, ...store }, data: { ...next, revision: run.revision + 1 } });
        return { source, revision: run.revision + 1 };
      },
      TX_OPTIONS,
    );
    const { archive_key } = done.source;
    if (archive_key && ownsImportArchiveKey(loaded, archive_key)) {
      // A confirmation that did not go through had already copied it, and
      // nothing here deletes from `imports-archive/`: say which one is left.
      this.logger.warn(`Import run ${loaded.public_id}: removed source ${sourceId} leaves its kept copy ${archive_key}`);
    }
    await this.deleteWorkingCopy(loaded, done.source);
    return { revision: done.revision };
  }

  private assertRemovable(run: StagingRunRecord, sources: readonly SourceRow[], revision?: number): void {
    if (!admitsRemoval(run)) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    if (revision !== undefined && revision !== run.revision) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_REVISION_CONFLICT, undefined, { revision: run.revision });
    }
    // An edit still writing its staging could write on what goes now.
    if (stagingEditLease(run)) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, EDIT_IN_FLIGHT_TEXT);
    if (sources.length < 2) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, ONLY_FILE_TEXT);
  }

  /**
   * The last file that could be read is, in effect, the only one: without it
   * the run would be «lista» with nothing to review nor to analyze. A table
   * written by hand on a file left does count.
   */
  private async assertSomethingReadable(
    tx: Prisma.TransactionClient,
    run: StagingRunRecord,
    source: SourceRow,
    sources: readonly SourceRow[],
  ): Promise<void> {
    const failed = failedSourceIds(run);
    if (failed.has(source.id)) return;
    const rest = sources.filter((s) => s.id !== source.id);
    if (rest.some((s) => !failed.has(s.id))) return;
    const manual = await tx.import_tables.count({
      where: { run_id: run.id, store_id: run.store_id, source_id: { in: rest.map((s) => s.id) }, is_manual: true },
    });
    if (manual === 0) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, ONLY_READABLE_TEXT);
  }

  /** Deletes the file and what was read from it; answers the files left. */
  private async deleteSource(
    tx: Prisma.TransactionClient,
    run: StagingRunRecord,
    source: SourceRow,
    sources: readonly SourceRow[],
  ): Promise<SourceRow[]> {
    const mine = { run_id: run.id, store_id: run.store_id };
    const tables = await tx.import_tables.findMany({ where: { ...mine, source_id: source.id }, select: { id: true } });
    await this.deleteTables(tx, run, tables.map((t) => t.id));

    // A file that corrected this one now corrects what this one corrected.
    const before = replacedSourceId(source);
    const origin_ref = before === null ? null : `replaces_source:${before}`;
    await tx.import_sources.updateMany({
      where: { ...mine, origin_ref: `replaces_source:${source.id}` },
      data: { origin_ref },
    });
    await tx.import_sources.deleteMany({ where: { ...mine, id: source.id } });
    return sources
      .filter((s) => s.id !== source.id)
      .map((s) => (replacedSourceId(s) === source.id ? { ...s, origin_ref } : s));
  }

  /** Children first: every foreign key of the staging is `Restrict`. */
  private async deleteTables(tx: Prisma.TransactionClient, run: StagingRunRecord, ids: bigint[]): Promise<void> {
    if (!ids.length) return;
    const mine = { run_id: run.id, store_id: run.store_id };
    await tx.import_staging_rows.deleteMany({ where: { ...mine, table_id: { in: ids } } });
    await tx.import_decisions.deleteMany({ where: { ...mine, table_id: { in: ids } } });
    await tx.import_tables.deleteMany({ where: { ...mine, id: { in: ids } } });
  }

  /** What the run is without the file: its notices, what waits for «Analizar» and its status. */
  private async afterRemoval(
    tx: Prisma.TransactionClient,
    run: StagingRunRecord,
    removed: SourceRow,
    sources: readonly SourceRow[],
    rest: readonly SourceRow[],
  ): Promise<Prisma.import_runsUncheckedUpdateManyInput> {
    // Not analyzed yet: nothing was read from any file.
    if (run.status === 'uploaded') return {};

    const detail = record(run.error_detail);
    const failures = (Array.isArray(detail.sources) ? detail.sources : []).filter(
      (f) => record(f).source_id !== removed.id,
    );
    const failed = failedSourceIds(run);

    const pending = importPendingAnalysis(run).filter((id) => id !== removed.id);
    const live = liveSources(rest, pending, failed);
    const unread = await this.unreadSources(tx, run, live, failed);
    const waiting = [...new Set([...pending, ...unread])];
    const context = record(run.context);
    context[IMPORT_PENDING_ANALYSIS_KEY] = waiting;
    if (Array.isArray(context[IMPORT_ANALYSIS_SOURCES_KEY])) {
      context[IMPORT_ANALYSIS_SOURCES_KEY] = (context[IMPORT_ANALYSIS_SOURCES_KEY] as unknown[]).filter(
        (id) => id !== removed.id,
      );
    }

    // As the analysis counts them: a file that could not be read adds nothing.
    const counts = (s: FastLaneSourceRow) => !failed.has(s.id);
    const wasCounted = liveSources(sources, importPendingAnalysis(run), failed).some((s) => s.id === removed.id && counts(s));
    const limit =
      importRunRowLimit(live.filter(counts).map((s) => s.row_count_estimate)) ??
      this.loadLimitLeft(detail.row_limit, wasCounted ? removed.row_count_estimate : 0);
    await this.syncRowLimitCard(tx, run, limit);
    const { sources: _sources, row_limit: _limit, ...others } = detail;
    const error_detail = {
      ...others,
      ...(failures.length ? { sources: failures } : {}),
      ...(limit ? { row_limit: limit } : {}),
    };

    return {
      context: context as Prisma.InputJsonValue,
      ...(run.error_detail || limit ? { error_detail: error_detail as Prisma.InputJsonValue } : {}),
      ...(await this.review(tx, run, rest, !!limit)),
    };
  }

  /**
   * The loading cap counts only what loads, which only an analysis knows. But
   * the file that goes takes at most its own rows with it: when the count of
   * the notice is still over the cap without them, the notice stays. In doubt
   * it goes, and «Analizar» counts again before writing a row.
   */
  private loadLimitLeft(notice: unknown, removedRows: number | null | undefined): ImportRowLimit | undefined {
    const { rows, max } = record(notice);
    if (typeof rows !== 'number' || max !== IMPORT_ENABLED_SCOPE.max_rows || removedRows == null) return undefined;
    return importLoadRowLimit(rows - removedRows);
  }

  /**
   * Live files whose rows are not in the preview: the analysis stopped before
   * writing them, or the file that corrected them is gone. The empty tables
   * the correction left behind go, so the next analysis starts clean.
   */
  private async unreadSources(
    tx: Prisma.TransactionClient,
    run: StagingRunRecord,
    live: readonly FastLaneSourceRow[],
    failed: ReadonlySet<number>,
  ): Promise<number[]> {
    const candidates = live.filter(
      (s) => !failed.has(s.id) && s.lane !== 'ai' && !NOT_TABULAR.includes(s.format_class ?? ''),
    );
    if (!candidates.length) return [];
    const tables = (await tx.import_tables.findMany({
      where: { run_id: run.id, store_id: run.store_id, source_id: { in: candidates.map((s) => s.id) }, is_manual: false },
      select: { id: true, source_id: true, status: true, row_count: true, is_manual: true, decided_by: true },
    })) as TableRow[];
    const replaced = tables.filter(isStagingTableReplaced);
    await this.deleteTables(tx, run, replaced.map((t) => t.id));
    return candidates
      .filter((s) => {
        const own = tables.filter((t) => t.source_id === s.id);
        return (
          !own.length ||
          own.some(
            (t) =>
              isStagingTableReplaced(t) ||
              (t.row_count === 0 && !STAGING_IGNORED_TABLE_STATUSES.includes(t.status)),
          )
        );
      })
      .map((s) => s.id);
  }

  /** The card says the rows that are left, or goes when they fit. */
  private async syncRowLimitCard(
    tx: Prisma.TransactionClient,
    run: StagingRunRecord,
    limit: ImportRowLimit | undefined,
  ): Promise<void> {
    await tx.import_decisions.updateMany({
      where: { run_id: run.id, store_id: run.store_id, table_id: null, kind: 'row_limit', status: { not: 'obsolete' } },
      data: limit
        ? { suggested: { value: null, column: null, details: { ...limit } } as Prisma.InputJsonValue }
        : { status: 'obsolete' },
    });
  }

  /**
   * «revisión» of §13.2: `needs_input(decisions)` while something still blocks,
   * `ready` otherwise. A run waiting for the AI only leaves that wait when no
   * file left has pages for it.
   */
  private async review(
    tx: Prisma.TransactionClient,
    run: StagingRunRecord,
    rest: readonly SourceRow[],
    overLimit: boolean,
  ): Promise<Pick<Prisma.import_runsUncheckedUpdateManyInput, 'status' | 'needs_input_reason'>> {
    const waitsForAi = run.status === 'needs_input' && run.needs_input_reason !== 'decisions';
    if (waitsForAi && rest.some((s) => (s.pages_pending ?? []).length > 0)) return {};
    const blocking = await tx.import_decisions.count({
      where: {
        run_id: run.id,
        store_id: run.store_id,
        status: 'open',
        OR: [{ impact: 'high' }, { kind: { in: [...IMPORT_BLOCKING_DECISION_KINDS] } }],
      },
    });
    return overLimit || blocking > 0
      ? { status: 'needs_input', needs_input_reason: 'decisions' }
      : { status: 'ready', needs_input_reason: null };
  }

  /** Best effort, after the commit: a failure never brings the file back. */
  private async deleteWorkingCopy(run: StagingRunRecord, source: SourceRow): Promise<void> {
    const key = source.s3_key;
    if (!key) return;
    try {
      if (!key.startsWith(`${IMPORTS_S3_PREFIX}${run.organization_id}/${run.store_id}/`)) {
        throw new Error("the key is outside the store's prefix");
      }
      // The same file uploaded twice, or a sibling of «Dividir», share the object.
      const shared = await this.prisma.import_sources.count({
        where: { store_id: run.store_id, s3_key: key },
      });
      if (shared > 0) return;
      const { complete } = await purgeS3Versions(this.s3, key, { exactKey: true });
      if (!complete) throw new Error('versions left');
      await this.audit.log({
        userId: run.user_id,
        storeId: run.store_id,
        organizationId: run.organization_id,
        action: 'import.source_deleted',
        resource: 'import_run',
        resourceId: run.id,
        metadata: {
          public_id: run.public_id,
          origin: run.origin,
          scope: 'imports_copy',
          delete_reason: 'removed',
          files: [{ file_name: source.file_name, sha256: source.sha256 }],
        },
      });
    } catch (error) {
      this.logger.warn(
        `Working copy of removed source ${source.id} (import run ${run.public_id}) not deleted; it goes with the run's prefix: ${(error as Error)?.message}`,
      );
    }
  }
}
