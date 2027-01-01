import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { S3Service } from '@common/services/s3.service';
import { localDateString, resolveStoreTimezoneOrDefault } from '@common/utils/store-timezone.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { sourceProfileColumnSemantics } from '../classify/catalog/source-profile-catalog';
import type { CascadeTableInput } from '../classify/cascade/cascade.types';
import { RowsBeyondSample, tableNameOf } from '../classify/cascade/signatures';
import { ImportSourceProfileRegistry } from '../classify/cascade/source-profiles';
import { IMPORT_ARCHIVE_MAX_ROWS, IMPORT_ENABLED_SCOPE, IMPORT_LIMITS, IMPORT_SPLIT_MAX_ROWS } from '../contracts/import-decisions';
import {
  IMPORT_FREE_TEXT_HEADER,
  ImportExtractError,
  ImportRowLimitError,
  importLoadRowLimit,
  importSplitAsked,
  type ImportRowLimit,
} from '../extract/tabular/tabular-limits';
import { assertWholeRows, type LargeSource } from '../extract/tabular/large-source';
import { TabularExtractorRegistry } from '../extract/tabular/tabular-extractors';
import type { TabularChunk, TabularExtractWarning } from '../extract/tabular/tabular-extract.types';
import type { ImportSourceVerification } from '../extract/tabular/tabular-source-verifier';
import { sharedBytes } from '../extract/tabular/tabular-worker';
import type {
  ImportDateOrder,
  NormalizeDeclaredColumn,
  NormalizedColumn,
  NormalizedRow,
  NormalizedRowBatch,
  NormalizedTable,
} from '../normalize/normalize.types';
import { isWholeLedger, rowLedgerOf, rowsWithValueOf, type ImportRowLedger } from '../normalize/row-ledger';
import {
  NORMALIZER_DEFAULT_LOCALE,
  NORMALIZER_SAMPLE_ROWS,
  TableNormalizer,
  type TableNormalizerSession,
} from '../normalize/table-normalizer';
import { periodOrigin } from '../split/import-periods.rules';
import { toImportRunContext } from '../runs/import-run.view';
import type { ImportAnalysisStageKey } from '../runs/import-run-state';
import type { StagingExtractedRow } from '../staging/import-staging-writer.service';
import {
  STAGING_IGNORED_TABLE_STATUSES,
  STAGING_REPLACED_BY_KEY,
  isStagingTableReplaced,
  type StagingRunRecord,
} from '../staging/staging.types';
import type { FastLaneSourceRow } from './analysis-sources';
import { ImportAnalysisCancelledError, downloadSource } from './import-analysis-pipeline';
import {
  ImportAnalysisAlertPort,
  ImportCascadePort,
  ImportDecisionCardsPort,
  ImportStagingWriterPort,
} from './import-analysis.ports';
import { stagedRow } from './staged-cells';

type Semantics = Record<string, NormalizeDeclaredColumn>;

/** Visible stages of the run (the pipeline's `StageWalker`). */
export interface AnalysisStages {
  /** Throws on timeout or once the run left `analyzing`. */
  checkpoint(): Promise<void>;
  start(key: ImportAnalysisStageKey, total: number): Promise<void>;
  advance(by: number): Promise<void>;
  done(): Promise<void>;
}

/** One readable file with columns, already verified (E0). */
export interface TabularSource {
  row: FastLaneSourceRow;
  verification: ImportSourceVerification;
  /** Files of the run this one corrects, the nearest first. */
  replaces: number[];
  /** Column types its source-system profile declares, by table of the file. */
  semantics: Map<string, Semantics>;
  /** Read whole, by parts and without the caps of the staging (u6-12). */
  whole?: LargeSource;
}

/** A table of a file read whole that some module would load. */
export interface WholeTable {
  id: bigint;
  source: TabularSource;
  /** Key of the normalizer: with it its rows are found again. */
  normalized_key: string;
  locator: string;
  target_key: string | null;
  columns: NormalizedColumn[];
}

export interface WholeReading {
  problems: SourceProblem[];
  /** Rows of the files, loaded or not. */
  rows: number;
  /** Tables of a module, or that nobody knows what they are; the rest is only kept. */
  loadable: WholeTable[];
}

export interface SourceProblem {
  source_id: number;
  code: string;
  message: string;
}

export interface TableAnalysisResult {
  /** Files that turned out unreadable or without data while reading them. */
  problems: SourceProblem[];
  /** `false`: the store's staging is full; the card is open and nothing was written. */
  fits: boolean;
  /** More rows than a run reads or loads; no row was written. */
  row_limit?: ImportRowLimit;
}

type SourceBytes = LargeSource['input'] & { size_bytes: number };

/** What the first reading keeps of a table: its columns and a sample, never the rows. */
interface TableLayout {
  source: TabularSource;
  /** Key of the normalizer (`s1.t2`), to find its rows again. */
  normalized_key: string;
  /** Key in `import_tables` and in the row refs (`s1-t2`). */
  table_key: string;
  locator: string;
  sheet_name?: string;
  titles?: string[];
  columns: NormalizedColumn[];
  header_source: NormalizedTable['header_source'];
  sample: NormalizedRow[];
  /** What the rows out of the sample say of a plan or a booking (§18.3). */
  beyond_sample?: 'ended' | 'current';
  others_beyond_sample?: true;
  rows: number;
  last_row_number: number;
  row_ledger: ImportRowLedger;
  /** Figures of its «Total» row (u6-13). */
  source_totals?: NormalizedTable['source_totals'];
  /** It has more columns than the ones read (`IMPORT_LIMITS.maxColumnsPerTable`). */
  columns_truncated?: true;
  /** Only registered: a hidden sheet, or one whose every row was discarded. */
  set_aside?: CascadeTableInput['set_aside'];
}

/** A table that goes to the staging. */
interface StagedTable extends TableLayout {
  id: bigint;
  /** `null` while the person has not said what it is. */
  target_key: string | null;
}

