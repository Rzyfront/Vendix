import { Prisma } from '@prisma/client';

import { dropReadRows } from '../archive/import-rows-archive';
import { importDocumentRowRef, type ImportAiBatch, type ImportAiBatchReason } from '../contracts/imports-contract';
import type { ImportRowLedger } from '../normalize/row-ledger';
import { STAGING_IGNORED_TABLE_STATUSES, isStagingTableReplaced, type StagingTableRecord } from '../staging/staging.types';
import { aiTablePeers } from './ai-table-groups';

/**
 * What stays in the staging of a page the AI did not finish (u4-04, u6-23).
 *
 * Como dueño de una tienda, quiero que una foto que quedó a medio leer no
 * cargue la mitad de sus filas, para no registrar una compra incompleta.
 *
 * Two moments: a batch that died while writing ({@link dropHalfBatch}, before
 * asking it again or giving the card back), and a page the person answered
 * without finishing it ({@link dropUnfinishedPages}). Neither deletes a row
 * the person wrote.
 */

type Db = Pick<Prisma.TransactionClient, 'import_tables' | 'import_staging_rows' | 'import_decisions'>;
type Mine = { run_id: number; store_id: number };
type Source = { id: number; ai_batches?: unknown };

interface HalfTable {
  id: bigint;
  table_key: string;
  document_header: unknown;
  row_ledger: unknown;
}

const json = (value: unknown): Prisma.InputJsonValue => value as Prisma.InputJsonValue;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const batchesOf = (value: unknown): ImportAiBatch[] =>
  (Array.isArray(value) ? (value as (ImportAiBatch | null)[]) : []).filter(
    (batch): batch is ImportAiBatch => !!batch && Array.isArray(batch.pages),
  );

/**
 * What a batch left `in_flight` wrote (`staged_from`): its rows and their
 * count, the tables only it opened (nobody is asked about an empty one) and
 * the document data it gave to a table of an earlier page.
 */
export async function dropHalfBatch(db: Db, mine: Mine, source: Source, half: ImportAiBatch): Promise<void> {
  // It died before writing anything.
  if (!half.staged_from) return;
  /** Another part of the same photo or text is already saved there. */
  const shared = batchesOf(source.ai_batches).some((b) => b.status === 'saved' && b.pages.some((p) => half.pages.includes(p)));
  for (const { table_key, after, opened } of half.staged_from) {
    const table = (await db.import_tables.findFirst({
      where: { ...mine, source_id: source.id, table_key },
      select: { id: true, row_ledger: true },
    })) as Pick<HalfTable, 'id' | 'row_ledger'> | null;
    if (!table) continue;
    // A batch recorded before `opened` existed cannot tell whose an empty table is.
    if (opened ?? (after === 0 && !shared)) {
      await dropTable(db, mine, table.id);
      continue;
    }
    await db.import_staging_rows.deleteMany({ where: { ...mine, table_id: table.id, row_number: { gt: after } } });
    const data: Prisma.import_tablesUpdateManyMutationInput = {
      ...(opened === undefined && after === 0 ? { column_map: json([]) } : {}),
      ...(isRecord(table.row_ledger)
        ? { row_ledger: json(dropReadRows(table.row_ledger as unknown as ImportRowLedger, after)) }
        : {}),
    };
    if (Object.keys(data).length) await db.import_tables.updateMany({ where: { ...mine, id: table.id }, data });
  }
  // The data of a photo or a text says the same page in all its parts: with
  // one of them saved, it is not known whose each one is, and it stays.
  if (!shared) await dropHeaderOf(db, mine, source.id, half.pages);
}

/**
 * `decided_by` key of a table whose rows all left with their page. Internal:
 * it only keeps the count of what was read, and nobody can load it again.
 */
const EMPTIED_KEY = 'page_emptied';

export const isEmptiedTable = (table: { decided_by: unknown }): boolean =>
  isRecord(table.decided_by) && table.decided_by[EMPTIED_KEY] === true;

/**
 * `decided_by` key of an emptied table whose module had already been asked
 * (its own card, or the one of its group): the card leaves with the rows, and
 * without this the page would be classified, and charged, again (u5-59).
 */
const TARGET_ASKED_KEY = 'target_asked';

export const wasTargetAsked = (table: { decided_by: unknown }): boolean =>
  isRecord(table.decided_by) && table.decided_by[TARGET_ASKED_KEY] === true;

/** `decided_by` for a table that takes the place of an emptied one. */
export const withoutEmptied = (decidedBy: unknown): unknown => {
  if (!isRecord(decidedBy)) return decidedBy;
  const { [EMPTIED_KEY]: _emptied, ...rest } = decidedBy;
  return rest;
};

/** Of `pages`, the ones with a part already read and paid. */
export function halfReadOf(source: Pick<Source, 'ai_batches'>, pages: readonly number[]): number[] {
  const saved = batchesOf(source.ai_batches).filter((b) => b.status === 'saved');
  return pages.filter((page) => saved.some((b) => b.pages.includes(page)));
}

/** Key of a table the AI read in one of `pages`. */
export const aiTableKeyOf = (pages: readonly number[]): RegExp => new RegExp(`^ai-p(?:${pages.join('|')})(?:-t\\d+)?$`);

/** `pages_failed_ai` with `pages` too: they have to be solved, whoever had them. */
export function withUnsolvedPages(failed: unknown, pages: readonly number[]): { page: number; code: ImportAiBatchReason }[] {
  const now = (Array.isArray(failed) ? failed : []) as { page: number; code: ImportAiBatchReason }[];
  return [...now, ...pages.filter((page) => !now.some((p) => p?.page === page)).map((page) => ({ page, code: 'skipped' as const }))];
}

