import { gzipSync } from 'node:zlib';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { PlatformAlertService } from '@common/platform-alerts/platform-alert.service';
import { S3Service } from '@common/services/s3.service';
import { importRunArchivePrefix, ownsImportArchiveKey, purgeImportArchiveKey } from '../cleanup/import-archive-key';
import { purgeS3Versions } from '../cleanup/import-s3-purge';
import { tellStoreFilesLeft } from '../cleanup/import-store-purge';
import { isSplitAiBatch, type ImportAiBatch } from '../contracts/imports-contract';
import { documentTablePage } from '../extract/document/document-check.types';
import { ImportExtractError } from '../extract/tabular/tabular-limits';
import { buildHeaderNames } from '../normalize/layout-detection';
import { isStagingTableReplaced } from '../staging/staging.types';
import { readColumnMap } from '../staging/staging-layout';
import { ImportArchiveIndexer, importArchiveSecret, maskArchiveColumns, maskArchiveLabel } from './import-archive-index';
import { ImportArchiveReader, archiveCells, hasArchiveContent, type ArchiveFilePart, type ArchiveRow } from './import-archive-reader';
import type { ImportReadRow } from './import-rows-archive';
import {
  IMPORT_ARCHIVE_MAX_UNREADABLE,
  IMPORT_ARCHIVE_NOT_FULLY_READ,
  IMPORT_ARCHIVE_ORIGINAL_KEY,
  ImportArchiveGoneError,
  ImportArchiveRepository,
  type ArchiveCursor,
  type ArchiveHead,
  type ArchiveRun,
  type ArchiveSource,
  type ArchiveTable,
} from './import-archive.repository';

/** Rows of an S3 object. */
export const IMPORT_ARCHIVE_CHUNK_ROWS = 500;
const CHUNK_CONTENT_TYPE = 'application/gzip';
/** Times one job looks again at a run whose results changed while it wrote. */
const MAX_ROUNDS = 5;
/** Deliveries in a row that died without a word (the worker ran out of memory) before the platform is told. */
export const IMPORT_ARCHIVE_ALERT_DEATHS = 3;

export type ImportArchiveOutcome = 'complete' | 'chained' | 'failed' | 'skipped';

/** The worker is closing or the job is long: the next delivery goes on from the last chunk. */
class ArchiveStop extends Error {}
class ArchiveSecretMissingError extends Error {}
/** What was read is not what the analysis received. */
class ArchiveRowCountError extends Error {}

/** A file that could not be read, and why. */
interface Unreadable {
  source: ArchiveSource;
  reason: string;
  message: string;
}

/** The file is not where it was kept. */
const MISSING = 'original_missing';

/**
 * Why an original cannot be read however many times it is tried; `null` for the
 * rest (S3 or the database down, a deploy), which ends by itself.
 */
function unreadableReason(error: unknown): string | null {
  if (error instanceof ImportExtractError) return error.reason === 'cancelled' ? null : error.reason;
  if (error instanceof ArchiveRowCountError) return 'row_count';
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'NoSuchKey' || name === 'NotFound' ? MISSING : null;
}

/**
 * `imports-archive/<org>/<store>/<public_id>/tables/<source_id>/<table_key>/<chunk>.ndjson.gz`,
 * next to the originals of the run: whoever deletes one prefix deletes both.
 */
export const importArchiveChunkKey = (
  run: Pick<ArchiveRun, 'organization_id' | 'store_id' | 'public_id'>,
  sourceId: number,
  tableKey: string,
  chunk: number,
): string => `${importRunArchivePrefix(run)}tables/${sourceId}/${tableKey}/${chunk}.ndjson.gz`;