interface NormalizedPart {
  /** Table of the extractor the rows come from. */
  raw_key: string;
  locator: string;
  batches: NormalizedRowBatch[];
  /** Only once the raw table ended. */
  tables?: NormalizedTable[];
  /** `RawTableChunk.native_decimals` of the raw table. */
  native?: number[];
  hidden?: true;
  /** `TabularChunk.value_rows` of the raw table, once it ended. */
  value_rows?: number;
  columns_truncated?: true;
}

/** The analysis lost or repeated a row: nothing is shown, never a count that is not true (§18.1). */
export class ImportRowCountError extends Error {
  constructor(readonly table: { source_id: number; table_key: string; read: number | null; accounted: number }) {
    super(
      `IMPORT_ANALYSIS_ROW_COUNT: source ${table.source_id} table ${table.table_key} read ${table.read ?? '?'} rows with a value and accounted for ${table.accounted}`,
    );
    this.name = 'ImportRowCountError';
  }
}

/** «Se leyeron las primeras 200 columnas. Las demás quedan en tu archivo guardado» (§14.9). */
export const IMPORT_COLUMNS_TRUNCATED_NOTICE = 'imports.notice.columns_truncated';
const EMPTY_FILE_MESSAGE = 'No encontramos una tabla con datos en este archivo.';
/** Characters of the file the format signatures of R look at. */
const HEAD_TEXT_CHARS = 4_096;
/** First rows of a hidden sheet without a header that go through the payroll signatures. */
const HIDDEN_SAMPLE_ROWS = 10;
/** Workbook inside a ZIP, by the locator of its tables («libro.xlsx · Hoja1»). */
const ZIP_WORKBOOK = /\.(xlsx|xlsm|xls|ods) · /i;
const HEAD_TEXT_FORMATS: readonly string[] = ['xml', 'text', 'bank'];

/**
 * Stages 3–7 of the fast lane (§3.1, §18.4) for the files with columns
 * (Excel, CSV, JSON, XML, Word, bank statements, ZIP), without AI:
 *
 * 1. Reads each file by chunks and normalizes it, keeping only the columns
 *    and a sample of every table (`classifying`).
 * 2. Classifies ALL the tables together and persists tables, mapping and
 *    cards (`ImportCascadeService`, `ai_disabled`).
 * 3. Reserves the staging of the store and reads each file again, writing
 *    its rows in chunks of ≤ 1.000 (`relating`). The job thread never holds a
 *    whole table (§12.2).
 * 4. Validates every table, or reconciles it with the one it corrects
 *    (`validating`).
 *
 * Idempotent (§13.4): tables are upserted by `(run, source, table_key)` and
 * the rows resume after the last one written, so a killed worker that starts
 * again leaves the same rows. Tables «más adelante», unsupported data and
 * hidden sheets are registered by the cascade and get no rows.
 *
 * Every table keeps its `row_ledger` (§18.1): what the file brought and what
 * was discarded. The reader counts its rows apart; if they are not the ones
 * accounted for here, the analysis fails and the platform is told (u6-21a).
 */
