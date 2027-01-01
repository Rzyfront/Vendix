import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { Prisma } from '@prisma/client';
import { AuditService } from '@common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { PlatformAlertService } from '@common/platform-alerts/platform-alert.service';
import { S3Service } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  replacedSourceId,
  selectAnalysisSources,
  type FastLaneSourceRow,
} from '../analysis/analysis-sources';
import { ownsImportArchiveKey, purgeImportArchiveKey } from '../cleanup/import-archive-key';
import { importScopedQueryRaw, importScopedSql, importScopedTx } from '../common/import-tenant-sql';
import { IMPORT_ENABLED_SCOPE } from '../contracts/import-decisions';
import { IMPORT_BLOCKING_DECISION_KINDS, IMPORTS_S3_PREFIX } from '../contracts/imports-contract';
import { importPagesS3Prefix } from '../extract/document/page-range.preparer';
import { importLoadRowLimit, importRowLimitOptions, importRunRowLimit, type ImportRowLimit } from '../extract/tabular/tabular-limits';
import {
  hasUnsolvedPages,
  rowLimitCard,
  rowsToLoad,
  UNSOLVED_PAGES_DETAIL,
  UNSOLVED_PAGES_MESSAGE,
  waitsForUnsolvedPages,
  withoutRowLimit,
} from '../split/import-split-notice';
import { IMPORT_DIVIDED_FILES_MESSAGE } from '../split/import-split.rules';
import { ImportRunAccessService, stagingEditLease } from '../staging/import-run-access.service';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import { ImportStagingValidationService } from '../staging/import-staging-validation.service';
import { ImportStagingWriterService } from '../staging/import-staging-writer.service';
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
  storage_status: string;
  archive_key: string | null;
  /** The rows as read (u6-23): each file has its own, also in a part of «Dividir». */
  archive_rows_key: string | null;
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
  storage_status: true,
  archive_key: true,
  archive_rows_key: true,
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

/**
 * Files nothing can be read from: the last analysis could not (`error_detail.sources`)
 * or they never finished uploading (u6-21a: no analysis reads them).
 */
function unreadableSourceIds(run: Pick<StagingRunRecord, 'error_detail'>, sources: readonly SourceRow[]): Set<number> {
  const list = record(run.error_detail).sources;
  return new Set([
    ...(Array.isArray(list) ? list : []).map((f) => Number(record(f).source_id)),
    ...sources.filter((s) => s.storage_status === 'pending_upload').map((s) => s.id),
  ]);
}

/** One version of the working copy, as S3 names it. */
type CopyVersion = Awaited<ReturnType<S3Service['listObjectVersions']>>['versions'][number];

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

/** Waiting for the AI: what was read is not checked until it stops waiting. */
const waitsForAi = (run: Pick<StagingRunRecord, 'status' | 'needs_input_reason'>): boolean =>
  run.status === 'needs_input' && run.needs_input_reason !== 'decisions';

const hasPagesForAi = (sources: readonly Pick<FastLaneSourceRow, 'pages_pending'>[]): boolean =>
  sources.some((s) => (s.pages_pending ?? []).length > 0);

/**
 * «Quitar archivo» (§14.4, §14.9, u6-27): takes one file out of an import
 * that has not been confirmed, with everything read from it.
 *
 * - One transaction under the lock of the run: rows, cards, tables and the
 *   file go, the `row_limit` notice goes unless what is left is still over (and
 *   then offers what can be done with it), and the revision goes up. A run
 *   marked as «parte 1» whose cut never happened stops being it once it fits. What is left without its rows in the preview (the
 *   analysis stopped at the cap, or its corrected version is the file that
 *   goes) waits for «Analizar», so the run cannot be confirmed without it.
 * - A run that waited for the AI only stops waiting after the commit, once what
 *   was read is checked with the rows that stay, like «Seguir sin IA» (u5-59).
 *   If that fails the file stays removed and the run goes on waiting.
 * - The working copy in `imports/` goes after the commit, only if no other
 *   file points at the same object. If S3 fails the file stays removed: the
 *   purge of the run's prefix deletes the copy when the import ends
 *   (`ImportSourceDisposalService`). Only the versions there were before go:
 *   the same content uploaded again meanwhile lands on the same key.
 * - The original that a confirmation that did not go through had kept in
 *   `imports-archive/`, and the rows read from it (u6-23), go too, if this
 *   run made them and no other file holds them; never the ones a retry holds
 *   from its parent. No row names them any more, so a failure alerts the
 *   platform with their key.
 */
