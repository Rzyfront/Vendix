import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Prisma } from '@prisma/client';

import { ErrorCodes, VendixHttpException } from '@common/errors';
import type { S3Service } from '@common/services/s3.service';
import { isS3NotFoundError } from '@common/services/s3.service';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { importSourceArchiveKey, ownsImportArchiveKey, purgeImportArchiveKey } from '../cleanup/import-archive-key';
import { updateImportSourcesKeepingClock } from '../cleanup/import-source-clock';
import { importRunS3Prefix, type ImportAiBatch } from '../contracts/imports-contract';
import { documentTablePage } from '../extract/document/document-check.types';
import type { ImportRowLedger } from '../normalize/row-ledger';
import { columnRef, readColumnMap, readRaw } from '../staging/staging-layout';
import { isAdvancesTable, isStagingTableReplaced } from '../staging/staging.types';

/**
 * The rows as they were read, next to the original (§18.1, §18.2; D21, u6-23).
 *
 * Como dueño de una tienda, quiero que lo que se leyó de mi factura en foto
 * quede guardado con su número de fila, para ver qué decía cada una aunque ya
 * no esté la vista previa y sin volver a gastar IA.
 *
 * A file with columns can be read again for free; a scanned PDF, a photo, a
 * pasted text or a table written by hand cannot. So each batch the document
 * lane reads leaves its rows in `imports/…/pages/` BEFORE they reach the
 * staging, and confirming joins them into one object of `imports-archive/`.
 * Nothing the person corrects in «Revisar» changes them.
 */

/** One row as it was read. `row_number` is the one of its result (`import_row_outcomes`). */
export interface ImportReadRow {
  table_key: string;
  row_number: number;
  /** Page of the document; `null` in a table written by hand without one. */
  page: number | null;
  headers: string[];
  cells: string[];
}

/** In the kept copy: a row the person added to a table the AI read. It never leaves this file. */
type KeptRow = ImportReadRow & { by_hand?: true };

interface Owner {
  organization_id: number;
  store_id: number;
}

/** The run being confirmed. */
export interface ImportRowsRun extends Owner {
  id: number;
  public_id: string;
  split_group_id: string | null;
  parent_run_id?: number | null;
}

/** What the copy needs of a file of that run. */
export interface ImportRowsSource {
  id: number;
  sha256: string;
  ai_batches: unknown;
  archive_key: string | null;
  archive_rows_key: string | null;
}

/** What the person wrote by hand for a file: its own tables, and the rows added to the ones the AI read. */
export interface HandWrittenRows {
  rows: ImportReadRow[];
  /** Without the rows a retry brought from its parent, whose copy already has them. */
  added: ImportReadRow[];
  /** Tables born in this import: in a retry, a key of the parent may name another one. */
  own: string[];
}

/** What a file without anything written by hand has. */
export const NOTHING_BY_HAND: HandWrittenRows = { rows: [], added: [], own: [] };

/**
 * Ledger of a table a retry brought (`saveRetryLedger`). `retried`: the rows
 * it came with, once the ones added in the retry count too. Internal to the
 * ledger, never in the contract.
 */
type RetryLedger = ImportRowLedger & { retry?: boolean; retried?: Pick<ImportRowLedger, 'received' | 'last_row'> };

/**
 * Ledger of a table the AI read, once confirming counted the rows the person
 * added to it. `read`: what was read, alone; the count starts from it again if
 * the person confirms twice. Internal, like `retried`.
 */
type CountedLedger = ImportRowLedger & { read?: ImportRowLedger };

/** A batch was read and its rows are not in S3 any more: only a new upload helps. */
export class ImportReadRowsGoneError extends Error {}

const ROWS_CONTENT_TYPE = 'application/x-ndjson';
const ARCHIVE_CONTENT_TYPE = 'application/gzip';
/** Batches read at once: a document has up to 25 of them. */
const READ_CONCURRENCY = 5;
const STAGED_PAGE = 1000;

// ─── Objects ────────────────────────────────────────────────────────────────

const BATCH_ID = /^import:([0-9a-fA-F-]{36}):s(\d+):(\d+):(\d+)$/;

