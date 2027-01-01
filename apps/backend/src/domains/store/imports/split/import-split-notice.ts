import type { Prisma } from '@prisma/client';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { failedAiPages, handwrittenPages, type HandwrittenTable } from '../extract/document/reread-pages';
import { importLoadRowLimit, importRowLimitOptions, type ImportRowLimit } from '../extract/tabular/tabular-limits';
import { ADVANCES_TABLE_WHERE, importPendingAnalysis, STAGING_IGNORED_TABLE_STATUSES, type StagingRunRecord } from '../staging/staging.types';
import type { StagingDecisionDraft } from '../staging/import-staging-decisions.service';
import { IMPORT_COUNTED_STORAGE, importFilesRowLimit, type ImportCountedSource } from './import-split.rules';

/**
 * The notice «Quedaron páginas sin leer» of «Dividir» (u5-34, u5-43): the import
 * is over the cap and some page is still to be solved, so it was not cut.
 *
 * Como dueño de una tienda, quiero que ese aviso se quite solo cuando ya
 * resolví las páginas y mi importación cabe, para no tener que oprimir
 * «Dividir» en algo que no se va a dividir.
 */
export const UNSOLVED_PAGES_MESSAGE =
  'Quedaron páginas sin leer. Antes de dividir, vuelve a leerlas, escríbelas a mano o exclúyelas.';

/** Over the cap with the pages solved, and a file nobody analyzed: «Dividir» would not cut either. */
const UNREAD_FILE_MESSAGE = 'Hay un archivo sin analizar. Analízalo antes de dividir.';

/** Key of `import_runs.error_detail` with why the import waits. Internal: no view reads it. */
const SPLIT_WAITS_KEY = 'split_waits';
const UNSOLVED_PAGES = 'unsolved_pages';

/** What goes in `error_detail` next to the `row_limit` of that notice. */
export const UNSOLVED_PAGES_DETAIL: Readonly<Record<string, string>> = { [SPLIT_WAITS_KEY]: UNSOLVED_PAGES };

/** What the notice needs of the cards of the run. */
interface NoticeCards {
  ensure(run: StagingRunRecord, draft: StagingDecisionDraft): Promise<unknown>;
  obsolete(runId: number, tableId: bigint | null, kind: 'row_limit'): Promise<unknown>;
}

type Db = Pick<StorePrismaService, 'import_runs' | 'import_sources' | 'import_tables' | 'import_staging_rows'>;

/** A file of the run, as «Dividir» looks at it. */
export type SplitSource = ImportCountedSource & {
  lane: string | null;
  format_class: string | null;
  pages_pending: number[] | null;
  pages_failed_ai: unknown;
  ai_batches: unknown;
};

/** Without columns: their tables only come from the text or from the AI. */
const NOT_TABULAR: readonly string[] = ['pdf', 'image'];

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** By its code; an import marked before the code existed only has the sentence. */
export function waitsForUnsolvedPages(errorDetail: unknown): boolean {
  const { row_limit, [SPLIT_WAITS_KEY]: waits } = record(errorDetail);
  return !!row_limit && (waits === UNSOLVED_PAGES || record(row_limit).reason === UNSOLVED_PAGES_MESSAGE);
}

/** `error_detail` without the notice of the cap. */
export function withoutRowLimit(errorDetail: unknown): Record<string, unknown> {
  const { row_limit: _limit, [SPLIT_WAITS_KEY]: _waits, ...rest } = record(errorDetail);
  return rest;
}

/** Files of the run an analysis can read. */
export async function splitSources(db: Db, runId: number): Promise<SplitSource[]> {
  return (await db.import_sources.findMany({
    where: { run_id: runId, storage_status: { in: [...IMPORT_COUNTED_STORAGE] } },
    select: {
      id: true,
      storage_status: true,
      origin_ref: true,
      row_count_estimate: true,
      lane: true,
      format_class: true,
      pages_pending: true,
      pages_failed_ai: true,
      ai_batches: true,
    },
    orderBy: { id: 'asc' },
  })) as SplitSource[];
}

/** The rows that would load: the only count that says whether the import fits (u5-43). The advances of the bookings are not rows of the file (u6-38). */
export function rowsToLoad(db: Db, runId: number): Promise<number> {
  return db.import_staging_rows.count({
    where: { run_id: runId, excluded: false, table: { is: { status: { notIn: [...STAGING_IGNORED_TABLE_STATUSES] }, NOT: ADVANCES_TABLE_WHERE } } },
  });
}

/** Rows of the tables that load, also the ones left out: what the cut shares out. */
export function splitStagedRows(db: Db, runId: number): Promise<number> {
  return db.import_staging_rows.count({
    where: { run_id: runId, table: { is: { status: { notIn: [...STAGING_IGNORED_TABLE_STATUSES] }, NOT: ADVANCES_TABLE_WHERE } } },
  });
}

/**
 * Whether a live file has pages the AI did not read, or left half read. The
 * parts share their files: cut now, each would have those pages by its own,
 * and solving them in one would not solve them in the other.
 */
export async function hasUnsolvedPages(db: Db, runId: number, live: readonly number[]): Promise<boolean> {
  const sources = (await splitSources(db, runId)).filter((s) => live.includes(s.id));
  if (!sources.some((s) => failedAiPages(s).length > 0)) return false;
  const manual = (await db.import_tables.findMany({
    where: { run_id: runId, source_id: { in: sources.map((s) => s.id) }, is_manual: true },
    select: { source_id: true, table_key: true, locator: true, status: true, is_manual: true },
  })) as HandwrittenTable[];
  return sources.some((s) => failedAiPages({ ...s, handwritten: handwrittenPages(s.id, manual) }).length > 0);
}