/**
 * Historical archive of an import (§18.2, D21, S25; u6-02). Once the load
 * ended and the result of every row is known, keeps each table whole as it
 * came: every row and column, loaded or not, of hidden sheets and of the
 * columns without a field in Vendix.
 *
 * Como dueño de una tienda, quiero que todo lo que traía mi archivo quede
 * guardado con lo que pasó con cada fila, para no volver a abrir el sistema
 * anterior aunque Vendix no tenga dónde poner un dato.
 *
 * - The rows go to S3 (NDJSON, gzip, encrypted, {@link IMPORT_ARCHIVE_CHUNK_ROWS}
 *   per object): the first line has the columns, the next ones `{ n, c }`
 *   (row of the file and its cells), plus `r` with the numbers whose format
 *   shows them cut. Object 0 also has the `name` of the
 *   sheet as it came and in `head` what it had above the table (titles and
 *   its header row).
 * - Postgres has one `import_archives` per table and one entry per row, with
 *   its date, number, total, state and the HMAC of the document and of each
 *   word of the name of its third party.
 * - Object first, index after, chunk by chunk: a dead worker goes on from the
 *   last indexed chunk, and writing one twice changes nothing.
 * - A failure never touches the load: the run stays `completed`, its
 *   `archive_status` says `failed`, the platform is told and the reconciler
 *   tries again. An original that cannot be read leaves its reason in the
 *   archive, and after {@link IMPORT_ARCHIVE_MAX_UNREADABLE} times in a row it
 *   waits until the import changes; the other files are archived all the same.
 * - A retry shares the original of its import: it only updates the state of
 *   those rows there. The rows somebody wrote by hand in the retry are of no
 *   other file, so it does archive those.
 */
@Injectable()
export class ImportArchiveWriterService {
  private readonly logger = new Logger(ImportArchiveWriterService.name);
  private readonly reader: ImportArchiveReader;
  /**
   * Where each run stopped writing its states. A million rows take several
   * turns and each one would start again; another worker just does so. With
   * the files that could not be read: they are not read again for it, and
   * their failure is noted once, when the states end.
   */
  private readonly halfway = new Map<number, { version: string; next: ArchiveCursor; unreadable: Unreadable[] }>();
  /** Times the states of each run started over because its row changed in between. */
  private readonly restarts = new Map<number, number>();

  constructor(
    private readonly repo: ImportArchiveRepository,
    private readonly s3: S3Service,
    @Optional() private readonly alerts?: PlatformAlertService,
  ) {
    this.reader = new ImportArchiveReader(s3);
  }

  /**
   * `stop`: asked after each new chunk (a deploy, or a job that is taking too
   * long), so every delivery goes at least one further. `deaths`: deliveries
   * before this one that ended without a word.
   */
  async execute(ref: { id: number; store_id: number }, stop: () => boolean = () => false, deaths = 0): Promise<ImportArchiveOutcome> {
    const run = await this.repo.run(ref);
    if (!run) {
      this.halfway.delete(ref.id);
      this.restarts.delete(ref.id);
    }
    if (!run || run.archive_status === null || run.archive_status === 'complete') return 'skipped';
    if (deaths >= IMPORT_ARCHIVE_ALERT_DEATHS) {
      this.tell(run, 'IMPORT_ARCHIVE_INTERRUPTED', 'El archivo histórico de una importación se corta siempre antes de terminar', `Se cortó ${deaths} veces seguidas. La carga sí terminó y se sigue intentando.`);
    }
    try {
      for (let round = 0; round < MAX_ROUNDS; round += 1) {
        // The import changed: what could not be read before is tried again from the start.
        if (round > 0 || run.archive_status === 'pending') await this.repo.forgetUnreadable(run);
        const left = this.halfway.get(run.id);
        this.halfway.delete(run.id);
        const resumed = left ? await this.repo.begin(run, left.version) : null;
        if (left && !resumed) {
          const times = (this.restarts.get(run.id) ?? 0) + 1;
          this.restarts.set(run.id, times);
          this.logger.warn(`[ImportArchive] run=${run.public_id}: its import changed, its states start over (${times})`);
        }
        const version = resumed ?? (await this.repo.begin(run));
        if (version === null) return 'skipped';
        const unreadable = resumed && left?.unreadable.length ? left.unreadable : await this.write(run, stop);
        const next = await this.repo.syncStates(run, stop, resumed && left ? left.next : null);
        if (next) {
          this.halfway.set(run.id, { version, next, unreadable });
          return 'chained';
        }
        this.restarts.delete(run.id);
        // Not when it went back to `pending` meanwhile: its results changed again.
        if (unreadable.length > 0) {
          if (await this.unreadable(run, unreadable)) return 'failed';
        } else if (await this.repo.move(run, ['writing'], 'complete')) return 'complete';
      }
      // Still `pending`: the same job goes on later.
      return 'chained';
    } catch (error) {
      if (error instanceof ArchiveStop) return 'chained';
      if (error instanceof ImportArchiveGoneError) return 'skipped';
      await this.failed(run, error);
      return 'failed';
    }
  }