@Injectable()
export class ImportTableAnalysisService {
  private readonly extractors: TabularExtractorRegistry;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    private readonly profiles: ImportSourceProfileRegistry,
    private readonly cascade: ImportCascadePort,
    private readonly staging: ImportStagingWriterPort,
    private readonly cards: ImportDecisionCardsPort,
    private readonly alerts: ImportAnalysisAlertPort,
  ) {
    this.extractors = new TabularExtractorRegistry({ openSource: async (key) => (await this.s3.downloadStream(key)).body });
  }

  async analyze(
    run: StagingRunRecord,
    sources: readonly TabularSource[],
    stages: AnalysisStages,
    signal: AbortSignal,
  ): Promise<TableAnalysisResult> {
    const problems: SourceProblem[] = [];

    // ── Stage 3 and 4: columns, then the cascade over every table at once ──
    await stages.start('classifying', sources.length);
    const layouts: TableLayout[] = [];
    const heads = new Map<number, string>();
    for (const source of sources) {
      await stages.checkpoint();
      try {
        const { tables, head } = await this.readLayouts(run, source, stages, signal);
        // Only hidden sheets: the file is kept with them, but it corrects no other.
        const hidden = tables.some((t) => t.set_aside === 'hidden_sheet') && !source.replaces.length;
        // What was counted is kept even when the file is a problem: it is still
        // stored, and downloading it may need the payroll permission.
        layouts.push(...tables);
        if (hidden || tables.some((t) => !t.set_aside)) {
          if (head) heads.set(source.row.id, head);
        } else {
          problems.push({ source_id: source.row.id, code: 'file_unreadable', message: EMPTY_FILE_MESSAGE });
        }
      } catch (error) {
        if (error instanceof ImportRowLimitError) {
          return { problems, fits: true, row_limit: error.row_limit };
        }
        if (!(error instanceof ImportExtractError) || error.reason === 'cancelled') throw error;
        problems.push({ source_id: source.row.id, code: error.code, message: error.message });
      }
      await stages.advance(1);
    }
    await stages.checkpoint();
    const replaced = await this.pairReplaced(run, sources, layouts);
    const staged = layouts.length ? await this.classify(run, layouts, heads, replaced) : [];
    await stages.done();
    // Second cap (§16.1), before writing a row: only what is going to load.
    const limit = importLoadRowLimit(await this.rowsToLoad(run, sources, staged));
    // With «Dividir» asked the rows are written whole; the cut comes after (§12.1).
    if (limit && !(importSplitAsked(run) && limit.can_split === null)) return { problems, fits: true, row_limit: limit };

    // ── Stage 5: the rows ──
    // Counted by rows: one large file must not look stuck.
    await stages.start('relating', staged.reduce((sum, t) => sum + t.rows, 0));
    if (staged.length && !(await this.reserve(run, sources, staged))) {
      await stages.done();
      return { problems, fits: false };
    }
    for (const source of sources) {
      const tables = staged.filter((t) => t.source === source);
      if (!tables.length) continue;
      await this.writeSource(run, source, tables, stages, signal);
    }
    await stages.done();

    // ── Stages 6 and 7 ──
    await stages.start('validating', staged.reduce((sum, t) => sum + t.rows, 0));
    for (const source of sources) {
      await this.prepareSource(
        run,
        source,
        staged.filter((t) => t.source === source),
        replaced,
        stages,
      );
    }
    await stages.done();
    return { problems, fits: true };
  }

  /**
   * Only what a file over the reading cap has (§18.2, u6-12): its tables, with
   * their columns and the count of their rows, are registered as always, and
   * not a row goes to the staging. Every sheet and every column, by parts.
   */
  async readWhole(
    run: StagingRunRecord,
    sources: readonly TabularSource[],
    stages: AnalysisStages,
    signal: AbortSignal,
  ): Promise<WholeReading> {
    const problems: SourceProblem[] = [];
    const layouts: TableLayout[] = [];
    await stages.start('classifying', sources.length);
    for (const source of sources) {
      await stages.checkpoint();
      try {
        const { tables } = await this.readLayouts(run, source, stages, signal);
        if (!tables.length) problems.push({ source_id: source.row.id, code: 'file_unreadable', message: EMPTY_FILE_MESSAGE });
        layouts.push(...tables);
      } catch (error) {
        if (!(error instanceof ImportExtractError) || error.reason === 'cancelled') throw error;
        problems.push({ source_id: source.row.id, code: error.code, message: error.message });
      }
      await stages.advance(1);
    }
    await stages.checkpoint();
    const live = layouts.length ? await this.classify(run, layouts, new Map(), await this.pairReplaced(run, sources, layouts)) : [];
    await stages.done();
    const rowsOf = (source: TabularSource) => layouts.filter((t) => t.source === source).reduce((sum, t) => sum + t.row_ledger.received, 0);
    for (const source of sources) {
      await this.prisma.import_sources.updateMany({ where: { id: source.row.id, run_id: run.id }, data: { row_count_estimate: rowsOf(source) } });
    }
    return {
      problems,
      rows: sources.reduce((sum, source) => sum + rowsOf(source), 0),
      loadable: live.map(({ id, source, normalized_key, locator, target_key, columns }) => ({ id, source, normalized_key, locator, target_key, columns })),
    };
  }

  /** The rows of `tables` again, as the staging would write them, in the order of the file. */
  async *wholeRows(
    run: StagingRunRecord,
    tables: readonly WholeTable[],
    signal: AbortSignal,
  ): AsyncGenerator<{ table: WholeTable; rows: NormalizedRow[] }> {
    for (const source of new Set(tables.map((t) => t.source))) {
      const mine = new Map(tables.filter((t) => t.source === source).map((t) => [t.normalized_key, t]));
      for await (const part of this.normalized(run, source, await this.download(source), signal, true)) {
        for (const batch of part.batches) {
          const table = mine.get(batch.table_key);
          if (table) yield { table, rows: batch.rows };
        }
      }
    }
  }

  // ─── Reading ──────────────────────────────────────────────────────────────

  /**
   * What a source is read from. The bytes of an xlsx are held once, not here
   * and in its thread; a big text goes by as it arrives.
   */
  private async download(source: TabularSource): Promise<SourceBytes> {
    if (source.whole) return { ...source.whole.input, size_bytes: source.whole.size_bytes };
    const buffer = await downloadSource(this.s3, source.row);
    return {
      buffer: source.verification.detected?.sheetFormat === 'xlsx' ? sharedBytes(buffer) : buffer,
      size_bytes: buffer.length,
    };
  }

  private async readLayouts(
    run: StagingRunRecord,
    source: TabularSource,
    stages: AnalysisStages,
    signal: AbortSignal,
  ): Promise<{ tables: TableLayout[]; head: string | null }> {
    const file = await this.download(source);
    let read = await this.collectLayouts(run, source, file, stages, signal);
    // The declared types of a profile come from the headers of the first
    // chunk; a table that starts later is read once more with its own.
    if (read.redeclared) read = await this.collectLayouts(run, source, file, stages, signal);
    const head = file.buffer && HEAD_TEXT_FORMATS.includes(source.verification.format ?? '')
      ? file.buffer
          .subarray(0, HEAD_TEXT_CHARS * 4)
          .toString('utf8')
          .slice(0, HEAD_TEXT_CHARS)
      : null;
    return { tables: read.tables, head };
  }

  private async collectLayouts(
    run: StagingRunRecord,
    source: TabularSource,
    file: SourceBytes,
    stages: AnalysisStages,
    signal: AbortSignal,
  ): Promise<{ tables: TableLayout[]; redeclared: boolean }> {
    const found = new Map<string, FoundRows>();
    const tables: TableLayout[] = [];
    let redeclared = false;
    const today = await this.todayOf(run);
    let counted = 0;
    for await (const part of this.normalized(run, source, file, signal)) {
      await stages.checkpoint();
      if (source.whole) assertWholeRows((counted += part.batches.reduce((sum, b) => sum + b.rows.length, 0)), IMPORT_ARCHIVE_MAX_ROWS);
      for (const batch of part.batches) {
        const entry = found.get(batch.table_key) ?? noRows();
        found.set(batch.table_key, entry);
        if (source.whole && !part.hidden) (entry.dates ??= new DateOrders()).add(batch.columns, batch.rows);
        for (const row of batch.rows) {
          if (!entry.count++) entry.first = row.row_number;
          entry.last = row.row_number;
          // A hidden sheet is only counted; its first rows are looked at once, in
          // memory, when it turns out to have no header.
          if (part.hidden) {
            if (entry.sample.length < HIDDEN_SAMPLE_ROWS) entry.sample.push(row);
            continue;
          }
          let first = false;
          row.cells.forEach((cell, i) => {
            if (cell.raw === '' || entry.seen.has(i)) return;
            entry.seen.add(i);
            first = true;
          });
          // Past the sample, only the first row with data of a column that
          // looked empty: the cascade must not take it for an empty one.
          if (first || entry.sample.length < NORMALIZER_SAMPLE_ROWS) entry.sample.push(row);
          else {
            entry.beyond ??= new RowsBeyondSample(isWorkbook(source, part.locator) ? sheetNameOf(part.locator) : tableNameOf(part.locator), today);
            entry.beyond.add(batch.columns, row.cells);
          }
        }
      }
      if (!part.tables) continue;
      if (!part.hidden) {
        const semantics = this.semanticsOf(
          source,
          part.locator,
          part.tables.map((t) => t.columns),
          part.native,
        );
        if (this.declare(source, part.raw_key, semantics)) redeclared = true;
        for (const table of part.tables) {
          for (const [i, date_order] of found.get(table.table_key)?.dates?.settled() ?? []) {
            const column = table.columns[i];
            this.declare(source, part.raw_key, { [column.header_key]: { semantic: 'date', date_order } });
            // Read the other way round until here: once more from the start.
            if (date_order !== column.date_order) redeclared = true;
            const { date_ambiguous: _settled, ...read } = column;
            table.columns[i] = { ...read, date_order };
          }
        }
      }
      const read = part.tables.map((table) => {
        const entry = found.get(table.table_key) ?? noRows();
        return { table, entry, row_ledger: rowLedgerOf(table, entry) };
      });
      const accounted = read.reduce((sum, r) => sum + rowsWithValueOf(r.table, r.entry), 0);
      if (accounted !== part.value_rows || !read.every((r) => isWholeLedger(r.row_ledger))) {
        throw this.rowCountError(run, {
          source_id: source.row.id,
          table_key: part.raw_key,
          read: part.value_rows ?? null,
          accounted,
        });
      }
      for (const { table, entry, row_ledger } of read) {
        // Only its header: there is nothing in it.
        if (!row_ledger.received) continue;
        const set_aside: TableLayout['set_aside'] = part.hidden ? 'hidden_sheet' : entry.count === 0 ? 'totals' : undefined;
        tables.push({
          source,
          normalized_key: table.table_key,
          table_key: table.table_key.replace(/\./g, '-'),
          locator: table.locator,
          ...(isWorkbook(source, part.locator) ? { sheet_name: sheetNameOf(part.locator) } : {}),
          ...(table.titles?.length ? { titles: table.titles } : {}),
          columns: table.columns,
          header_source: table.header_source,
          sample: part.hidden && table.header_source !== 'positional' ? [] : entry.sample,
          ...(entry.beyond?.beyond ? { beyond_sample: entry.beyond.beyond } : {}),
          ...(entry.beyond?.others ? { others_beyond_sample: true as const } : {}),
          rows: entry.count,
          last_row_number: entry.last,
          row_ledger,
          ...(table.source_totals ? { source_totals: table.source_totals } : {}),
          ...(part.columns_truncated ? { columns_truncated: true as const } : {}),
          ...(set_aside ? { set_aside } : {}),
        });
      }
    }
    return { tables, redeclared };
  }

  /**
   * The file chunk by chunk, normalized. Both readings go through here, so
   * they give the same rows with the same numbers; the second one leaves out
   * the hidden sheets, which have no rows to write.
   */
  private async *normalized(
    run: StagingRunRecord,
    source: TabularSource,
    file: SourceBytes,
    signal: AbortSignal,
    skipHidden = false,
  ): AsyncGenerator<NormalizedPart> {
    const detected = source.verification.detected;
    if (!detected) return;
    const meta = {
      source_id: source.row.id,
      file_name: source.row.file_name,
      mime: detected.mime,
      format: detected.format,
      size_bytes: file.size_bytes,
    };
    const extractor = this.extractors.pick(meta);
    if (!extractor) return;
    const normalizer = new TableNormalizer({
      locale: NORMALIZER_DEFAULT_LOCALE,
      today: new Date(run.created_at).toISOString().slice(0, 10),
    });
    // The extractor says it before the last chunk of the table; inside a ZIP, without the name of the file.
    const cut = new Set<string>();
    const isCut = (locator: string) => [...cut].some((name) => locator === name || locator.endsWith(` · ${name}`));
    const onWarning = (warning: TabularExtractWarning) => {
      if (warning.code === 'columns_truncated' && warning.locator) cut.add(warning.locator);
    };
    const sessions = new Map<string, { session: TableNormalizerSession; locator: string; native?: number[]; hidden?: true }>();
    for await (const chunk of extractor.extract(
      { ...meta, ...(file.buffer ? { buffer: file.buffer } : { s3_key: file.s3_key }) },
      { store_id: run.store_id, run_id: run.id, locale: NORMALIZER_DEFAULT_LOCALE, signal, skipHidden, onWarning, ...(source.whole ? { whole: true } : {}), ...(importSplitAsked(run) ? { maxRows: IMPORT_SPLIT_MAX_ROWS } : {}) },
    )) {
      // Free text inside a Word or a ZIP: only the AI lane reads it.
      if (chunk.headers?.[0] === IMPORT_FREE_TEXT_HEADER) continue;
      let open = sessions.get(chunk.table_key);
      if (!open) {
        if (!chunk.hidden && !source.semantics.has(chunk.table_key)) {
          this.declare(source, chunk.table_key, this.probe(normalizer, source, chunk));
        }
        open = {
          locator: chunk.locator,
          native: chunk.native_decimals,
          hidden: chunk.hidden,
          session: normalizer.session(sessionMeta(source, chunk, source.semantics.get(chunk.table_key))),
        };
        sessions.set(chunk.table_key, open);
      }
      const batches = open.session.push(chunk.rows, chunk.first_row_number, chunk.headers, chunk.numbers);
      if (!chunk.done) {
        yield { raw_key: chunk.table_key, locator: chunk.locator, batches, hidden: open.hidden };
        continue;
      }
      const end = open.session.finish();
      sessions.delete(chunk.table_key);
      yield {
        raw_key: chunk.table_key,
        locator: chunk.locator,
        batches: [...batches, ...end.batches],
        tables: end.tables,
        native: open.native,
        hidden: open.hidden,
        value_rows: chunk.value_rows,
        ...(isCut(chunk.locator) ? { columns_truncated: true as const } : {}),
      };
    }
    for (const [raw_key, { session, locator, native, hidden }] of sessions) {
      const end = session.finish();
      yield { raw_key, locator, batches: end.batches, tables: end.tables, native, hidden };
    }
  }

  /** Types the source-system profile declares for the headers of a first chunk. */
  private probe(normalizer: TableNormalizer, source: TabularSource, chunk: TabularChunk): Semantics {
    const session = normalizer.session(sessionMeta(source, chunk));
    session.push(chunk.rows, chunk.first_row_number, chunk.headers, chunk.numbers);
    return this.semanticsOf(
      source,
      chunk.locator,
      session.finish().tables.map((t) => t.columns),
      chunk.native_decimals,
    );
  }

  private semanticsOf(
    source: TabularSource,
    locator: string,
    tables: readonly (readonly NormalizedColumn[])[],
    native: readonly number[] = [],
  ): Semantics {
    const sheet = isWorkbook(source, locator) ? sheetNameOf(locator) : undefined;
    const out = Object.assign(
      {},
      ...tables.map((columns) =>
        sourceProfileColumnSemantics(
          this.profiles,
          columns.map((c) => c.header),
          sheet,
        ),
      ),
    ) as Semantics;
    // The profile declares how its system WRITES figures; these are numbers.
    for (const column of tables.flat()) {
      const declared = out[column.header_key];
      if (declared?.decimal_separator && native.includes(column.source_index)) {
        out[column.header_key] = { ...declared, decimal_separator: '.' };
      }
    }
    return out;
  }

  /** Remembers the declared types of a table; `true` when it learned something new. */
  private declare(source: TabularSource, rawKey: string, semantics: Semantics): boolean {
    const known = source.semantics.get(rawKey) ?? {};
    const fresh = Object.keys(semantics).some((header) => !(header in known));
    source.semantics.set(rawKey, { ...semantics, ...known });
    return fresh;
  }

  /** Tells the platform and hands back the error the analysis ends with. */
  private rowCountError(run: StagingRunRecord, table: ImportRowCountError['table']): ImportRowCountError {
    const error = new ImportRowCountError(table);
    this.alerts.capture({
      source: 'job',
      process: 'import-analyze · recuento de filas',
      errorType: 'IMPORT_ANALYSIS_ROW_COUNT',
      severity: 'critical',
      title: 'El importador perdió o repitió filas al leer un archivo',
      message: error.message,
      details: { run_id: run.id, ...error.table },
      storeId: run.store_id,
      organizationId: run.organization_id,
      groupKey: 'import-analysis-row-count',
      context: { module: 'Importador', action: 'recuento de filas del análisis (D21)', origin: 'job:importador/analisis' },
    });
    return error;
  }

  // ─── Classification ───────────────────────────────────────────────────────

  /** Runs the cascade and returns the tables whose rows go to the staging. */
  private async classify(
    run: StagingRunRecord,
    layouts: readonly TableLayout[],
    heads: ReadonlyMap<number, string>,
    replaced: ReplacedTables,
  ): Promise<StagedTable[]> {
    const periods = await this.periodTwins(run, layouts.map((t) => t.source));
    const tables: CascadeTableInput[] = layouts.map((t) => ({
      table_id: refOf(t),
      source_id: t.source.row.id,
      table_key: t.table_key,
      locator: t.locator,
      // The files of a ZIP are read as tables.
      format: !t.source.verification.format || t.source.verification.format === 'zip'
        ? 'sheet'
        : t.source.verification.format,
      table: { columns: t.columns, rows: t.sample, header_source: t.header_source },
      ...(t.beyond_sample ? { beyond_sample: t.beyond_sample } : {}),
      ...(t.others_beyond_sample ? { others_beyond_sample: t.others_beyond_sample } : {}),
      row_ledger: t.row_ledger,
      ...(t.source_totals ? { source_totals: t.source_totals } : {}),
      ...(t.set_aside ? { set_aside: t.set_aside } : {}),
      ...(t.sheet_name ? { sheet_name: t.sheet_name } : {}),
      ...(t.titles ? { titles: t.titles } : {}),
      file_names: fileNamesOf(t.source, t.locator),
      ...(heads.has(t.source.row.id) ? { head_text: heads.get(t.source.row.id) } : {}),
      ...(periods.get(t.source.row.id) ?? correctsOf(t, replaced.twins.get(refOf(t)))),
    }));
    const result = await this.cascade.run({
      run_id: run.id,
      run_public_id: run.public_id,
      revision: run.revision,
      attempt: 1,
      store_id: run.store_id,
      organization_id: run.organization_id,
      user_id: run.user_id,
      context_hint: toImportRunContext(run.context)?.module ?? null,
      ai_disabled: !IMPORT_ENABLED_SCOPE.classifier,
      today: await this.todayOf(run),
      tables,
    });
    await this.noticeCutColumns(run, layouts, result.table_ids);
    // «Más adelante», unsupported and what the person left out get no rows.
    const ids = [...result.table_ids.values()];
    const pending = (await this.prisma.import_tables.findMany({
      where: { id: { in: ids }, run_id: run.id, status: 'pending' },
      select: { id: true, target_key: true },
    })) as { id: bigint; target_key: string | null }[];
    const live = new Map(pending.map((t) => [t.id.toString(), t.target_key]));
    return layouts.flatMap((layout) => {
      const id = result.table_ids.get(refOf(layout));
      const target = id === undefined ? undefined : live.get(id.toString());
      return id !== undefined && target !== undefined ? [{ ...layout, id, target_key: target }] : [];
    });
  }

  /**
   * A slice of a file shared out by periods is read as the table it comes from
   * (u6-12); after the first part, as that part was, with what the person
   * changed there.
   */
  private async periodTwins(
    run: StagingRunRecord,
    sources: readonly TabularSource[],
  ): Promise<Map<number, Pick<CascadeTableInput, 'corrects' | 'corrects_period'>>> {
    const out = new Map<number, Pick<CascadeTableInput, 'corrects' | 'corrects_period'>>();
    for (const { row } of new Set(sources)) {
      const origin = periodOrigin(row.origin_ref);
      if (!origin) continue;
      const first = origin.run_id === run.id
        ? null
        : ((await this.prisma.import_tables.findFirst({
            where: { run_id: origin.run_id, is_manual: false, source: { is: { origin_ref: row.origin_ref } } },
            select: { id: true },
            orderBy: { id: 'asc' },
          })) as { id: bigint } | null);
      out.set(row.id, { corrects: first?.id ?? origin.table_id, corrects_period: { run_id: origin.run_id } });
    }
    return out;
  }

  /** «Guardar todo para consulta»: these tables stay in the file, and nothing of them loads (u6-12). */
  async leaveOut(run: StagingRunRecord, tables: readonly { id: bigint }[]): Promise<void> {
    for (const { id } of tables) {
      const table = await this.prisma.import_tables.findFirst({ where: { id, run_id: run.id }, select: { decided_by: true } });
      await this.prisma.import_tables.updateMany({
        where: { id, run_id: run.id },
        data: {
          status: 'skipped',
          decided_by: { ...((table?.decided_by ?? {}) as object), target: { key: null, decided_by: 'user', kept_whole: true } } as Prisma.InputJsonValue,
        },
      });
      await this.cards.obsoleteTable(run.id, id);
    }
  }

  /** Today in the store: a booking for today is not over. */
  private async todayOf(run: StagingRunRecord): Promise<string> {
    return localDateString(new Date(), await resolveStoreTimezoneOrDefault(this.prisma, run.store_id));
  }

  /** Columns past the cap are not read: the table says so, loaded or not (D21). */
  private async noticeCutColumns(
    run: StagingRunRecord,
    layouts: readonly TableLayout[],
    tableIds: ReadonlyMap<string, bigint>,
  ): Promise<void> {
    for (const layout of layouts.filter((t) => t.columns_truncated)) {
      const id = tableIds.get(refOf(layout));
      if (id === undefined) continue;
      const table = await this.prisma.import_tables.findFirst({ where: { id, run_id: run.id }, select: { decided_by: true } });
      const decided = (table?.decided_by ?? {}) as Record<string, unknown>;
      const said = (Array.isArray(decided.notices) ? decided.notices : []) as { key?: string }[];
      if (said.some((n) => n.key === IMPORT_COLUMNS_TRUNCATED_NOTICE)) continue;
      const notice = { key: IMPORT_COLUMNS_TRUNCATED_NOTICE, params: { max: String(IMPORT_LIMITS.maxColumnsPerTable) } };
      await this.prisma.import_tables.updateMany({
        where: { id, run_id: run.id },
        data: { decided_by: { ...decided, notices: [...said, notice] } as Prisma.InputJsonValue },
      });
    }
  }

  // ─── Staging ──────────────────────────────────────────────────────────────

  /**
   * Rows the run would load: those of the tables with a module in this
   * reading, plus what its other files already have in the preview.
   */
  private async rowsToLoad(
    run: StagingRunRecord,
    sources: readonly TabularSource[],
    staged: readonly StagedTable[],
  ): Promise<number> {
    const mine = sources.flatMap((s) => [s.row.id, ...s.replaces]);
    const held = await this.prisma.import_staging_rows.count({
      where: {
        run_id: run.id,
        excluded: false,
        table: {
          is: {
            source_id: { notIn: mine },
            target_key: { not: null },
            status: { notIn: [...STAGING_IGNORED_TABLE_STATUSES] },
          },
        },
      },
    });
    return staged.reduce((sum, t) => sum + (t.target_key ? t.rows : 0), held);
  }

  /** Room in the store's staging for this run with the rows about to be written. */
  private async reserve(
    run: StagingRunRecord,
    sources: readonly TabularSource[],
    staged: readonly StagedTable[],
  ): Promise<boolean> {
    // The other files of this run already hold their rows; what is read now
    // and what it replaces does not count twice.
    const mine = sources.flatMap((s) => [s.row.id, ...s.replaces]);
    const held = await this.prisma.import_staging_rows.count({
      where: { run_id: run.id, table: { is: { source_id: { notIn: mine } } } },
    });
    const fresh = staged.reduce((sum, t) => sum + t.rows, 0);
    // The writer moves the run by itself when it is not in review yet; here
    // the lane does it at the end, with its progress and its notice.
    const outcome = await this.staging.reserveCapacity(
      { ...run, status: 'needs_input', needs_input_reason: 'decisions' },
      held + fresh,
    );
    return outcome.fits;
  }

  /** Second reading: the rows of each table, resuming after the last one written. */
  private async writeSource(
    run: StagingRunRecord,
    source: TabularSource,
    tables: readonly StagedTable[],
    stages: AnalysisStages,
    signal: AbortSignal,
  ): Promise<void> {
    const open = new Map<string, { table: StagedTable; from: number; before: number; read: number; buffer: StagingExtractedRow[] }>();
    for (const table of tables) {
      const id = await this.staging.ensureTable(run, {
        source_id: source.row.id,
        table_key: table.table_key,
        locator: table.locator.slice(0, 120),
        layout: 'grid',
      });
      if (id === null) throw new ImportAnalysisCancelledError();
      const from = await this.staging.resumeFrom(run, id);
      if (from < table.last_row_number) open.set(table.normalized_key, { table, from, before: 0, read: 0, buffer: [] });
      else await stages.advance(table.rows);
    }
    if (!open.size) return;

    const flush = async (entry: { table: StagedTable; before: number; buffer: StagingExtractedRow[] }) => {
      if (!entry.buffer.length) return;
      await stages.checkpoint();
      const { id, table_key } = entry.table;
      await this.staging.writeRows(run, { id, source_id: source.row.id, table_key }, entry.buffer);
      // The rows a killed attempt had written count as done too.
      await stages.advance(entry.before + entry.buffer.length);
      entry.before = 0;
      entry.buffer = [];
    };
    const file = await this.download(source);
    for await (const part of this.normalized(run, source, file, signal, true)) {
      for (const batch of part.batches) {
        const entry = open.get(batch.table_key);
        if (!entry) continue;
        entry.read += batch.rows.length;
        for (const row of batch.rows) {
          if (row.row_number <= entry.from) {
            entry.before++;
            continue;
          }
          entry.buffer.push({ row_number: row.row_number, ...stagedRow(row, entry.table.columns) });
          if (entry.buffer.length >= IMPORT_LIMITS.stagingWriteChunkRows) await flush(entry);
        }
      }
    }
    for (const entry of open.values()) {
      await flush(entry);
      // What is written is what was counted, not one row more or less.
      const { table_key, rows } = entry.table;
      if (entry.read !== rows) {
        throw this.rowCountError(run, { source_id: source.row.id, table_key, read: rows, accounted: entry.read });
      }
    }
  }

  // ─── Validation and corrected files ───────────────────────────────────────

  private async prepareSource(
    run: StagingRunRecord,
    source: TabularSource,
    tables: readonly StagedTable[],
    replaced: ReplacedTables,
    stages: AnalysisStages,
  ): Promise<void> {
    const left = new Map((replaced.old.get(source.row.id) ?? []).map((t) => [t.id.toString(), t]));
    const checkpoint = () => stages.checkpoint();
    for (const table of tables) {
      await checkpoint();
      const twins = replaced.twins.get(refOf(table)) ?? [];
      for (const twin of twins) {
        await this.staging.reconcileCorrectedTable(run, twin.id, table.id, checkpoint);
        left.delete(twin.id.toString());
      }
      if (!twins.length) await this.staging.prepareTable(run, table.id, checkpoint);
      await stages.advance(table.rows);
    }
    // Sheets the corrected file no longer has leave the run with the old file.
    for (const table of left.values()) await this.retire(run, table, tables[0]?.id ?? null);
    // A document goes on from one table to the next: checked once, not per table.
    if (tables.some((table) => /^p\d/.test(table.table_key))) await this.staging.checkDocuments(run, source.row.id, checkpoint);
  }

  /**
   * The live tables of the files each readable source corrects, and which
   * table of the new file takes the place of each one. What the person wrote
   * by hand is not part of the old file: it stays.
   */
  private async pairReplaced(
    run: StagingRunRecord,
    sources: readonly TabularSource[],
    layouts: readonly TableLayout[],
  ): Promise<ReplacedTables> {
    const out: ReplacedTables = { old: new Map(), twins: new Map() };
    for (const source of sources) {
      const fresh = layouts.filter((t) => t.source === source && !t.set_aside);
      if (!source.replaces.length || !fresh.length) continue;
      const rows = (await this.prisma.import_tables.findMany({
        where: { run_id: run.id, source_id: { in: [source.row.id, ...source.replaces] }, is_manual: false },
        select: { id: true, source_id: true, table_key: true, locator: true, column_map: true, decided_by: true, unsupported_kind: true },
        orderBy: { id: 'asc' },
      })) as ReplacedTable[];
      const keyOf = new Map(
        rows.filter((t) => t.source_id === source.row.id).map((t) => [t.id.toString(), t.table_key]),
      );
      const old = rows.filter((t) => t.source_id !== source.row.id);
      out.old.set(source.row.id, old.filter((t) => !isStagingTableReplaced(t)));
      // The nearest correction first.
      for (const id of source.replaces) {
        const before = old.filter((t) => t.source_id === id);
        // A killed worker had already moved some tables: those pairs are taken.
        const taken = new Set(before.map((t) => keyOf.get(replacedBy(t) ?? '')));
        const pairs = pairTables(
          fresh.filter((t) => !taken.has(t.table_key)),
          // A hidden sheet has no rows nor choices to hand over.
          before.filter((t) => !isStagingTableReplaced(t) && t.unsupported_kind !== 'hidden_sheet'),
        );
        for (const [table, twin] of pairs) out.twins.set(refOf(table), [...(out.twins.get(refOf(table)) ?? []), twin]);
      }
    }
    return out;
  }

  private async retire(run: StagingRunRecord, table: ReplacedTable, by: bigint | null): Promise<void> {
    await this.prisma.import_staging_rows.deleteMany({ where: { run_id: run.id, table_id: table.id } });
    await this.prisma.import_tables.updateMany({
      where: { id: table.id, run_id: run.id },
      data: {
        status: 'skipped',
        decided_by: {
          ...(table.decided_by && typeof table.decided_by === 'object' ? table.decided_by : {}),
          [STAGING_REPLACED_BY_KEY]: by === null ? 'none' : by.toString(),
        } as Prisma.InputJsonValue,
      },
    });
    await this.cards.obsoleteTable(run.id, table.id);
  }
}

