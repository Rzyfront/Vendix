import { Prisma } from '@prisma/client';

import { ledgerOfRows, dropReadRows } from '../archive/import-rows-archive';
import { importDocumentRowRef, type ImportAiBatch } from '../contracts/imports-contract';
import type { ImportRowLedger } from '../normalize/row-ledger';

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
 * Pages answered without finishing them: what their saved parts read goes, and
 * those parts stop being saved, so the kept copy does not count them either.
 * What they spent stays. Returns the batches of the source as they are left.
 *
 * `split`: the page was written by hand. Its parts are replaced, not left out:
 * without that table the page can be read again (`isExcludedPage`).
 */
export async function dropUnfinishedPages(
  db: Db,
  mine: Mine,
  source: Source,
  pages: readonly number[],
  opts: { split?: true } = {},
): Promise<ImportAiBatch[]> {
  const batches = batchesOf(source.ai_batches);
  const gone = new Set(pages);
  const isPart = (b: ImportAiBatch) => b.status === 'saved' && b.pages.some((p) => gone.has(p));
  if (!batches.some(isPart)) return batches;
  const key = new RegExp(`^ai-p(?:${[...gone].join('|')})(?:-t\\d+)?$`);
  const tables = (
    (await db.import_tables.findMany({
      where: { ...mine, source_id: source.id, is_manual: false },
      select: { id: true, table_key: true },
    })) as Pick<HalfTable, 'id' | 'table_key'>[]
  ).filter((t) => key.test(t.table_key));
  for (const { id } of tables) {
    await db.import_staging_rows.deleteMany({
      where: { ...mine, table_id: id, OR: [...gone].map((p) => ({ row_ref: { startsWith: `${source.id}:p${p}:` } })) },
    });
    // The ones left were added by the person in «Revisar».
    const left = await db.import_staging_rows.count({ where: { ...mine, table_id: id } });
    if (left === 0) await dropTable(db, mine, id);
    else await db.import_tables.updateMany({ where: { ...mine, id }, data: { row_count: left, row_ledger: json(ledgerOfRows([])) } });
  }
  await dropHeaderOf(db, mine, source.id, pages);
  return batches.map((b) => (isPart(b) ? { ...b, ...opts, status: 'excluded' as const, reason: 'skipped' as const } : b));
}

async function dropTable(db: Db, mine: Mine, id: bigint): Promise<void> {
  await db.import_staging_rows.deleteMany({ where: { ...mine, table_id: id } });
  await db.import_decisions.deleteMany({ where: { ...mine, table_id: id } });
  await db.import_tables.deleteMany({ where: { ...mine, id } });
}

/** Takes the document data those pages gave out of the tables of the file. */
async function dropHeaderOf(db: Db, mine: Mine, sourceId: number, pages: readonly number[]): Promise<void> {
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