  /** `false` when its results changed meanwhile: it is tried again at once. */
  private async unreadable(run: ArchiveRun, files: readonly Unreadable[]): Promise<boolean> {
    const times: number[] = [];
    for (const { source, reason, message } of files) {
      this.logger.error(`[ImportArchive] run=${run.public_id} source=${source.id}: ${message}`);
      times.push(await this.repo.noteUnreadable(run, source.id, nameOf(source.file_name), reason));
    }
    if (!(await this.repo.move(run, ['writing'], 'failed'))) return false;
    const least = Math.min(...times);
    if (least <= IMPORT_ARCHIVE_MAX_UNREADABLE) {
      const kept = files.some((f) => f.reason === MISSING)
        ? 'El archivo guardado no está en su lugar: hay que buscarlo en las versiones de S3.'
        : 'El original sigue guardado.';
      const next =
        least < IMPORT_ARCHIVE_MAX_UNREADABLE
          ? ''
          : ` Ya se intentó ${least} veces seguidas: no se intenta más hasta que la importación cambie. ${kept}`;
      this.tell(run, 'IMPORT_ARCHIVE_FAILED', FAILED_TITLE, `${files[0].message.slice(0, 300)}${next}`);
    }
    return true;
  }

  private async failed(run: ArchiveRun, error: unknown): Promise<void> {
    const message = String((error as Error)?.message ?? error);
    this.logger.error(`[ImportArchive] run=${run.public_id}: ${message}`);
    // Before it says `failed`: with the mark of an earlier attempt it would read as finished.
    // And after the half-written tables: a document half-read is not such a mark.
    await this.repo.failOpen(run);
    await this.repo.doubtUnreadable(run);
    await this.repo.move(run, ['writing', 'pending'], 'failed');
    const secret = error instanceof ArchiveSecretMissingError;
    if (secret) {
      this.tell(run, 'IMPORT_ARCHIVE_SECRET_MISSING', 'Falta IMPORT_ARCHIVE_SECRET: el importador no puede guardar el archivo histórico', message);
    } else {
      this.tell(run, 'IMPORT_ARCHIVE_FAILED', FAILED_TITLE, message);
    }
  }

  private tell(run: ArchiveRun, errorType: string, title: string, message: string): void {
    this.alerts?.capture({
      source: 'job',
      process: 'import-apply · archivo histórico',
      errorType,
      severity: 'critical',
      title,
      message: message.slice(0, 500),
      details: { run_id: run.id },
      storeId: run.store_id,
      organizationId: run.organization_id,
      groupKey: errorType.toLowerCase().replace(/_/g, '-'),
      context: { module: 'Importador', action: 'guardar el archivo histórico (D21)', origin: 'job:import-archive' },
    });
  }

  // ─── What each file has ─────────────────────────────────────────────────

  /** Answers the files that cannot be read: the others are written all the same. */
  private async write(run: ArchiveRun, stop: () => boolean): Promise<Unreadable[]> {
    const unreadable: Unreadable[] = [];
    for (const source of await this.repo.sources(run)) {
      if (source.archive_deleted_at) {
        // What an earlier attempt left half-written never says that it is still being written, nor that it is tried again.
        await this.repo.failOpen(run, source.id);
        await this.repo.forgetUnreadable(run, source.id);
        continue;
      }
      if (await this.repo.isSourceArchived(run, source.id)) continue;
      const secret = importArchiveSecret();
      if (!secret) throw new ArchiveSecretMissingError('IMPORT_ARCHIVE_SECRET is not set');
      const file = new SourceArchive(this.repo, this.s3, run, source, secret, stop, this.alerts);
      try {
        if (run.parent_run_id === null) await this.writeSource(run, source, file);
        else await this.writeAddedByHand(run, source, file);
      } catch (error) {
        if (error instanceof ArchiveStop || error instanceof ImportArchiveGoneError) throw error;
        // Its owner deleted the original meanwhile: there is nothing left to read.
        const deleted = await this.repo.originalDeleted(run, source.id);
        const reason = deleted ? null : unreadableReason(error);
        if (!deleted && reason === null) throw error;
        await this.repo.failOpen(run, source.id);
        if (reason !== null) unreadable.push({ source, reason, message: String((error as Error)?.message ?? error) });
        else await this.repo.forgetUnreadable(run, source.id);
        continue;
      }
      await file.close();
    }
    return unreadable;
  }