/** Rows of a table that reached the analysis, with the ones it samples. */
interface FoundRows {
  count: number;
  first: number;
  last: number;
  sample: NormalizedRow[];
  /** Columns that already showed a value. */
  seen: Set<number>;
  /** The rows that are not in the sample. */
  beyond?: RowsBeyondSample;
  /** Only of a file read whole. */
  dates?: DateOrders;
}

const DAY_AND_MONTH = /^\s*(\d{1,2})[/.-](\d{1,2})[/.-]\d{2,4}\b/;

/**
 * Whether the day or the month goes first in the date columns whose first rows
 * did not say (u6-12). A book in order may bring thousands of lines before its
 * first 13th; read whole, there is nobody to ask while the rest says it.
 */
class DateOrders {
  private readonly said = new Map<number, Set<ImportDateOrder>>();

  add(columns: readonly NormalizedColumn[], rows: readonly NormalizedRow[]): void {
    for (const { index, date_ambiguous } of columns) {
      if (!date_ambiguous) continue;
      const said = this.said.get(index) ?? new Set();
      this.said.set(index, said);
      for (const row of rows) {
        const [, a, b] = DAY_AND_MONTH.exec(row.cells[index]?.raw ?? '') ?? [];
        if (Number(a) > 12 && Number(b) <= 12) said.add('dmy');
        else if (Number(b) > 12 && Number(a) <= 12) said.add('mdy');
      }
    }
  }