/** Files that count and whose rows, or pages for the AI, are not in the preview. */
export async function unreadFiles(db: Db, runId: number, live: readonly number[]): Promise<number[]> {
  const sources = (await splitSources(db, runId)).filter((s) => live.includes(s.id));
  const tables = (await db.import_tables.findMany({
    where: { run_id: runId, source_id: { in: sources.map((s) => s.id) }, is_manual: false },
    select: { id: true, source_id: true, status: true, row_count: true },
  })) as { id: bigint; source_id: number; status: string; row_count: number }[];
  const unread: number[] = [];
  for (const source of sources) {
    const waitsForAi = source.lane === 'ai' || (NOT_TABULAR.includes(source.format_class ?? '') && !!source.pages_pending?.length);
    if (waitsForAi) {
      if (source.pages_pending?.length) unread.push(source.id);
      continue;
    }
    const own = tables.filter((t) => t.source_id === source.id);
    if (own.some((t) => t.row_count > 0)) continue;
    if (own.length && own.every((t) => STAGING_IGNORED_TABLE_STATUSES.includes(t.status))) continue;
    const rows = own.length
      ? await db.import_staging_rows.count({ where: { run_id: runId, table_id: { in: own.map((t) => t.id) } } })
      : 0;
    if (rows === 0) unread.push(source.id);
  }
  return unread;
}

/** Some live file was never analyzed, or its rows or its pages for the AI are not in the preview. */
async function hasUnreadFile(db: Db, run: StagingRunRecord, live: readonly number[]): Promise<boolean> {
  return importPendingAnalysis(run).some((id) => live.includes(id)) || (await unreadFiles(db, run.id, live)).length > 0;
}

/**
 * Whether something of the import is still to be read: with it, the notice
 * stays although what is there fits. The only rule, for an edit and for the
 * end of a read (u5-59).
 */
export async function hasSomethingUnread(db: Db, run: StagingRunRecord): Promise<boolean> {
  const { live_ids } = importFilesRowLimit(run, await splitSources(db, run.id));
  return (await hasUnsolvedPages(db, run.id, live_ids)) || (await hasUnreadFile(db, run, live_ids));
}

/** Nothing to split: the run goes on as a plain run. */
export async function clearSplitMark(db: Db, run: { id: number; split_group_id?: string | null }): Promise<void> {
  await db.import_runs.updateMany({
    where: { id: run.id, split_group_id: run.split_group_id ?? null },
    data: { split_group_id: null, split_part: null },
  });
  await db.import_sources.updateMany({ where: { run_id: run.id }, data: { split_group_id: null } });
}

/**
 * Closes the notice when its pages are solved and everything fits one import.
 * Inside an edit, before it settles. Over the cap it says what there is now
 * ({@link refreshNotice}); with something still to be read, nothing changes.
 * «Dividir» stays there and only the person cuts.
 */
export async function closeSolvedNotice(
  db: Db,
  decisions: NoticeCards,
  run: StagingRunRecord,
): Promise<void> {
  if (!waitsForUnsolvedPages(run.error_detail)) return;
  if (
    run.split_group_id &&
    (await db.import_runs.count({ where: { split_group_id: run.split_group_id, id: { not: run.id } } })) > 0
  ) {
    return;
  }
  const limit = importLoadRowLimit(await rowsToLoad(db, run.id));
  if (limit) {
    await refreshNotice(db, decisions, run, limit);
    return;
  }
  if (await hasSomethingUnread(db, run)) return;
  await releaseNotice(db, decisions, run);
}

/** Everything fits one import: neither card, nor reason, nor «parte 1». */
export async function releaseNotice(db: Db, decisions: NoticeCards, run: StagingRunRecord): Promise<void> {
  // The card first: if this stops half way, the next edit still finds the notice.
  await decisions.obsolete(run.id, null, 'row_limit');
  if (run.split_group_id) await clearSplitMark(db, run);
  await db.import_runs.updateMany({
    where: { id: run.id, revision: run.revision },
    data: { error_detail: withoutRowLimit(run.error_detail) as Prisma.InputJsonObject },
  });
}

/**
 * Still over the cap: the card and the import stay, with the rows there are
 * now, and say that pages, or a file, are missing only while they are.
 * «Dividir» is offered while two parts can hold them, and only the person cuts
 * (u5-43).
 */
export async function refreshNotice(db: Db, decisions: NoticeCards, run: StagingRunRecord, limit: ImportRowLimit): Promise<void> {
  const { live_ids } = importFilesRowLimit(run, await splitSources(db, run.id));
  let reason: string | undefined;
  if (limit.can_split === null) {
    if (await hasUnsolvedPages(db, run.id, live_ids)) reason = UNSOLVED_PAGES_MESSAGE;
    else if (await hasUnreadFile(db, run, live_ids)) reason = UNREAD_FILE_MESSAGE;
  }
  const row_limit: ImportRowLimit = reason ? { ...limit, reason } : limit;
  await decisions.ensure(run, rowLimitCard(row_limit));
  await db.import_runs.updateMany({
    where: { id: run.id, revision: run.revision },
    data: {
      error_detail: { ...withoutRowLimit(run.error_detail), row_limit, ...UNSOLVED_PAGES_DETAIL } as unknown as Prisma.InputJsonObject,
    },
  });
}

/** The card of the cap, with what can be done about it. */
export const rowLimitCard = (limit: ImportRowLimit): StagingDecisionDraft => ({
  kind: 'row_limit',
  table_id: null,
  impact: 'high',
  options: importRowLimitOptions(limit),
  details: { ...limit },
});