  private async writeSource(run: ArchiveRun, source: ArchiveSource, file: SourceArchive): Promise<void> {
    const all = await this.repo.tables(run, source.id);
    const tables = all.filter((t) => !isStagingTableReplaced(t));
    // A corrected file took the place of this one: that is the one of the import.
    if (all.length > 0 && tables.length === 0) return;
    const siblings = await this.repo.siblingTables(run, source);
    const copy = source.archive_rows_key ? await this.reader.copy(source.archive_rows_key) : new Map<string, ImportReadRow[]>();
    for (const [key, rows] of copy) {
      const table = tables.find((t) => t.table_key === key);
      if (!table && (all.some((t) => t.table_key === key) || siblings.some((t) => t.table_key === key))) continue;
      await this.writeCopy(file, source, table ?? null, key, rows);
    }
    const read = new Set<string>(copy.keys());
    const parts = source.archive_key
      ? await this.reader.original(source.archive_key, source, run.store_id, undefined, run.id)
      : null;
    if (parts) {
      const inFile = (t: ArchiveTable) => !read.has(t.table_key);
      const sheets = new Sheets(run, all.filter(inFile), siblings.filter(inFile), file);
      try {
        for await (const part of parts) await sheets.push(part);
      } catch (error) {
        // The analysis could not read it either: the archive says so, with its original.
        if (!(error instanceof ImportExtractError) || all.length > 0) throw error;
        // A table it had already begun is not whole, and nobody goes on with it: its rows are in the original.
        await file.discardUnfinished();
        await file.original();
        return;
      }
      sheets.assertRead();
    }
    // Its rows are in its copy, if somebody read it: without one, or with pages left, the original says the rest.
    const unread = parts ? parts.left_out || (parts.free_text && !hasDocumentRows(copy)) : copy.size === 0;
    if (source.archive_key && (unread || source.pages_pending.length > 0 || hasPages(source.pages_failed_ai) || hasLeftOutPages(source.ai_batches))) {
      await file.original();
    }
  }

  /** In a retry, only what the person wrote in it: the rest is in the archive of its import. */
  private async writeAddedByHand(run: ArchiveRun, source: ArchiveSource, file: SourceArchive): Promise<void> {
    if (!source.archive_rows_key || !ownsImportArchiveKey(run, source.archive_rows_key)) return;
    const tables = await this.repo.tables(run, source.id);
    for (const [key, rows] of await this.reader.copy(source.archive_rows_key)) {
      const table = tables.find((t) => t.table_key === key);
      if (!table || isStagingTableReplaced(table)) continue;
      const ledger = table.row_ledger;
      const brought = ledger?.retry ? ((ledger.retried ?? ledger).last_row ?? 0) : 0;
      // The copy also has rows of its import that were not retried: those have no result here.
      const counted = await this.repo.rowsWithResult(run, source.id, key, brought);
      const added = rows.filter((r) => counted.has(r.row_number));
      if (added.length) await this.writeCopy(file, source, table, key, added, false);
    }
  }

  private async writeCopy(
    file: SourceArchive,
    source: ArchiveSource,
    table: ArchiveTable | null,
    key: string,
    rows: readonly ImportReadRow[],
    whole = true,
  ): Promise<void> {
    const ledger = whole ? (table?.row_ledger ?? null) : null;
    const mine = ledger ? rows.filter((r) => isOwnRow(ledger, r.row_number)) : [...rows];
    if (ledger && mine.length !== ledger.received) throw rowCountError(source.id, key, ledger.received, mine.length);
    if (!mine.length) return;
    mine.sort((a, b) => a.row_number - b.row_number);
    const sink = file.table(headOf(source.id, key, table, table?.locator ?? source.file_name), false);
    sink.header = mine[0].headers;
    for (const row of mine) {
      await sink.push({ n: row.row_number, c: archiveCells(row.cells), ...(row.page === null ? {} : { p: row.page }) });
    }
    await sink.end();
  }
}

/** Rows the document lane read, not the ones written by hand. */
const hasDocumentRows = (copy: ReadonlyMap<string, ImportReadRow[]>): boolean =>
  [...copy].some(([table_key, rows]) => rows.length > 0 && documentTablePage({ table_key, is_manual: false, locator: null }) !== null);