  /** The columns whose dates all say the same; with both, it stays unknown. */
  settled(): [number, ImportDateOrder][] {
    return [...this.said].flatMap(([index, said]) => (said.size === 1 ? [[index, [...said][0]] as [number, ImportDateOrder]] : []));
  }
}

const noRows = (): FoundRows => ({ count: 0, first: 0, last: 0, sample: [], seen: new Set() });

interface ReplacedTable {
  id: bigint;
  source_id: number;
  table_key: string;
  locator: string | null;
  column_map: unknown;
  decided_by: unknown;
  unsupported_kind: string | null;
}

interface ReplacedTables {
  /** Live tables of the files a source corrects, by id of that source. */
  old: Map<number, ReplacedTable[]>;
  /** Tables each new table takes the place of (`refOf`), the nearest correction first. */
  twins: Map<string, ReplacedTable[]>;
}

const refOf = (t: TableLayout): string => `${t.source.row.id}:${t.table_key}`;

function replacedBy(table: ReplacedTable): string | null {
  const value = (table.decided_by as Record<string, unknown> | null)?.[STAGING_REPLACED_BY_KEY];
  return typeof value === 'string' ? value : null;
}

/** Header keys of a stored table, in column order (the parts of a split are not columns of the file). */
function oldHeaders(table: ReplacedTable): string[] {
  return (Array.isArray(table.column_map) ? (table.column_map as Record<string, unknown>[]) : [])
    // The column that says a table is history is not its header row.
    .filter((c) => typeof c?.column_index === 'number' && c.history !== true)
    .map((c) => headerKey(String(c.header ?? '')));
}