/**
 * Pages answered without finishing them («Excluir página», «Seguir sin IA»,
 * «Escribir a mano»): the rows their saved parts read leave the preview, and
 * nothing the person wrote does. Those parts were read and paid, so they stay
 * `saved` and their tables keep the count (`row_ledger`): the kept copy has
 * their rows and the count says they were left out. A table with no row left
 * is set aside, so nobody is asked about it.
 *
 * Whoever calls it takes the pages out of `pages_pending` and says how they
 * end. Returns the ones of `pages` that were half read.
 */
export async function dropUnfinishedPages(db: Db, mine: Mine, source: Source, pages: readonly number[]): Promise<number[]> {
  const half = halfReadOf(source, pages);
  if (!half.length) return half;
  const key = aiTableKeyOf(half);
  const tables = (
    (await db.import_tables.findMany({
      where: { ...mine, source_id: source.id, is_manual: false },
      select: { id: true, table_key: true, status: true, decided_by: true },
    })) as (Pick<HalfTable, 'id' | 'table_key'> & { status: string; decided_by: unknown })[]
  ).filter((t) => key.test(t.table_key) && !isStagingTableReplaced(t));
  const asked = await askedTables(db, mine, tables.map((t) => t.id));
  for (const { id, status, decided_by } of tables) {
    // `<source>:p<page>:…`: a row added in «Revisar» carries the key of its table instead.
    await db.import_staging_rows.deleteMany({
      where: { ...mine, table_id: id, OR: half.map((p) => ({ row_ref: { startsWith: `${source.id}:p${p}:` } })) },
    });
    const left = await db.import_staging_rows.count({ where: { ...mine, table_id: id } });
    if (left === 0) await db.import_decisions.deleteMany({ where: { ...mine, table_id: id } });
    await db.import_tables.updateMany({
      where: { ...mine, id },
      data: {
        row_count: left,
        ...(left === 0 && !STAGING_IGNORED_TABLE_STATUSES.includes(status) ? { status: 'skipped' } : {}),
        ...(left === 0
          ? {
              decided_by: json({
                ...(isRecord(decided_by) ? decided_by : {}),
                [EMPTIED_KEY]: true,
                ...(asked.has(id) ? { [TARGET_ASKED_KEY]: true } : {}),
              }),
            }
          : {}),
      },
    });
  }
  await dropHeaderOf(db, mine, source.id, half);
  return half;
}

/** Of those tables, the ones whose module was asked, open or not: one card speaks for all its group. */
async function askedTables(db: Db, mine: Mine, ids: readonly bigint[]): Promise<Set<bigint>> {
  if (!ids.length) return new Set();
  const cards = (await db.import_decisions.findMany({
    where: { ...mine, kind: 'target', table_id: { not: null } },
    select: { table_id: true },
  })) as { table_id: bigint }[];
  if (!cards.length) return new Set();
  const asked = new Set(cards.map((c) => c.table_id));
  const all = (await db.import_tables.findMany({
    where: mine,
    omit: { row_ledger: true },
    orderBy: { id: 'asc' },
  })) as unknown as StagingTableRecord[];
  return new Set(ids.filter((id) => asked.has(id) || aiTablePeers(all, { id }).some((t) => asked.has(t.id))));
}

async function dropTable(db: Db, mine: Mine, id: bigint): Promise<void> {
  await db.import_staging_rows.deleteMany({ where: { ...mine, table_id: id } });
  await db.import_decisions.deleteMany({ where: { ...mine, table_id: id } });
  await db.import_tables.deleteMany({ where: { ...mine, id } });
}

/** Takes the document data those pages gave out of the tables of the file. */
export async function dropHeaderOf(db: Pick<Db, 'import_tables'>, mine: Mine, sourceId: number, pages: readonly number[]): Promise<void> {
  const refs = new Set<unknown>(pages.map((page) => importDocumentRowRef(sourceId, page, 1)));
  const tables = (await db.import_tables.findMany({
    where: { ...mine, source_id: sourceId, is_manual: false },
    select: { id: true, document_header: true },
  })) as Pick<HalfTable, 'id' | 'document_header'>[];
  for (const { id, document_header } of tables) {
    const next = headerWithout(document_header, refs);
    if (next === undefined) continue;
    await db.import_tables.updateMany({
      where: { ...mine, id },
      data: { document_header: next === null ? Prisma.DbNull : json(next) },
    });
  }
}

/** `document_header` without the pairs read there; `undefined` when it has none of them, `null` when nothing is left. */
function headerWithout(stored: unknown, refs: ReadonlySet<unknown>): unknown {
  const clean = (list: unknown): unknown[] | null => {
    if (!Array.isArray(list)) return null;
    const kept = list.filter((pair) => !(isRecord(pair) && refs.has(pair.row_ref)));
    return kept.length === list.length ? null : kept;
  };
  if (Array.isArray(stored)) {
    const kept = clean(stored);
    return kept === null ? undefined : kept.length ? kept : null;
  }
  if (!isRecord(stored)) return undefined;
  const list = Array.isArray(stored.detected) ? 'detected' : 'fields';
  const kept = clean(stored[list]);
  if (kept === null) return undefined;
  const { check: _check, ...rest } = stored;
  return { ...rest, [list]: kept };
}