/**
 * Pages the person left out before or after reading them (a range, «Continuar
 * con lo leído», «Excluir página»): their last batch was never saved. One cut
 * in halves was read by them, and a reread that failed keeps what the page had.
 * `isExcludedPage` is not enough: a page whose last batch failed or never ended
 * was not read either, and when in doubt the archive leads to the original.
 */
function hasLeftOutPages(value: unknown): boolean {
  const last = new Map<number, ImportAiBatch>();
  for (const batch of Array.isArray(value) ? (value as (ImportAiBatch | null)[]) : []) {
    if (!batch || !Array.isArray(batch.pages) || isSplitAiBatch(batch)) continue;
    if (batch.mode === 'reread' && batch.status !== 'saved' && batch.status !== 'excluded') continue;
    for (const page of batch.pages) last.set(page, batch);
  }
  return [...last.values()].some((batch) => batch.status !== 'saved');
}
const FAILED_TITLE = 'El importador no pudo guardar el archivo histórico de una importación (la carga sí terminó)';
/** `import_archives.name` of a sheet or a file. */
const nameOf = (text: string): string => maskArchiveLabel(text).slice(0, 255);
const hasPages = (value: unknown): boolean => Array.isArray(value) && value.length > 0;

function headOf(sourceId: number, key: string, table: ArchiveTable | null, name: string): Omit<ArchiveHead, 'columns'> {
  return {
    source_id: sourceId,
    table_key: key,
    kind: table?.target_key ?? table?.deferred_kind ?? table?.unsupported_kind ?? 'unknown',
    source_system: table?.source_system ?? null,
    name,
  };
}

const inRanges = (ranges: readonly { from: number; to: number }[] | undefined, n: number): boolean =>
  !!ranges?.some((r) => n >= r.from && n <= r.to);

/** A row the table received, and not one of the other part of «Dividir». */
function isOwnRow(ledger: NonNullable<ArchiveTable['row_ledger']>, n: number): boolean {
  if (ledger.first_row === null || ledger.last_row === null) return false;
  return n >= ledger.first_row && n <= ledger.last_row && !inRanges(ledger.other_part, n);
}

const rowCountError = (sourceId: number, key: string, received: number, archived: number): Error =>
  new ArchiveRowCountError(`IMPORT_ARCHIVE_ROW_COUNT: source ${sourceId} table ${key} received ${received} rows and ${archived} were read to archive`);

// ─── From the rows of a sheet to its tables ─────────────────────────────────

interface Span {
  table: ArchiveTable;
  /** Of this run; `false`: only the other part of «Dividir» has it. */
  mine: boolean;
  /** Rows of the table in the file, whichever part has them. */
  first: number;
  last: number;
  read: number;
  /** The other part of «Dividir» has rows of it too. */
  shared: boolean;
  sink?: TableSink;
}

/** One sheet being read: its rows come in order. */
interface Sheet {
  spans: Span[];
  /** Rows above the next table: titles and its header. */
  above: ArchiveRow[];
  /** What the analysis did not register: the sheet is archived as it is. */
  loose: { head: Omit<ArchiveHead, 'columns'>; sink?: TableSink; above: ArchiveRow[]; blanks: ArchiveRow[] } | null;
  /** Nothing of it goes here. */
  skip: boolean;
}

/**
 * Gives each row of the original to the table that received it
 * (`import_tables.row_ledger`), with its number. A row with a value that no
 * table received (above a table, or past the last one because only a column
 * beyond the cap of the analysis has data) is never left out.
 */
class Sheets {
  private readonly sheets = new Map<string, Sheet>();
  private readonly seen = new Set<ArchiveTable>();

  constructor(
    private readonly run: ArchiveRun,
    private readonly own: readonly ArchiveTable[],
    private readonly siblings: readonly ArchiveTable[],
    private readonly file: SourceArchive,
  ) {}

  async push(part: ArchiveFilePart): Promise<void> {
    let sheet = this.sheets.get(part.raw_key);
    if (!sheet) {
      sheet = this.open(part);
      this.sheets.set(part.raw_key, sheet);
    }
    if (!sheet.skip) {
      for (const row of part.rows) {
        if (sheet.loose) await this.pushLoose(sheet.loose, row, part);
        else await this.pushRow(sheet, row, part);
      }
    }
    if (!part.done) return;
    for (const span of sheet.spans) await this.endSpan(span, part);
    if (sheet.loose) await this.endLoose(sheet.loose, part);
    this.sheets.set(part.raw_key, { spans: [], above: [], loose: null, skip: true });
  }