const newHeaders = (table: TableLayout): string[] => table.columns.map((c) => c.header_key);

/**
 * Which table of the corrected file is each old one. The position in the
 * file (`table_key`) comes last: a sheet added in front moves all the others.
 */
function pairTables(
  fresh: readonly TableLayout[],
  old: readonly ReplacedTable[],
): [TableLayout, ReplacedTable][] {
  const sameHeaders = (n: TableLayout, o: ReplacedTable) => newHeaders(n).join('|') === oldHeaders(o).join('|');
  const sameSheet = (n: TableLayout, o: ReplacedTable) => n.sheet_name !== undefined && n.locator.slice(0, 120) === o.locator;
  const rules: ((n: TableLayout, o: ReplacedTable) => boolean)[] = [
    (n, o) => sameSheet(n, o) && sameHeaders(n, o),
    sameHeaders,
    sameSheet,
    (n, o) => n.table_key === o.table_key,
  ];
  const pairs: [TableLayout, ReplacedTable][] = [];
  const free = { fresh: [...fresh], old: [...old] };
  for (const rule of rules) {
    for (const table of [...free.fresh]) {
      const twin = free.old.find((o) => rule(table, o));
      if (!twin) continue;
      pairs.push([table, twin]);
      free.fresh.splice(free.fresh.indexOf(table), 1);
      free.old.splice(free.old.indexOf(twin), 1);
    }
  }
  return pairs;
}