@Injectable()
export class ImportSourceRemoveService {
  private readonly logger = new Logger(ImportSourceRemoveService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    private readonly audit: AuditService,
    @Optional() private readonly alerts?: PlatformAlertService,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  /**
   * `loaded` is the run its AUTHOR asked for (`ImportRunAccessService.authored`).
   * With `revision` the change only applies to that version of the preview.
   */
  async remove(loaded: StagingRunRecord, sourceId: number, revision?: number): Promise<{ revision: number }> {
    const store = { store_id: loaded.store_id };
    const versions = await this.workingVersions(loaded, sourceId);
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
        await this.assertNotDivided(tx, run);
        await this.assertSomethingReadable(tx, run, source, sources);

        const rest = await this.deleteSource(tx, run, source, sources);
        const next = await this.afterRemoval(tx, run, source, sources, rest);
        await tx.import_runs.updateMany({ where: { id: run.id, ...store }, data: { ...next, revision: run.revision + 1 } });
        return { source, revision: run.revision + 1, solved: waitsForAi(run) && !hasPagesForAi(rest) };
      },
      TX_OPTIONS,
    );
    for (const key of [done.source.archive_rows_key, done.source.archive_key]) {
      if (key) await this.deleteKeptCopy(loaded, done.source, key);
    }
    await this.deleteWorkingCopy(loaded, done.source, versions);
    await this.deletePages(loaded, done.source);
    await this.forgetRepeats(loaded);
    return { revision: done.solved ? await this.leaveAiWait(loaded, done.revision) : done.revision };
  }

  /** The counts that named a row of the file just removed stop naming it (QUI-1471). */
  private async forgetRepeats(run: StagingRunRecord): Promise<void> {
    if (!this.moduleRef || run.status === 'uploaded') return;
    try {
      const validation = this.moduleRef.get(ImportStagingValidationService, { strict: false });
      await validation.syncFileRepeats(run);
      await validation.revalidateHomonyms(run);
    } catch (error) {
      this.logger.warn(`Import run ${run.public_id} may still name a removed file in its counts: ${(error as Error)?.message}`);
    }
  }

  /**
   * No file left has pages for the AI: the run stops waiting for it, with the
   * same check as «Seguir sin IA» first. Answers the revision it ends with.
   */
  private async leaveAiWait(loaded: StagingRunRecord, removed: number): Promise<number> {
    let revision = removed;
    try {
      // By `ModuleRef`: this service is built without the staging in its specs.
      const service = <T>(token: new (...args: never[]) => T): T => {
        if (!this.moduleRef) throw new Error(`${token.name} not available`);
        return this.moduleRef.get<T>(token, { strict: false });
      };
      const access = service(ImportRunAccessService);
      const staging = service(ImportStagingWriterService);
      const decisions = service(ImportStagingDecisionsService);
      await access.edit(await access.reload(loaded), removed, async (run) => {
        revision = run.revision;
        await staging.recheckRead(run);
        await staging.askUndecided(run);
        const { row_limit } = record(run.error_detail);
        if (row_limit) await decisions.ensure(run, rowLimitCard(row_limit as ImportRowLimit));
        await decisions.settle(run, { leaveAiWait: true });
      });
    } catch (error) {
      this.logger.warn(
        `Import run ${loaded.public_id} goes on waiting for the AI: what was read could not be checked: ${(error as Error)?.message}`,
      );
    }
    return revision;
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
   * Asked again under the lock (the route asks before it): a cut that ended
   * meanwhile would leave the other part without the rows read from the file.
   */
  private async assertNotDivided(tx: Prisma.TransactionClient, run: StagingRunRecord): Promise<void> {
    if (!run.split_group_id) return;
    const others = await tx.import_runs.count({
      where: { store_id: run.store_id, split_group_id: run.split_group_id, id: { not: run.id } },
    });
    if (others > 0) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, IMPORT_DIVIDED_FILES_MESSAGE);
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
    const failed = unreadableSourceIds(run, sources);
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
    if (run.status === 'uploaded') {
      const failed = unreadableSourceIds({ error_detail: run.error_detail }, []);
      const fits = !importRunRowLimit(
        liveSources(rest, importPendingAnalysis(run), failed).filter((s) => !failed.has(s.id)).map((s) => s.row_count_estimate),
      );
      return fits ? this.unmarkSplit(tx, run) : {};
    }

    const detail = record(run.error_detail);
    const failures = (Array.isArray(detail.sources) ? detail.sources : []).filter(
      (f) => record(f).source_id !== removed.id,
    );
    const failed = unreadableSourceIds(run, sources);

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
    // The files the notice counted, not the live ones: a correction uploaded
    // after it has no count yet and did not take this file out of the notice.
    const uploaded = new Set(importPendingAnalysis(run));
    const counted = sources.filter((s) => s.row_count_estimate != null || !uploaded.has(s.id));
    const wasCounted = liveSources(counted, [], failed).some((s) => s.id === removed.id && counts(s));
    // With everything read, what loads decides, as when cutting: a sheet left
    // out also counts in the rows of its file.
    const staged = await this.stagedLeft(tx, run);
    const allRead = !waiting.length && !hasPagesForAi(live.filter(counts));
    const fits = staged !== null && allRead && !importLoadRowLimit(staged);
    const over = fits
      ? undefined
      : this.sameNotice(
          detail.row_limit,
          wasCounted,
          importRunRowLimit(live.filter(counts).map((s) => s.row_count_estimate)) ??
            this.loadLimitLeft(detail.row_limit, wasCounted ? removed.row_count_estimate : 0) ??
            (staged === null ? undefined : importLoadRowLimit(staged)),
        );
    // With pages still to be read the notice stays although the rest fits (`hasSomethingUnread`).
    const unsolved =
      waitsForUnsolvedPages(detail) &&
      (hasPagesForAi(live.filter(counts)) || (await hasUnsolvedPages(tx, run.id, live.filter(counts).map((s) => s.id))));
    const limit = unsolved ? this.unsolvedNotice(detail.row_limit, over, staged) : over;
    await this.syncRowLimitCard(tx, run, limit);
    const { sources: _sources, ...others } = withoutRowLimit(detail);
    const error_detail = {
      ...others,
      ...(failures.length ? { sources: failures } : {}),
      ...(limit ? { row_limit: limit } : {}),
      ...(unsolved ? UNSOLVED_PAGES_DETAIL : {}),
    };

    return {
      context: context as Prisma.InputJsonValue,
      ...(run.error_detail || limit ? { error_detail: error_detail as Prisma.InputJsonValue } : {}),
      ...(limit ? {} : await this.unmarkSplit(tx, run)),
      ...(await this.review(tx, run, !!limit)),
    };
  }

  /**
   * «Dividir» asked, never cut, and what is left fits in one import: it is no
   * longer «parte 1 de 2» (there is no other part: `assertNotDivided`).
   */
  private async unmarkSplit(
    tx: Prisma.TransactionClient,
    run: StagingRunRecord,
  ): Promise<Pick<Prisma.import_runsUncheckedUpdateManyInput, 'split_group_id' | 'split_part'>> {
    if (!run.split_group_id) return {};
    await tx.import_sources.updateMany({ where: { run_id: run.id, store_id: run.store_id }, data: { split_group_id: null } });
    return { split_group_id: null, split_part: null };
  }

  /** Nothing the cut counted went away: why it was impossible still holds. */
  private sameNotice(notice: unknown, wasCounted: boolean, limit: ImportRowLimit | undefined): ImportRowLimit | undefined {
    const impossible = !wasCounted && limit?.can_split === null && record(notice).can_split === false;
    return impossible ? (notice as ImportRowLimit) : limit;
  }

  /** The notice «Quedaron páginas sin leer», with the rows there are now. */
  private unsolvedNotice(notice: unknown, over: ImportRowLimit | undefined, staged: number | null): ImportRowLimit {
    const now = over ?? { ...(notice as ImportRowLimit), ...(staged === null ? {} : { rows: staged }), can_split: null };
    return now.can_split === null ? { ...now, reason: UNSOLVED_PAGES_MESSAGE } : now;
  }

  /**
   * Rows that would load of a run marked to divide, or under the notice of the
   * unsolved pages (`null` otherwise), counted as `closeSolvedNotice` does: the
   * ones left out do not count. An impossible cut leaves every row in the
   * preview, also the ones the AI read, which no file counted.
   */
  private async stagedLeft(tx: Prisma.TransactionClient, run: StagingRunRecord): Promise<number | null> {
    return run.split_group_id || waitsForUnsolvedPages(run.error_detail) ? rowsToLoad(tx, run.id) : null;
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

  /** The card says the rows that are left and what can be done now, or goes when they fit. */
  private async syncRowLimitCard(
    tx: Prisma.TransactionClient,
    run: StagingRunRecord,
    limit: ImportRowLimit | undefined,
  ): Promise<void> {
    await tx.import_decisions.updateMany({
      where: { run_id: run.id, store_id: run.store_id, table_id: null, kind: 'row_limit', status: { not: 'obsolete' } },
      data: limit
        ? {
            options: importRowLimitOptions(limit),
            suggested: { value: null, column: null, details: { ...limit } } as Prisma.InputJsonValue,
          }
        : { status: 'obsolete' },
    });
  }

  /**
   * «revisión» of §13.2: `needs_input(decisions)` while something still blocks,
   * `ready` otherwise. A run waiting for the AI leaves that wait later, if no
   * file left has pages for it ({@link leaveAiWait}).
   */
  private async review(
    tx: Prisma.TransactionClient,
    run: StagingRunRecord,
    overLimit: boolean,
  ): Promise<Pick<Prisma.import_runsUncheckedUpdateManyInput, 'status' | 'needs_input_reason'>> {
    if (waitsForAi(run)) return {};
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

  /** The versions of the working copy there are before anything changes. `null` = S3 did not say. */
  private async workingVersions(run: StagingRunRecord, sourceId: number): Promise<CopyVersion[] | null> {
    const source = await this.prisma.import_sources.findFirst({
      where: { id: sourceId, run_id: run.id, store_id: run.store_id },
      select: { s3_key: true },
    });
    if (!source?.s3_key) return [];
    try {
      return (await this.versionsUnder(source.s3_key)).filter((v) => v.key === source.s3_key);
    } catch (error) {
      this.logger.warn(`Versions of ${source.s3_key} not listed: ${(error as Error)?.message}`);
      return null;
    }
  }

  private async versionsUnder(prefix: string): Promise<CopyVersion[]> {
    const found: CopyVersion[] = [];
    let next: { keyMarker?: string; versionIdMarker?: string } = {};
    for (;;) {
      const page = await this.s3.listObjectVersions(prefix, next);
      found.push(...page.versions);
      if (!page.next_key_marker) return found;
      next = { keyMarker: page.next_key_marker, versionIdMarker: page.next_version_id_marker ?? undefined };
    }
  }

  /**
   * What was read and drawn of its pages (`pages/<source_id>-…`, u6-23): it
   * carries the id of the file, so no other one has it, not even the same
   * file uploaded twice. Best effort, like the working copy.
   */
  private async deletePages(run: StagingRunRecord, source: SourceRow): Promise<void> {
    // With the hyphen: the file 12 never takes the pages of the 123.
    const prefix = `${importPagesS3Prefix(run.organization_id, run.store_id, run.public_id)}${source.id}-`;
    try {
      for (const version of await this.versionsUnder(prefix)) await this.s3.deleteFile(version.key, version.version_id);
    } catch (error) {
      this.logger.warn(
        `Pages of removed source ${source.id} (import run ${run.public_id}) not deleted; they go with the run's prefix: ${(error as Error)?.message}`,
      );
    }
  }

  /** The original (or its rows) a confirmation that did not go through had kept: maybe personal data nobody could find again. */
  private async deleteKeptCopy(run: StagingRunRecord, source: SourceRow, key: string): Promise<void> {
    if (!ownsImportArchiveKey(run, key)) return;
    try {
      // The parts of «Dividir» share one original.
      const shared = await this.prisma.import_sources.count({
        where: { store_id: run.store_id, OR: [{ archive_key: key }, { archive_rows_key: key }] },
      });
      if (shared > 0) return;
      const { complete } = await purgeImportArchiveKey(this.s3, run, key);
      if (!complete) throw new Error('versions left');
    } catch (error) {
      const message = `${key}: ${(error as Error)?.message ?? String(error)}`;
      this.logger.error(`Import run ${run.public_id}: kept copy of removed source ${source.id} not deleted: ${message}`);
      this.alerts?.capture({
        source: 'http',
        process: 'DELETE /store/imports/:public_id/sources/:source_id',
        errorType: 'IMPORT_SOURCE_ARCHIVE_ORPHAN',
        severity: 'critical',
        title: 'Quedó sin borrar la copia de un archivo que se quitó de una importación',
        message: message.slice(0, 500),
        details: { run_id: run.id, source_id: source.id, archive_key: key },
        storeId: run.store_id,
        organizationId: run.organization_id,
        groupKey: 'import-source-archive-orphan',
        context: { module: 'Importador', action: 'quitar un archivo de la importación', origin: 'http:importador/quitar-archivo' },
      });
    }
  }

  /** Best effort, after the commit: a failure never brings the file back. */
  private async deleteWorkingCopy(run: StagingRunRecord, source: SourceRow, versions: CopyVersion[] | null): Promise<void> {
    const key = source.s3_key;
    if (!key) return;
    try {
      if (!versions) throw new Error('its versions could not be listed');
      if (!key.startsWith(`${IMPORTS_S3_PREFIX}${run.organization_id}/${run.store_id}/`)) {
        throw new Error("the key is outside the store's prefix");
      }
      // The same file uploaded twice, or a sibling of «Dividir», share the object.
      const shared = await this.prisma.import_sources.count({
        where: { store_id: run.store_id, s3_key: key },
      });
      if (shared > 0) return;
      for (const version of versions) await this.s3.deleteFile(version.key, version.version_id);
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