  /** Every table the analysis read has to be in the file. */
  assertRead(): void {
    for (const table of this.own) {
      const received = table.row_ledger?.received ?? 0;
      if (!this.seen.has(table) && received > 0 && !isStagingTableReplaced(table)) {
        throw rowCountError(table.source_id, table.table_key, received, 0);
      }
    }
  }

  private open(part: ArchiveFilePart): Sheet {
    const key = part.raw_key.replace(/\./g, '-');
    const ofSheet = (t: ArchiveTable) =>
      t.table_key === key || (t.table_key.startsWith(`${key}-t`) && /^\d+$/.test(t.table_key.slice(key.length + 2)));
    const own = this.own.filter(ofSheet);
    const live = own.filter((t) => !isStagingTableReplaced(t));
    const siblings = this.siblings.filter((t) => ofSheet(t) && !isStagingTableReplaced(t));
    own.forEach((t) => this.seen.add(t));
    if ((own.length > 0 && live.length === 0) || (own.length === 0 && siblings.length > 0)) {
      return { spans: [], above: [], loose: null, skip: true };
    }
    const spans = new Map<string, Span>();
    for (const table of [...live, ...siblings]) {
      const { first_row, last_row } = table.row_ledger ?? {};
      if (typeof first_row !== 'number' || typeof last_row !== 'number') continue;
      const span = spans.get(table.table_key);
      if (span) {
        span.first = Math.min(span.first, first_row);
        span.last = Math.max(span.last, last_row);
        span.shared = true;
      } else {
        spans.set(table.table_key, { table, mine: live.includes(table), first: first_row, last: last_row, read: 0, shared: false });
      }
    }
    if (spans.size > 0) {
      return { spans: [...spans.values()].sort((a, b) => a.first - b.first), above: [], loose: null, skip: false };
    }
    // Only its first part keeps what no table of the divided file has.
    if (this.run.split_part !== null && this.run.split_part > 1) return { spans: [], above: [], loose: null, skip: true };
    const table = live[0] ?? null;
    return {
      spans: [],
      above: [],
      loose: { head: headOf(this.file.source.id, table?.table_key ?? key, table, part.locator), above: [], blanks: [] },
      skip: false,
    };
  }

  private async pushRow(sheet: Sheet, row: ArchiveRow, part: ArchiveFilePart): Promise<void> {
    const span = sheet.spans.find((s) => row.n <= s.last);
    if (!span) {
      // Past the last table: only a column nobody read has something there.
      const last = sheet.spans[sheet.spans.length - 1];
      // Of a divided file, whoever has that table keeps it; the first part, when both do.
      if (hasArchiveContent(row) && last.mine && (!last.shared || this.run.split_part === 1)) {
        await this.sinkOf(sheet, last, part).push(row);
      }
      return;
    }
    if (row.n < span.first) {
      if (hasArchiveContent(row)) sheet.above.push(row);
      return;
    }
    if (!span.mine) {
      sheet.above = [];
      return;
    }
    const sink = this.sinkOf(sheet, span, part);
    if (!isOwnRow(span.table.row_ledger as NonNullable<ArchiveTable['row_ledger']>, row.n)) return;
    span.read += 1;
    await sink.push(row);
  }

  private sinkOf(sheet: Sheet, span: Span, part: ArchiveFilePart): TableSink {
    if (span.sink) {
      if (part.headers) span.sink.header = part.headers;
      return span.sink;
    }
    const { table } = span;
    const sink = this.file.table(headOf(this.file.source.id, table.table_key, table, part.locator), part.rendered);
    sink.head = sheet.above;
    sink.header = part.headers ?? headerOf(table, sheet.above);
    sheet.above = [];
    span.sink = sink;
    return sink;
  }

  private async endSpan(span: Span, part: ArchiveFilePart): Promise<void> {
    if (!span.mine) return;
    const received = span.table.row_ledger?.received ?? 0;
    if (span.read !== received) throw rowCountError(this.file.source.id, span.table.table_key, received, span.read);
    if (span.sink && part.headers) span.sink.header = part.headers;
    await span.sink?.end();
  }