/**
 * The table whose choices the new one starts from: its nearest twin, only
 * when they share at least half of their columns. Another list under the same
 * sheet name or position gets its own reading.
 */
function correctsOf(table: TableLayout, twins: readonly ReplacedTable[] = []): Pick<CascadeTableInput, 'corrects'> {
  const headers = new Set(newHeaders(table));
  const twin = twins.find((t) => {
    const before = new Set(oldHeaders(t));
    const shared = [...before].filter((h) => headers.has(h)).length;
    return shared > 0 && shared * 2 >= Math.min(before.size, headers.size);
  });
  return twin ? { corrects: twin.id } : {};
}

/** Spreadsheets, also inside a ZIP: SheetJS renders their cells in en-US. */
function isWorkbook(source: TabularSource, locator: string): boolean {
  const { detected } = source.verification;
  if (detected?.detected_class === 'zip') return ZIP_WORKBOOK.test(locator);
  return detected?.detected_class === 'sheet' && detected.sheetFormat !== 'csv';
}

/** Name of the sheet: a ZIP prefixes it with its file («libro.xlsx · Hoja1»). */
function sheetNameOf(locator: string): string {
  return locator.replace(/^.*?\.(?:xlsx|xlsm|xls|ods) · /i, '');
}

/** The file of a table, and the one inside a ZIP it was read from. */
function fileNamesOf(source: TabularSource, locator: string): string[] {
  const inner = source.verification.detected?.detected_class === 'zip' ? [locator.split(' · ')[0]] : [];
  return [source.row.file_name, ...inner];
}

function sessionMeta(source: TabularSource, chunk: TabularChunk, semantics?: Semantics) {
  const workbook = isWorkbook(source, chunk.locator);
  return {
    table_key: chunk.table_key,
    locator: chunk.locator,
    ...(chunk.headers ? { headers: chunk.headers } : {}),
    ...(chunk.merges?.length ? { merges: chunk.merges } : {}),
    ...(workbook ? { text_rendering: 'sheetjs' as const } : {}),
    ...(semantics && Object.keys(semantics).length ? { column_semantics: semantics } : {}),
  };
}