/**
 * `imports/<org>/<store>/<public_id>/pages/<source_id>-b<batch>-a<attempt>.rows.ndjson`,
 * from the `dedup_id` of the batch: another attempt never writes over the rows
 * of an earlier one, and the part 2 of «Dividir» finds the ones of its file.
 */
export function importReadBatchKey(owner: Owner, dedupId: string): string {
  const [, publicId, source, batch, attempt] = BATCH_ID.exec(dedupId) ?? [];
  if (!publicId) throw new Error(`not the id of a read batch: ${dedupId}`);
  return `${importRunS3Prefix(owner.organization_id, owner.store_id, publicId)}pages/${source}-b${batch}-a${attempt}.rows.ndjson`;
}

/** `imports-archive/<org>/<store>/<public_id>/<source_id>.rows.ndjson.gz` */
export const importRowsArchiveKey = (run: Owner & { public_id: string }, sourceId: number): string =>
  `${importSourceArchiveKey(run, sourceId)}.rows.ndjson.gz`;

const toNdjson = (rows: readonly ImportReadRow[]): Buffer =>
  Buffer.from(rows.map((row) => `${JSON.stringify(row)}\n`).join(''), 'utf8');

const fromNdjson = (body: Buffer): ImportReadRow[] =>
  body
    .toString('utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as ImportReadRow);

/** Leaves the rows of a batch as read. Also without rows: a batch without its object was not kept. */
export async function writeReadBatch(
  s3: Pick<S3Service, 'putObjectEncrypted'>,
  owner: Owner,
  dedupId: string,
  rows: readonly ImportReadRow[],
): Promise<void> {
  await s3.putObjectEncrypted(importReadBatchKey(owner, dedupId), toNdjson(rows), ROWS_CONTENT_TYPE);
}

// ─── Ledger of a table without columns in the file (§18.1) ──────────────────

const emptyLedger = (): ImportRowLedger => ({ received: 0, first_row: null, last_row: null, discarded: [] });

/** Ledger of rows with those numbers, in order. The numbers in between are not of the file. */
export function ledgerOfRows(numbers: readonly number[]): ImportRowLedger {
  if (!numbers.length) return emptyLedger();
  const other: { from: number; to: number }[] = [];
  for (let i = 1; i < numbers.length; i += 1) {
    if (numbers[i] > numbers[i - 1] + 1) other.push({ from: numbers[i - 1] + 1, to: numbers[i] - 1 });
  }
  return {
    received: numbers.length,
    first_row: numbers[0],
    last_row: numbers[numbers.length - 1],
    discarded: [],
    ...(other.length ? { other_part: other } : {}),
  };
}

/** What was read of a table, without the rows the person added to it. */
export function readLedgerOf<T extends ImportRowLedger | null>(ledger: T): T {
  return ((ledger as CountedLedger | null)?.read ?? ledger) as T;
}

/**
 * The ledger of a table the AI read with the rows the person added to it: each
 * number once, wherever it falls. The numbers in between are of nobody.
 */
export function addWrittenRows(ledger: ImportRowLedger, numbers: readonly number[]): ImportRowLedger {
  const read = readLedgerOf(ledger);
  if (!numbers.length) return read;
  const counted = (n: number): boolean =>
    read.first_row !== null && read.last_row !== null && n >= read.first_row && n <= read.last_row &&
    !(read.other_part ?? []).some((r) => n >= r.from && n <= r.to);
  const added = [...new Set(numbers)].filter((n) => !counted(n)).sort((a, b) => a - b);
  if (!added.length) return read;
  const first = Math.min(read.first_row ?? added[0], added[0]);
  const last = Math.max(read.last_row ?? 0, added[added.length - 1]);
  // What is between the first and the last one and nobody has.
  const gaps = [...(read.other_part ?? [])];
  if (read.first_row !== null && read.last_row !== null) {
    if (first < read.first_row) gaps.push({ from: first, to: read.first_row - 1 });
    if (last > read.last_row) gaps.push({ from: read.last_row + 1, to: last });
  } else gaps.push({ from: first, to: last });
  const other_part = gaps
    .sort((a, b) => a.from - b.from)
    .flatMap((gap) => {
      const out: { from: number; to: number }[] = [];
      let from = gap.from;
      for (const n of added) {
        if (n < from || n > gap.to) continue;
        if (n > from) out.push({ from, to: n - 1 });
        from = n + 1;
      }
      if (from <= gap.to) out.push({ from, to: gap.to });
      return out;
    });
  const { other_part: _gaps, ...rest } = read;
  const next: CountedLedger = {
    ...rest,
    received: read.received + added.length,
    first_row: first,
    last_row: last,
    ...(other_part.length ? { other_part } : {}),
    read,
  };
  return next;
}

/** `count` rows more, read from number `from` on. A row the person added in between is not of the file. */
export function appendReadRows(ledger: ImportRowLedger | null, from: number, count: number): ImportRowLedger {
  const now = readLedgerOf(ledger) ?? emptyLedger();
  if (count <= 0) return now;
  const last = now.last_row;
  const gap = last !== null && from > last + 1 ? [{ from: last + 1, to: from - 1 }] : [];
  const other = [...(now.other_part ?? []), ...gap];
  return {
    ...now,
    received: now.received + count,
    first_row: now.first_row ?? from,
    last_row: from + count - 1,
    ...(other.length ? { other_part: other } : {}),
  };
}

/** The ledger without the rows after `after`: the ones of a batch that was not finished. */
export function dropReadRows(stored: ImportRowLedger | null, after: number): ImportRowLedger | null {
  const ledger = readLedgerOf(stored);
  if (!ledger || ledger.first_row === null || ledger.last_row === null || ledger.last_row <= after) return ledger;
  if (after < ledger.first_row) return emptyLedger();
  const { other_part, ...rest } = ledger;
  let last = after;
  const other: { from: number; to: number }[] = [];
  for (const range of other_part ?? []) {
    if (range.from > last) continue;
    if (range.to >= last) last = range.from - 1;
    else other.push(range);
  }
  const between = other.reduce((sum, r) => sum + r.to - r.from + 1, 0);
  return {
    ...rest,
    received: last - ledger.first_row + 1 - between,
    last_row: last,
    ...(other.length ? { other_part: other } : {}),
  };
}

/**
 * The ledger of a table that loses some of its rows to another one (a page
 * read again): they are counted there, not here.
 */
export function moveReadRows(stored: ImportRowLedger | null, numbers: readonly number[]): ImportRowLedger | null {
  const ledger = readLedgerOf(stored);
  if (!ledger || ledger.first_row === null || ledger.last_row === null) return ledger;
  const { first_row, last_row } = ledger;
  const apart = [...(ledger.other_part ?? []), ...ledger.discarded];
  const moved = [...new Set(numbers)].filter(
    (n) => n >= first_row && n <= last_row && !apart.some((r) => n >= r.from && n <= r.to),
  );
  if (!moved.length) return ledger;
  const other_part: { from: number; to: number }[] = [];
  const all = [...(ledger.other_part ?? []), ...moved.map((n) => ({ from: n, to: n }))].sort((a, b) => a.from - b.from);
  for (const { from, to } of all) {
    const last = other_part[other_part.length - 1];
    if (last && from === last.to + 1) last.to = to;
    else other_part.push({ from, to });
  }
  return { ...ledger, received: ledger.received - moved.length, other_part };
}

// ─── Copy ───────────────────────────────────────────────────────────────────

const batchesOf = (value: unknown): ImportAiBatch[] =>
  (Array.isArray(value) ? (value as (ImportAiBatch | null)[]) : []).filter(
    (batch): batch is ImportAiBatch => !!batch && Array.isArray(batch.pages),
  );

/** Written by hand: in a table of its own, `m<n>` (`createManualTable`), or added to one the AI read. */
const isHandWritten = (row: KeptRow): boolean => row.by_hand === true || /^m\d+$/.test(row.table_key);

/**
 * The copy of the rows of a run being confirmed, inside the step that keeps
 * its originals (`ImportSourceArchiveService.secure`, under its lock).
 */
export class ImportRowsArchive {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
  ) {}

  /**
   * What the person wrote, by file, as it is when they confirm: the tables
   * written by hand, and the rows added to a table the AI read (`ai-p…`), whose
   * page may be left out since. Nobody read them before. It also leaves their
   * count (`row_ledger`), so each one has its result like any other row; what
   * the AI read keeps its own.
   */
  async handWritten(run: ImportRowsRun): Promise<Map<number, HandWrittenRows>> {
    const where = { run_id: run.id, store_id: run.store_id };
    const tables = (await this.prisma.import_tables.findMany({
      where: { ...where, OR: [{ is_manual: true }, { is_manual: false, table_key: { startsWith: 'ai-p' } }] },
      select: { id: true, source_id: true, table_key: true, is_manual: true, locator: true, column_map: true, decided_by: true, row_ledger: true },
      orderBy: { id: 'asc' },
    })) as {
      id: bigint;
      source_id: number;
      table_key: string;
      is_manual: boolean;
      locator: string | null;
      column_map: unknown;
      decided_by: unknown;
      row_ledger: (RetryLedger & CountedLedger) | null;
    }[];
    const bySource = new Map<number, HandWrittenRows>();
    for (const table of tables) {
      // The advances of the bookings are already kept with their sheet (u6-38).
      if (isStagingTableReplaced(table) || isAdvancesTable(table)) continue;
      const columns = readColumnMap(table.column_map).filter(
        (c): c is typeof c & { column_index: number } => typeof c.column_index === 'number',
      );
      const headers = columns.map((c) => c.header ?? c.field ?? '');
      const page = documentTablePage(table);
      // A row read from a page says it in its `row_ref`; an added one, its table.
      const mine = table.is_manual ? {} : { row_ref: { contains: `:${table.table_key}:` } };
      const rows: KeptRow[] = [];
      for (let after: bigint | null = null; ; ) {
        const staged = (await this.prisma.import_staging_rows.findMany({
          where: { ...where, ...mine, table_id: table.id, ...(after === null ? {} : { id: { gt: after } }) },
          select: { id: true, row_number: true, raw: true },
          orderBy: { id: 'asc' },
          take: STAGED_PAGE,
        })) as { id: bigint; row_number: number; raw: unknown }[];
        for (const { row_number, raw: stored } of staged) {
          const raw = readRaw(stored);
          const cells = columns.map(({ column_index: i }) => String(raw.edits?.[columnRef(i)] ?? raw.cells[i] ?? ''));
          rows.push({ table_key: table.table_key, row_number, page, headers, cells, ...(table.is_manual ? {} : { by_hand: true as const }) });
        }
        if (staged.length < STAGED_PAGE) break;
        after = staged[staged.length - 1].id;
      }
      // The usual table read by the AI: nobody added a row to it, now or before.
      if (!table.is_manual && !rows.length && !table.row_ledger?.read && !table.row_ledger?.retried) continue;
      rows.sort((a, b) => a.row_number - b.row_number);
      const written = bySource.get(table.source_id) ?? { rows: [], added: [], own: [] };
      bySource.set(table.source_id, written);
      written.rows.push(...rows);
      let ledger: RetryLedger;
      if (!table.is_manual && !table.row_ledger?.retry) {
        written.added.push(...rows);
        // Read before the count existed (u6-21): its rows have no result.
        if (!table.row_ledger) continue;
        ledger = addWrittenRows(table.row_ledger, rows.map((r) => r.row_number));
      } else if (table.row_ledger?.retry) {
        // The count of the rows it retries is already there; the ones the
        // person added in the retry come after them, and nobody else has them.
        const { retried, ...now } = table.row_ledger;
        const came = retried ?? { received: now.received, last_row: now.last_row };
        const more = rows.filter((r) => r.row_number > (came.last_row ?? 0));
        if (!more.length && !retried) continue;
        written.added.push(...more);
        ledger = {
          ...now,
          received: came.received + more.length,
          first_row: now.first_row ?? more[0]?.row_number ?? null,
          last_row: more.length ? more[more.length - 1].row_number : came.last_row,
          retried: came,
        };
      } else {
        // Empty, its key still names the rows of the parent.
        if (rows.length) written.own.push(table.table_key);
        written.added.push(...rows);
        ledger = ledgerOfRows(rows.map((r) => r.row_number));
      }
      await this.prisma.import_tables.updateMany({
        where: { ...where, id: table.id },
        data: { row_ledger: ledger as unknown as Prisma.InputJsonValue },
      });
    }
    return bySource;
  }

  /**
   * Joins what was read of a file into its kept copy and reads it back (size,
   * sha256, AES256). Always the same key for a file, so confirming twice finds
   * the first one.
   */
  async secure(run: ImportRowsRun, source: ImportRowsSource, handWritten: readonly ImportReadRow[]): Promise<void> {
    const rows = [...(await this.readRows(run, source)), ...handWritten];
    if (rows.length) await this.keep(run, source, rows);
    // An earlier attempt kept a table that was emptied since then.
    else if (source.archive_rows_key) await this.dropOwn(run, source, source.archive_rows_key, null);
  }

  /**
   * A retry holds the copy of its parent (`parentKey`) and copies nothing,
   * unless the person wrote something by hand in it (another table, or rows of
   * one it brought) or a page was read again in it (u5-59): nobody else has
   * those rows, so it keeps a copy of its own with the ones of the parent and them.
   */
  async secureRetry(
    run: ImportRowsRun,
    source: ImportRowsSource,
    parentKey: string,
    { added, own }: Pick<HandWrittenRows, 'added' | 'own'>,
  ): Promise<void> {
    // What this retry read itself: the parent's batches are not here.
    const read = batchesOf(source.ai_batches).filter((b) => b.status === 'saved');
    if (added.length || read.length) {
      // A key the parent also used for another table: here it is the one of this import.
      const parents = (await this.copyOf(parentKey)).filter((row) => !own.includes(row.table_key));
      await this.keep(run, source, [
        ...(await this.readAgain(run, source, read, parents.filter((row) => !isHandWritten(row)))),
        ...parents.filter(isHandWritten),
        ...added,
      ]);
    } else if (source.archive_rows_key && source.archive_rows_key !== parentKey) {
      // An earlier attempt kept a table that was emptied since then.
      await this.dropOwn(run, source, source.archive_rows_key, parentKey);
    }
  }

  private async dropOwn(run: ImportRowsRun, source: ImportRowsSource, key: string, next: string | null): Promise<void> {
    const { complete } = await purgeImportArchiveKey(this.s3, run, key);
    if (!complete) throw new Error(`versions of ${key} left`);
    await updateImportSourcesKeepingClock(
      this.prisma,
      { id: source.id, run_id: run.id, store_id: run.store_id },
      { archive_rows_key: next },
    );
  }

  private async keep(run: ImportRowsRun, source: ImportRowsSource, rows: readonly ImportReadRow[]): Promise<void> {
    const mine = { id: source.id, run_id: run.id, store_id: run.store_id };
    const key = importRowsArchiveKey(run, source.id);
    // The intention first, like the original: no object without a row that names it.
    const claimed = await updateImportSourcesKeepingClock(
      this.prisma,
      { ...mine, archive_deleted_at: null },
      { archive_rows_key: key },
    );
    if (claimed === 0) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    const body = gzipSync(toNdjson(rows));
    if (!(await this.holds(key, body))) {
      await this.s3.putObjectEncrypted(key, body, ARCHIVE_CONTENT_TYPE);
      if (!(await this.holds(key, body))) {
        throw new Error(`rows ${key} of source ${source.id} do not match what was read (size, sha256 or AES256)`);
      }
    }
    const kept = await updateImportSourcesKeepingClock(
      this.prisma,
      { ...mine, archive_rows_key: key, archive_deleted_at: null },
      { archive_rows_key: key },
    );
    if (kept === 0) {
      // Discarded, removed or its original deleted meanwhile: whoever did it already went by.
      await purgeImportArchiveKey(this.s3, run, key);
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    }
  }

  /**
   * The rows a retry holds from its parent, never copied again; also when an
   * earlier attempt already left it with a copy of its own.
   */
  async inheritedKey(run: ImportRowsRun, source: ImportRowsSource): Promise<string | null> {
    if (source.archive_rows_key && !ownsImportArchiveKey(run, source.archive_rows_key)) return source.archive_rows_key;
    if (!source.archive_rows_key || run.parent_run_id == null) return null;
    const parent = await this.prisma.import_sources.findFirst({
      where: {
        store_id: run.store_id,
        run_id: run.parent_run_id,
        archive_key: source.archive_key,
        archive_deleted_at: null,
        archive_rows_key: { not: null },
      },
      select: { archive_rows_key: true },
    });
    return parent?.archive_rows_key ?? null;
  }

  /**
   * Every table read from a document leaves its rows with {@link writeReadBatch}:
   * the ones of the AI (`ai-p3`) and the ones of a PDF read without it (`p3`;
   * no lane reads them yet). One with rows and without a saved batch of its
   * page would load without a copy of what it read: this finds out before. A
   * retry does not carry the batches: the import that read them answers.
   */
  async assertReadKept(run: ImportRowsRun, sources: readonly Pick<ImportRowsSource, 'id' | 'sha256' | 'ai_batches'>[]): Promise<void> {
    if (run.parent_run_id != null) return;
    const tables = (await this.prisma.import_tables.findMany({
      where: {
        run_id: run.id,
        store_id: run.store_id,
        is_manual: false,
        OR: [{ table_key: { startsWith: 'p' } }, { table_key: { startsWith: 'ai-p' } }],
      },
      select: { source_id: true, table_key: true, row_count: true, row_ledger: true },
    })) as { source_id: number; table_key: string; row_count: number | null; row_ledger: ImportRowLedger | null }[];
    const read = new Map<number, ImportAiBatch[]>();
    for (const { source_id, table_key, row_count, row_ledger } of tables) {
      const page = documentTablePage({ table_key, is_manual: false, locator: null });
      if (page === null) continue;
      const ai = table_key.startsWith('ai-');
      // Emptied, or only with rows the person added: nothing of it was read.
      if (ai && (readLedgerOf(row_ledger)?.received ?? row_count ?? 0) === 0) continue;
      const source = sources.find((s) => s.id === source_id);
      let batches = read.get(source_id);
      if (!batches) {
        const { inherited, own } = source ? await this.batchesFor(run, source) : { inherited: [], own: [] };
        batches = [...inherited, ...own];
        read.set(source_id, batches);
      }
      if (!ai && !batches.length && run.split_group_id) continue;
      if (batches.some((b) => b.status === 'saved' && b.pages.includes(page))) continue;
      throw new ImportReadRowsGoneError(`the rows read in table ${table_key} of source ${source_id} were not kept`);
    }
  }

  async isThere(key: string): Promise<boolean> {
    const head = await this.s3.headObjectMeta(key);
    return (head?.contentLength ?? 0) > 0;
  }

  /** The kept rows of a file. No AI, no staging: only the copy. */
  async read(key: string): Promise<ImportReadRow[]> {
    return (await this.copyOf(key)).map(({ by_hand: _byHand, ...row }) => row);
  }

  // ─── Internals ──────────────────────────────────────────────────────────

  private async copyOf(key: string): Promise<KeptRow[]> {
    return fromNdjson(gunzipSync(await this.s3.downloadFile(key)));
  }

  private async holds(key: string, body: Buffer): Promise<boolean> {
    const head = await this.s3.headObjectMeta(key);
    if (!head || head.serverSideEncryption !== 'AES256' || head.contentLength !== body.length) return false;
    const read = await this.s3.hashObject(key, head.versionId ?? undefined);
    return read.size === body.length && read.sha256 === createHash('sha256').update(body).digest('hex');
  }

  /**
   * What the document lane read of the file. A page read again replaces what
   * it had; a batch that was never finished has no say.
   */
  private async readRows(run: ImportRowsRun, source: ImportRowsSource): Promise<ImportReadRow[]> {
    const { inherited, own, kept } = await this.batchesFor(run, source);
    let rows: ImportReadRow[];
    try {
      rows = await this.joined(run, inherited, []);
      if (!inherited.length) return await this.joined(run, own, rows);
    } catch (error) {
      if (!isS3NotFoundError(error)) throw error;
      // The other part already loaded and its working copies went away.
      if (!kept) throw this.gone(source);
      rows = (await this.copyOf(kept)).filter((row) => !isHandWritten(row));
      if (!inherited.length) return rows;
    }
    // What this part read again after the cut goes over it.
    return this.readAgain(run, source, own, rows);
  }

  /** `rows` with what those batches read over them. */
  private async readAgain(
    run: Owner,
    source: Pick<ImportRowsSource, 'id'>,
    batches: readonly ImportAiBatch[],
    rows: readonly ImportReadRow[],
  ): Promise<ImportReadRow[]> {
    try {
      return await this.joined(run, batches, rows);
    } catch (error) {
      throw isS3NotFoundError(error) ? this.gone(source) : error;
    }
  }

  private gone(source: Pick<ImportRowsSource, 'id'>): ImportReadRowsGoneError {
    return new ImportReadRowsGoneError(`rows read from source ${source.id} are not in imports/ any more`);
  }

  /** `rows` with the ones of the saved batches, in the order they were read. */
  private async joined(run: Owner, batches: readonly ImportAiBatch[], rows: readonly ImportReadRow[]): Promise<ImportReadRow[]> {
    const saved = batches.filter((b) => b.status === 'saved');
    let all = [...rows];
    for (let i = 0; i < saved.length; i += READ_CONCURRENCY) {
      const slice = saved.slice(i, i + READ_CONCURRENCY);
      const read = await Promise.all(
        slice.map(async (b) => fromNdjson(await this.s3.downloadFile(importReadBatchKey(run, b.dedup_id)))),
      );
      slice.forEach((batch, at) => {
        if (batch.mode !== 'reread') {
          all.push(...read[at]);
          return;
        }
        // The lost pages of a reread that read only some keep what they had.
        const again = new Set<number | null>(batch.pages);
        all = [...all.filter((row) => !again.has(row.page)), ...read[at].filter((row) => again.has(row.page))];
      });
    }
    return all;
  }

  /**
   * The batches that say what was read of the file. «Dividir» leaves them in
   * part 1, the one analyzed: part 2 starts from those (`inherited`) and what
   * it reads again later, saved, replaces them page by page. A reread of part 2
   * is never of part 1. `kept`: the copy of the other part, if it already loaded.
   */
  private async batchesFor(
    run: ImportRowsRun,
    source: Pick<ImportRowsSource, 'id' | 'sha256' | 'ai_batches'>,
  ): Promise<{ inherited: ImportAiBatch[]; own: ImportAiBatch[]; kept: string | null }> {
    const own = batchesOf(source.ai_batches);
    if (!run.split_group_id) return { inherited: [], own, kept: null };
    const parts = await this.samePartsOf(run, source);
    const kept = parts.find((p) => p.archive_rows_key)?.archive_rows_key ?? null;
    // Part 1 was there before the cut: its id is the lower one.
    const from = parts.find((p) => p.run_id < run.id && batchesOf(p.ai_batches).length > 0);
    let inherited = batchesOf(from?.ai_batches);
    // A page that part read again once divided is only of that part.
    const cut = inherited.some((b) => b.mode === 'reread') ? await this.dividedAt(run, source) : null;
    if (cut) inherited = inherited.filter((b) => !(b.mode === 'reread' && b.accepted_at && new Date(b.accepted_at) > cut));
    return { inherited, own, kept };
  }

  /** When «Dividir» made the part 2: its first table of the file is born in the cut (its run keeps the date of part 1). */
  private async dividedAt(run: ImportRowsRun, source: Pick<ImportRowsSource, 'id'>): Promise<Date | null> {
    const first = await this.prisma.import_tables.findFirst({
      where: { run_id: run.id, store_id: run.store_id, source_id: source.id },
      select: { created_at: true },
      orderBy: { id: 'asc' },
    });
    return first?.created_at ?? null;
  }

  private async samePartsOf(
    run: ImportRowsRun,
    source: Pick<ImportRowsSource, 'sha256'>,
  ): Promise<{ run_id: number; ai_batches: unknown; archive_rows_key: string | null }[]> {
    const runs = await this.prisma.import_runs.findMany({
      where: { store_id: run.store_id, split_group_id: run.split_group_id, id: { not: run.id } },
      select: { id: true },
    });
    return this.prisma.import_sources.findMany({
      where: { store_id: run.store_id, sha256: source.sha256, run_id: { in: runs.map((r) => r.id) }, archive_deleted_at: null },
      select: { run_id: true, ai_batches: true, archive_rows_key: true },
      orderBy: { id: 'asc' },
    });
  }
}