  /** The first row with something is the header; the blank ones only count between two with data. */
  private async pushLoose(loose: NonNullable<Sheet['loose']>, row: ArchiveRow, part: ArchiveFilePart): Promise<void> {
    if (!loose.sink) {
      if (!row.c.length) {
        // Only figures the sheet does not show: they name no column.
        if (hasArchiveContent(row)) loose.above.push(row);
        return;
      }
      loose.sink = this.file.table(loose.head, part.rendered);
      loose.sink.head = loose.above;
      if (!part.headers) {
        loose.sink.head = [...loose.above, row];
        loose.sink.header = row.c;
        return;
      }
    }
    if (part.headers) loose.sink.header = part.headers;
    if (!hasArchiveContent(row)) {
      loose.blanks.push(row);
      return;
    }
    for (const blank of loose.blanks) await loose.sink.push(blank);
    loose.blanks = [];
    await loose.sink.push(row);
  }

  private async endLoose(loose: NonNullable<Sheet['loose']>, part: ArchiveFilePart): Promise<void> {
    if (!loose.sink && loose.above.length) {
      loose.sink = this.file.table(loose.head, part.rendered);
      for (const row of loose.above) await loose.sink.push(row);
    }
    await loose.sink?.end();
  }
}

/** Names of the columns: the row right above the data, when the analysis read its names there. */
function headerOf(table: ArchiveTable, above: readonly ArchiveRow[]): string[] {
  const mapped: string[] = [];
  for (const { column_index, header } of readColumnMap(table.column_map)) {
    if (typeof column_index === 'number' && typeof header === 'string' && header) mapped[column_index] = header;
  }
  const names = Array.from(mapped, (name) => name ?? '');
  const row = [...above].reverse().find(({ c }) => c.length > 0)?.c ?? [];
  const known = new Set(names.filter(Boolean).map(headerKey));
  if (row.some((cell) => cell.trim() !== '' && known.has(headerKey(cell)))) return row;
  // The purge took the names: a row with more than a title is the header.
  if (known.size === 0) return row.filter((cell) => cell.trim() !== '').length > 1 ? row : [];
  return names;
}

// ─── Writing ────────────────────────────────────────────────────────────────

type ChunkRow = ArchiveRow & { p?: number };

/** The archives of one file: complete only when the whole file is. */
class SourceArchive {
  private readonly done = new Map<number, { rows: number; columns: { name: string }[] }>();

  constructor(
    readonly repo: ImportArchiveRepository,
    readonly s3: S3Service,
    readonly run: ArchiveRun,
    readonly source: ArchiveSource,
    readonly secret: string,
    readonly stop: () => boolean,
    private readonly alerts?: PlatformAlertService,
  ) {}

  table(head: Omit<ArchiveHead, 'columns'>, rendered: boolean): TableSink {
    return new TableSink(this, head, rendered);
  }

  /**
   * Takes out the tables this file left half-written, their objects first: S3
   * down leaves the row that names them for the next attempt.
   */
  async discardUnfinished(): Promise<void> {
    for (const { id, table_key } of await this.repo.unfinished(this.run, this.source.id)) {
      if (this.done.has(id)) continue;
      const prefix = `${importRunArchivePrefix(this.run)}tables/${this.source.id}/${table_key}/`;
      const { complete } = await purgeS3Versions(this.s3, prefix);
      if (!complete) throw new Error(`versions left under ${prefix}`);
      await this.repo.drop(this.run, id);
    }
  }

  /**
   * After a chunk that left no row in the index (S3 or the database failed, or
   * its only row was taken as the header): with the store or the import
   * gone, whoever deleted its files may have passed before this one arrived.
   */
  async assertThere(key: string): Promise<void> {
    if (await this.repo.run(this.run)) return;
    try {
      await purgeImportArchiveKey(this.s3, this.run, key);
    } catch (error) {
      tellStoreFilesLeft({ id: this.run.store_id, organization_id: this.run.organization_id }, key, error, this.alerts);
    }
    throw new ImportArchiveGoneError();
  }

  /** A document that was not read whole is also an entry that leads to its original. */
  async original(): Promise<void> {
    await this.repo.forgetUnreadable(this.run, this.source.id);
    const { id } = await this.repo.open(this.run, {
      source_id: this.source.id,
      table_key: IMPORT_ARCHIVE_ORIGINAL_KEY,
      kind: 'document',
      source_system: null,
      name: nameOf(this.source.file_name),
      columns: [],
    });
    await this.repo.insertEntries(this.run, id, [
      {
        row_number: 1,
        chunk: null,
        reason: IMPORT_ARCHIVE_NOT_FULLY_READ,
        entry_date: null,
        document_number: null,
        document_prefix: null,
        document_hmac: null,
        name_hmacs: null,
        total: null,
      },
    ]);
    this.done.set(id, { rows: 1, columns: [] });
  }

  async finished(id: number, rows: number, columns: { name: string }[], key: string): Promise<void> {
    const indexed = await this.repo.countEntries(this.run, id);
    if (indexed !== rows) throw rowCountError(this.source.id, key, rows, indexed);
    this.done.set(id, { rows, columns });
  }

  async close(): Promise<void> {
    await this.repo.forgetUnreadable(this.run, this.source.id);
    await this.repo.closeSource(this.run, this.source.id, this.done);
  }
}

/** The rows of one table, by chunks. */
class TableSink {
  /** Names of the columns; empty = they had none. */
  header: readonly string[] = [];
  /** What the sheet had above the table. */
  head: ArchiveRow[] = [];
  private rows: ChunkRow[] = [];
  private width = 0;
  private total = 0;
  private chunk = 0;
  private opened: { id: number; chunks: Set<number> } | null = null;
  private indexer: ImportArchiveIndexer | null = null;
  /** Columns `indexer` knows: a JSON may bring a new one in any record. */
  private indexed = '';
  private sample: string[][] = [];

  constructor(
    private readonly file: SourceArchive,
    private readonly meta: Omit<ArchiveHead, 'columns'>,
    private readonly rendered: boolean,
  ) {}

  async push(row: ChunkRow): Promise<void> {
    this.rows.push(row);
    this.total += 1;
    this.width = Math.max(this.width, row.c.length, ...Object.keys(row.r ?? {}).map((at) => Number(at) + 1));
    if (this.rows.length === IMPORT_ARCHIVE_CHUNK_ROWS) await this.flush();
  }

  async end(): Promise<void> {
    if (this.rows.length || !this.opened) await this.flush();
    await this.file.finished(this.opened!.id, this.total, this.columns(), this.meta.table_key);
  }

  private names(): string[] {
    return buildHeaderNames(this.header.map((name) => name.trim()), Math.max(this.width, this.header.length));
  }

  private columns(): { name: string }[] {
    return maskArchiveColumns(this.names(), this.sample).map((name) => ({ name }));
  }

  private async flush(): Promise<void> {
    const { repo, run, secret, s3 } = this.file;
    const { rows, chunk } = this;
    if (!this.sample.length) this.sample = rows.map((r) => r.c);
    this.opened ??= await repo.open(run, { ...this.meta, name: nameOf(this.meta.name), columns: this.columns() });
    this.rows = [];
    this.chunk += 1;
    const names = this.names();
    if (!this.indexer || this.indexed !== JSON.stringify(names)) {
      const cells = rows.map((r) => r.c);
      this.indexer = new ImportArchiveIndexer(names, chunk === 0 ? cells : [...this.sample, ...cells], this.rendered, { secret, store_id: run.store_id }, this.meta.kind);
      this.indexed = JSON.stringify(names);
    }
    if (this.opened.chunks.has(chunk)) return;
    const first = {
      columns: names,
      ...(chunk === 0 ? { name: this.meta.name } : {}),
      ...(chunk === 0 && this.head.length ? { head: this.head } : {}),
    };
    const body = [first, ...rows].map((line) => `${JSON.stringify(line)}\n`).join('');
    const key = importArchiveChunkKey(run, this.meta.source_id, this.meta.table_key, chunk);
    const indexer = this.indexer;
    let indexed = 0;
    try {
      await s3.putObjectEncrypted(key, gzipSync(Buffer.from(body, 'utf8')), CHUNK_CONTENT_TYPE);
      indexed = await repo.insertEntries(run, this.opened.id, rows.map((row) => ({ row_number: row.n, chunk, reason: null, ...indexer.read(row.c) })));
    } finally {
      if (indexed === 0) await this.file.assertThere(key);
    }
    // After the chunk, never before: a delivery that only finds written ones still moves on.
    if (this.file.stop()) throw new ArchiveStop();
  }
}
