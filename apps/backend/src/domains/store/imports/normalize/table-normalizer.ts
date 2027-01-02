/**
 * `TableNormalizer` (§3.1 etapa 3): `RawTable` (or its chunks) →
 * `NormalizedTable[]`.
 *
 * - Header row: the first row of labels among the first 20 non-blank rows;
 *   titles above it are reported as `title`; a band of group titles right
 *   above it is joined to the header («Datos del cliente · Nombre»).
 * - Merged cells: inside the data, a range spanning several rows repeats
 *   its value down its first column only (a description merged over B:D
 *   never fills the price column). A count («Cantidad», «Saldo», a total)
 *   stays in the first row: repeated, it would be added once per row. One-row ranges (titles, section labels, a
 *   header band) and rows above the header are never filled, so a merged
 *   title is never taken for the header.
 * - Several tables in one sheet: after a gap, a new row of labels followed
 *   by values starts another table (`<key>.t2`, «tabla 2 de Hoja1»).
 * - Totals, footers, blank rows and repeated headers are dropped and
 *   reported: with them and the rows handed back, every row after the header
 *   up to the last one with a value is accounted for (`rowLedgerOf`).
 * - Each column gets a semantic type from a sample of its first rows
 *   (`sampleRows`); every cell is then read by that type (numbers only with
 *   `parseMoneyCell`, NIT DV derived and checked, phones, dates, units).
 *
 * The session works chunk by chunk: rows are handed back as soon as their
 * table's columns are decided, so the whole table is never held (only the
 * sample and a few lookahead rows).
 */
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { MAX_COLUMNS as MAX_MERGE_COLUMNS } from '@common/ai-ingest/sheets/sheet-parser.service';
import { readCell } from './cell-reader';
import {
  GAP_LOOKAHEAD_ROWS,
  HEADER_SCAN_ROWS,
  SourceLine,
  buildHeaderNames,
  findHeaderIndex,
  isBlankLine,
  isFooterLine,
  isHeaderBand,
  isTotalLine,
  wholeTotalRank,
  lineKey,
  newTableStartIndex,
  nonEmptyCount,
  positionalHeader,
  tableTitles,
} from './layout-detection';
import type {
  NormalizeInput,
  NormalizeMergedRange,
  NormalizeSkippedRow,
  NormalizeTextRendering,
  NormalizedCell,
  NormalizedColumn,
  NormalizedRow,
  NormalizedSourceTotals,
  NormalizedRowBatch,
  NormalizedTable,
  TableNormalizerOptions,
} from './normalize.types';
import { computeNitDv } from '@common/utils/nit.util';
import {
  type SeparatorUse,
  contradictsSeparator,
  decimalReading,
  headerSemantic,
  inferColumnSemantics,
  readsFigure,
  separatorUsesOf,
} from './semantic-types';
import { cellText, isCompanyText, isPersonNameText, parseNumberCell, parseQuantityCell, sheetErrorIn } from './value-parsers';

export const NORMALIZER_DEFAULT_LOCALE = 'es-CO';
/** Data rows sampled per table to decide the column types. */
export const NORMALIZER_SAMPLE_ROWS = 200;
/**
 * Lines (blank ones included) held while looking for a header or deciding a
 * gap: a sheet with thousands of empty rows is decided at this point instead
 * of being buffered.
 */
const MAX_BUFFERED_LINES = 1_000;
/** A one-cell row of a narrower table is data, not a footer. */
const FOOTER_MIN_COLUMNS = 3;
/** «Total» rows kept per table: a report has one or two. */
const MAX_KEPT_TOTALS = 20;
/** Columns whose total is a figure: a document or a phone never is. */
const FIGURE_TYPES = new Set<NormalizedColumn['semantic']>(['money', 'number', 'integer', 'quantity']);

/** Titles whose figure is added up: merged over several rows it is of all of them together. */
const ADDED_UP = /\b(cant(idad(es)?)?|stock|existencias?|inventario|unidades|unds?|uds?|qty|quantity|conteo|saldos?|total(es)?)\b/;
/** «Costo Und.», «Precio x und», «Valor unidad»: what one costs, and it is of each row whatever else it says. */
const PER_UNIT = /\b(precios?|costos?|costes?|tarifas?|pvp)\b|\b(valor|vr|vlr)\b.*\b(unds?|uds?|unidad|unitario|unit)\b/;
/** «Costo total», «Costo del inventario»: of all of them together. */
const OF_ALL = /\b(total(es)?|inventario|stock|existencias?|saldos?)\b/;

interface Segment {
  table_key: string;
  header_source: NormalizedTable['header_source'];
  header_row_number: number | null;
  header_band_row_number: number | null;
  /** `NormalizedTable.titles`. */
  titles?: string[];
  /** `lineKey` of the header row, to drop repeated headers. */
  header_key: string | null;
  /** Names by source column. */
  names: string[];
  /**
   * Header cell by source column, without the band label: the column type
   * is read from it («Producto · Precio» is money, not a product name).
   */
  base_names: string[];
  columns: NormalizedColumn[] | null;
  sample: SourceLine[];
  /** How the typed figures of each source column use their separators. */
  uses: Map<number, Set<SeparatorUse>>;
  skipped: NormalizeSkippedRow[];
  /** Blank rows since the last row with a value (reported only if another one of this table follows). */
  pending_blanks: number[];
  /**
   * One-cell rows right after a total, without a gap: footers when the table
   * ends there, records when more rows follow. `null` before a total.
   */
  after_total: SourceLine[] | null;
  /** Rows that may be the total of the whole table (`source_totals`). */
  totals: SourceLine[];
  /** A «Total» had more rows after it: from there on, «Total» is the one of each group. */
  grouped_totals: boolean;
}

interface MergeState extends NormalizeMergedRange {
  anchor: string | null;
  anchorValue: unknown;
}

/** Fill a data row takes from a merged range: its first source column. */
interface MergeFill {
  /** Anchor row of the range. */
  first_row: number;
  column: number;
  text: string;
  value: unknown;
}

interface BufferedLine extends SourceLine {
  fills?: MergeFill[];
}

type Mode = 'seek' | 'data' | 'gap';

export interface TableNormalizerSessionMeta {
  table_key: string;
  locator: string;
  headers?: string[];
  merges?: NormalizeMergedRange[];
  text_rendering?: NormalizeTextRendering;
  column_semantics?: NormalizeInput['column_semantics'];
}

export class TableNormalizerSession {
  private readonly locale: string;
  private readonly sampleRows: number;
  private readonly today: string;
  private readonly segments: Segment[] = [];
  /** Multi-row merged ranges not reached yet, by first row. */
  private readonly merges: MergeState[];
  private nextMerge = 0;
  /** Ranges covering the current row (closed ones are pruned). */
  private openMerges: MergeState[] = [];
  private mode: Mode = 'seek';
  private seekBuffer: SourceLine[] = [];
  private seekFilled = 0;
  private gapBuffer: SourceLine[] = [];
  private gapFilled = 0;
  private out: NormalizedRowBatch[] = [];
  private finished = false;

  constructor(
    private readonly meta: TableNormalizerSessionMeta,
    options: TableNormalizerOptions = {},
  ) {
    this.locale = options.locale ?? NORMALIZER_DEFAULT_LOCALE;
    this.sampleRows = Math.max(1, options.sampleRows ?? NORMALIZER_SAMPLE_ROWS);
    this.today = options.today ?? new Date().toISOString().slice(0, 10);
    this.merges = (meta.merges ?? [])
      .filter((m) => m.last_row > m.first_row)
      .map((m) => ({ ...m, anchor: null, anchorValue: undefined }))
      .sort((a, b) => a.first_row - b.first_row);
    if (meta.headers?.length) this.startGivenSegment(meta.headers);
  }

  /**
   * Feeds consecutive source rows (`firstRowNumber` = number of `rows[0]`).
   * `headers` (JSON/XML chunks) may grow from one chunk to the next. Returns
   * the rows whose table already has its columns decided. `numbers`: the cells
   * that are numbers of a workbook (`TabularChunk.numbers`).
   */
  push(
    rows: readonly unknown[][],
    firstRowNumber: number,
    headers?: string[],
    numbers: readonly number[] = [],
  ): NormalizedRowBatch[] {
    if (this.finished)
      throw new Error('TableNormalizerSession already finished');
    if (headers?.length) this.growGivenHeaders(headers);
    let at = 0;
    rows.forEach((row, i) => {
      const native = new Map<number, number>();
      for (; numbers[at] === i; at += 3)
        native.set(numbers[at + 1], numbers[at + 2]);
      this.acceptLine(this.toLine(row, firstRowNumber + i, native));
    });
    return this.drain();
  }

  /** Closes the source: decides what is pending and returns the last rows. */
  finish(): { batches: NormalizedRowBatch[]; tables: NormalizedTable[] } {
    if (!this.finished) {
      if (this.mode === 'seek') this.resolveHeader();
      // Rows fed while resolving a gap may open another gap.
      while (this.mode === 'gap') this.resolveGap(true);
      for (const segment of this.segments) {
        this.closeAfterTotal(segment);
        this.decide(segment);
      }
      this.finished = true;
    }
    return { batches: this.drain(), tables: this.layouts() };
  }

  /** Current layout of every table found (rows are not retained). */
  layouts(): NormalizedTable[] {
    const many = this.segments.length > 1;
    return this.segments.map((s, i) => ({
      table_key: s.table_key,
      source_table_key: this.meta.table_key,
      locator: many
        ? `tabla ${i + 1} de ${this.meta.locator}`
        : this.meta.locator,
      header_source: s.header_source,
      header_row_number: s.header_row_number,
      header_band_row_number: s.header_band_row_number,
      ...(s.titles?.length ? { titles: s.titles } : {}),
      columns: s.columns ? s.columns.map((c) => ({ ...c })) : [],
      rows: [],
      skipped: [...s.skipped].sort((a, b) => a.row_number - b.row_number),
      ...this.sourceTotals(s),
    }));
  }

  /**
   * What the file says the whole table adds up to (S26b). «Gran total» wins
   * over «Total»; two that say different things are the totals of parts, and
   * nobody guesses which one is the whole. Once one was of a group, only
   * «Gran total» is of the table.
   */
  private sourceTotals(segment: Segment): Pick<NormalizedTable, 'source_totals'> {
    const rank = Math.max(0, ...segment.totals.map((line) => wholeTotalRank(line.cells)));
    const read = segment.totals
      .filter((line) => wholeTotalRank(line.cells) === rank)
      .map((line) => ({ row_number: line.row_number, ...this.figuresOf(segment, line) }));
    const [first] = read;
    if (segment.grouped_totals && rank < 2) return {};
    if (!first || Object.keys(first.values).length === 0) return {};
    return read.every((other) => JSON.stringify(other.values) === JSON.stringify(first.values)) ? { source_totals: first } : {};
  }

  private figuresOf(segment: Segment, line: SourceLine): Pick<NormalizedSourceTotals, 'values' | 'texts'> {
    const values: Record<string, string> = {};
    const texts: Record<string, string> = {};
    for (const column of segment.columns ?? []) {
      if (!FIGURE_TYPES.has(column.semantic)) continue;
      const text = line.cells[column.source_index] ?? '';
      const typed = line.values?.[column.source_index];
      const { value, issue } = readCell(text, column, typed, this.today);
      if (typeof value !== 'number' || !Number.isFinite(value) || issue) continue;
      values[column.index] = String(value);
      if (typeof typed !== 'number' && /[.,]/.test(text)) texts[column.index] = `${value < 0 ? '-' : ''}${text.replace(/[^\d.,]/g, '')}`;
    }
    return { values, ...(Object.keys(texts).length > 0 ? { texts } : {}) };
  }

  // ─── Lines ────────────────────────────────────────────────────────────────

  private toLine(
    row: readonly unknown[],
    rowNumber: number,
    native: ReadonlyMap<number, number>,
  ): BufferedLine {
    const values = Array.isArray(row) ? [...row] : [];
    const cells = values.map(cellText);
    // The text stays as the workbook shows it; the value is the number.
    for (const [column, value] of native) values[column] = value;
    const line: BufferedLine = { row_number: rowNumber, cells, values };
    // «#N/A» says nothing of its column nor of the kind of row: it only comes back in the row (`emit`).
    const failed = cells.flatMap((text, i): [number, string][] => (sheetErrorIn(text) === text ? [[i, text]] : []));
    if (failed.length && failed.length < nonEmptyCount(cells)) {
      line.errors = new Map(failed);
      for (const [i] of failed) cells[i] = '';
    }
    while (
      this.nextMerge < this.merges.length &&
      this.merges[this.nextMerge].first_row <= rowNumber
    ) {
      this.openMerges.push(this.merges[this.nextMerge++]);
    }
    if (!this.openMerges.length) return line;
    this.openMerges = this.openMerges.filter((m) => m.last_row >= rowNumber);
    const fills: MergeFill[] = [];
    for (const merge of this.openMerges) {
      if (merge.first_row === rowNumber) {
        merge.anchor = line.errors?.get(merge.first_col) ?? cells[merge.first_col] ?? '';
        merge.anchorValue = values[merge.first_col];
      }
      if (!merge.anchor || merge.first_col >= MAX_MERGE_COLUMNS) continue;
      fills.push({
        first_row: merge.first_row,
        column: merge.first_col,
        text: merge.anchor,
        value: merge.anchorValue,
      });
    }
    if (fills.length) line.fills = fills;
    return line;
  }

  /**
   * Repeats the multi-row merged ranges over a data row (titles, the band
   * and the header never get here, so they keep their anchors only). A range
   * anchored on or above the header row («Reporte» merged A1:A4) is a title:
   * it never spreads into the data below.
   */
  private withMerges(segment: Segment, line: BufferedLine): SourceLine {
    if (!line.fills) return line;
    const headerRow = segment.header_row_number ?? 0;
    const fills = line.fills.filter((f) => f.first_row > headerRow);
    if (!fills.length) return line;
    const cells = [...line.cells];
    const values = [...(line.values ?? [])];
    const merged: number[] = [];
    const errors = new Map(line.errors);
    for (const fill of fills) {
      if (sheetErrorIn(fill.text) === fill.text) {
        errors.set(fill.column, fill.text);
        continue;
      }
      if (isAddedUp(segment, fill)) {
        merged.push(fill.column);
        continue;
      }
      while (cells.length <= fill.column) cells.push('');
      cells[fill.column] = fill.text;
      values[fill.column] = fill.value;
    }
    return { row_number: line.row_number, cells, values, ...(merged.length ? { merged } : {}), ...(errors.size ? { errors } : {}) };
  }

  private acceptLine(line: SourceLine): void {
    const blank = isBlankLine(line.cells);
    if (this.mode === 'seek') {
      if (blank && !this.seekBuffer.length) return;
      this.seekBuffer.push(line);
      if (!blank) this.seekFilled++;
      if (
        this.seekFilled >= HEADER_SCAN_ROWS ||
        this.seekBuffer.length >= MAX_BUFFERED_LINES
      ) {
        this.resolveHeader();
      }
      return;
    }
    const segment = this.current();
    if (this.mode === 'data') {
      if (blank) {
        segment.pending_blanks.push(line.row_number);
        this.mode = 'gap';
        this.gapBuffer = [];
        this.gapFilled = 0;
      } else {
        this.dataLine(segment, line);
      }
      return;
    }
    // gap
    if (blank) {
      if (!this.gapBuffer.length) {
        segment.pending_blanks.push(line.row_number);
        return;
      }
      this.gapBuffer.push(line);
      if (this.gapBuffer.length >= MAX_BUFFERED_LINES) this.resolveGap(false);
      return;
    }
    this.gapBuffer.push(line);
    if (++this.gapFilled >= GAP_LOOKAHEAD_ROWS) this.resolveGap(false);
  }

  private current(): Segment {
    return this.segments[this.segments.length - 1];
  }

  // ─── Header and tables ────────────────────────────────────────────────────

  private startGivenSegment(headers: string[]): void {
    const names = buildHeaderNames(
      headers.map((h) => cellText(h)),
      headers.length,
    );
    this.segments.push(this.newSegment('given', null, null, names));
    this.mode = 'data';
  }

  private growGivenHeaders(headers: string[]): void {
    const segment = this.segments[0];
    if (!segment || segment.header_source !== 'given') {
      if (!this.segments.length) this.startGivenSegment(headers);
      return;
    }
    if (headers.length <= segment.names.length) return;
    segment.names = buildHeaderNames(
      headers.map((h) => cellText(h)),
      headers.length,
    );
    if (segment.columns) {
      for (let i = segment.columns.length; i < headers.length; i++) {
        if (!segment.columns.some((c) => c.source_index === i))
          this.appendColumn(segment, i, []);
      }
    }
  }

  private newSegment(
    source: Segment['header_source'],
    headerRow: number | null,
    headerKeyValue: string | null,
    names: string[],
    baseNames: string[] = [],
  ): Segment {
    const n = this.segments.length + 1;
    return {
      table_key: n === 1 ? this.meta.table_key : `${this.meta.table_key}.t${n}`,
      header_source: source,
      header_row_number: headerRow,
      header_band_row_number: null,
      header_key: headerKeyValue,
      names,
      base_names: baseNames,
      columns: null,
      sample: [],
      uses: new Map(),
      skipped: [],
      pending_blanks: [],
      after_total: null,
      totals: [],
      grouped_totals: false,
    };
  }

  /** Header search over the first non-blank rows (start of the source). */
  private resolveHeader(): void {
    const lines = this.seekBuffer;
    this.seekBuffer = [];
    this.seekFilled = 0;
    this.mode = 'data';
    if (!lines.length) return;
    const filled = lines.filter((l) => !isBlankLine(l.cells));
    const found = findHeaderIndex(filled);
    this.openSegment(
      lines,
      found === null ? null : lines.indexOf(filled[found]),
    );
  }

  /**
   * Opens a table whose header is `lines[index]` (or positional when `null`)
   * and feeds the following lines as its data.
   */
  private openSegment(lines: SourceLine[], index: number | null): void {
    this.mode = 'data';
    if (index === null) {
      const width = Math.max(0, ...lines.map((l) => l.cells.length));
      this.segments.push(
        this.newSegment(
          'positional',
          null,
          null,
          buildHeaderNames(null, width),
        ),
      );
      for (const line of lines) this.acceptLine(line);
      return;
    }
    const header = lines[index];
    const bandLine =
      index > 0 && isHeaderBand(lines[index - 1], header)
        ? lines[index - 1]
        : null;
    const width = Math.max(header.cells.length, bandLine?.cells.length ?? 0);
    const names = buildHeaderNames(
      header.cells,
      width,
      bandLine?.cells ?? null,
    );
    const segment = this.newSegment(
      'detected',
      header.row_number,
      lineKey(header.cells),
      names,
      bandLine ? header.cells : [],
    );
    segment.header_band_row_number = bandLine?.row_number ?? null;
    segment.titles = tableTitles(
      lines.slice(0, index).filter((line) => line !== bandLine),
    );
    for (let i = 0; i < index; i++) {
      if (lines[i] !== bandLine && !isBlankLine(lines[i].cells)) {
        segment.skipped.push({
          row_number: lines[i].row_number,
          reason: 'title',
        });
      }
    }
    this.segments.push(segment);
    // The blank rows between the header and its first data row open no gap.
    let from = index + 1;
    while (from < lines.length && isBlankLine(lines[from].cells))
      segment.pending_blanks.push(lines[from++].row_number);
    for (const line of lines.slice(from)) this.acceptLine(line);
  }

  /**
   * Decides the rows read after a gap: another table, or more rows of the
   * current one. At the end of the source, one-cell rows of a wider table
   * after the gap are footers («Generado por…») and reported as such; so are
   * the ones right after a total (`after_total`).
   */
  private resolveGap(final: boolean): void {
    const lines = this.gapBuffer;
    this.gapBuffer = [];
    this.gapFilled = 0;
    this.mode = 'data';
    const segment = this.current();
    const filled = lines.filter((l) => !isBlankLine(l.cells));
    const start =
      segment.header_source === 'given'
        ? null
        : newTableStartIndex(filled, segment.header_key, (cells) =>
            this.looksLikeDataRow(segment, cells),
          );
    if (start !== null) {
      this.closeAfterTotal(segment);
      // «Generado por…» between two tables closes the one above.
      const closes = start === 1 && isFooterLine(filled[0].cells);
      if (closes) this.skip(segment, filled[0], 'footer');
      this.decide(segment);
      segment.pending_blanks = [];
      const sub = lines.slice(lines.indexOf(filled[closes ? 1 : 0]));
      this.openSegment(sub, sub.indexOf(filled[start]));
      return;
    }
    const allFooters =
      final &&
      this.widthOf(segment) >= FOOTER_MIN_COLUMNS &&
      filled.every((l) => nonEmptyCount(l.cells) === 1);
    for (const line of lines) {
      if (!allFooters) this.acceptLine(line);
      else if (isBlankLine(line.cells))
        segment.pending_blanks.push(line.row_number);
      else this.skip(segment, line, 'footer');
    }
  }

  /** Drops a row with values; the blank ones before it are inside the table. */
  private skip(
    segment: Segment,
    line: SourceLine,
    reason: 'total' | 'footer' | 'repeated_header',
  ): void {
    this.reportBlanks(segment);
    segment.skipped.push({ row_number: line.row_number, reason });
  }

  private reportBlanks(segment: Segment): void {
    for (const row of segment.pending_blanks)
      segment.skipped.push({ row_number: row, reason: 'blank' });
    segment.pending_blanks = [];
  }

  private dataLine(segment: Segment, buffered: BufferedLine): void {
    const line = this.withMerges(segment, buffered);
    if (
      segment.header_key !== null &&
      lineKey(line.cells) === segment.header_key
    ) {
      this.skip(segment, line, 'repeated_header');
      return;
    }
    if (isTotalLine(line.cells)) {
      this.skip(segment, line, 'total');
      if (wholeTotalRank(line.cells) > 0 && segment.totals.length < MAX_KEPT_TOTALS) segment.totals.push(line);
      segment.after_total ??= [];
      return;
    }
    this.reportBlanks(segment);
    const held = segment.after_total;
    if (held) {
      if (
        this.widthOf(segment) >= FOOTER_MIN_COLUMNS &&
        nonEmptyCount(line.cells) === 1 &&
        held.length < MAX_BUFFERED_LINES
      ) {
        held.push(line);
        return;
      }
      // The table goes on: they were rows of it.
      segment.after_total = null;
      // So was not of the whole table what that «Total» added up.
      segment.grouped_totals ||= segment.totals.length > 0;
      segment.totals = [];
      for (const row of held) this.record(segment, row);
    }
    this.record(segment, line);
  }

  /** The table ends: what followed its total is a footer. */
  private closeAfterTotal(segment: Segment): void {
    for (const line of segment.after_total ?? [])
      segment.skipped.push({ row_number: line.row_number, reason: 'footer' });
    segment.after_total = null;
  }

  private widthOf(segment: Segment): number {
    return segment.columns?.length ?? segment.names.length;
  }

  private record(segment: Segment, line: SourceLine): void {
    if (!segment.columns) {
      segment.sample.push(line);
      if (segment.sample.length >= this.sampleRows) this.decide(segment);
      return;
    }
    this.emit(segment, line);
  }

  // ─── Columns and rows ─────────────────────────────────────────────────────

  /**
   * A row after a gap that reads as data of the current table: most of its
   * cells under value-checkable columns (money, date, phone, document, a
   * person name…) fit that column's type. It never starts another table,
   * however much text it has («Juan Pérez | Bogotá | VIP | 3001234567»).
   * Before the columns are decided they are typed from the sample so far.
   */
  private looksLikeDataRow(
    segment: Segment,
    cells: readonly string[],
  ): boolean {
    const columns = segment.columns ?? this.typeColumns(segment);
    let checked = 0;
    let fits = 0;
    for (const column of columns) {
      const text = cells[column.source_index] ?? '';
      if (text === '') continue;
      const fit = fitsColumn(text, column);
      if (fit === null) continue;
      checked++;
      if (fit) fits++;
    }
    return checked > 0 && fits * 2 >= checked;
  }

  /** Types the columns from the sample and emits the sampled rows. */
  private decide(segment: Segment): void {
    if (segment.columns) return;
    segment.columns = this.typeColumns(segment);
    const sample = segment.sample;
    segment.sample = [];
    for (const line of sample)
      line.cells.forEach((text, i) => {
        if (text !== '' && typeof line.values?.[i] !== 'number')
          for (const use of separatorUsesOf(text)) this.usesOf(segment, i).add(use);
      });
    for (const line of sample) this.emit(segment, line);
  }

  /** Columns typed from the current sample (the segment is not changed). */
  private typeColumns(segment: Segment): NormalizedColumn[] {
    const width = Math.max(
      segment.names.length,
      ...segment.sample.map((l) => l.cells.length),
    );
    const columns: NormalizedColumn[] = [];
    for (let i = 0; i < width; i++) {
      const values: string[] = [];
      const typed: string[] = [];
      for (const line of segment.sample) {
        const text = line.cells[i] ?? '';
        if (text === '') continue;
        values.push(text);
        if (typeof line.values?.[i] !== 'number') typed.push(text);
      }
      const named =
        segment.header_source !== 'positional' &&
        i < segment.names.length &&
        !/^Columna [A-Z]+$/.test(segment.names[i]);
      if (!named && !values.length && segment.header_source !== 'given')
        continue;
      columns.push(this.column(segment, columns.length, i, values, typed));
    }
    return columns;
  }

  private column(
    segment: Segment,
    index: number,
    sourceIndex: number,
    values: string[],
    typed: string[] = values,
  ): NormalizedColumn {
    const header = segment.names[sourceIndex] ?? positionalHeader(sourceIndex);
    // Under a band, the header cell decides the type; the band only when the
    // cell says nothing («Producto · Nombre» is a product name).
    const base = segment.base_names[sourceIndex] ?? '';
    const typingHeader =
      base !== '' && headerSemantic(base) !== null ? base : header;
    const semantics = inferColumnSemantics(
      typingHeader,
      values,
      this.locale,
      // The percents of a workbook tell their scale even when they are numbers.
      this.meta.text_rendering === 'sheetjs' ? values : typed,
      {
        typed,
        textRendering: this.meta.text_rendering,
        declared: this.meta.column_semantics?.[headerKey(header)],
      },
    );
    return {
      index,
      source_index: sourceIndex,
      header,
      header_key: headerKey(header),
      ...semantics,
    };
  }

  /** A later row filled a column the sample never saw: it becomes a column. */
  private appendColumn(
    segment: Segment,
    sourceIndex: number,
    values: string[],
    typed: string[] = values,
  ): void {
    const columns = segment.columns!;
    columns.push(
      this.column(segment, columns.length, sourceIndex, values, typed),
    );
  }

  /** What a figure after the sample changes in how its column reads the next ones. */
  private rereadDecimals(segment: Segment, column: NormalizedColumn, text: string): void {
    const declared = this.meta.column_semantics?.[column.header_key]?.decimal_separator;
    if (column.decimal_ambiguous || !readsFigure(text, column)) return;
    const seen = this.usesOf(segment, column.source_index);
    for (const use of separatorUsesOf(text)) seen.add(use);
    if (declared && !column.decimal_contradicts) {
      if (!contradictsSeparator(seen, declared) || (declared === ',' && column.decimal_separator === '.')) return;
      column.decimal_contradicts = true;
      delete column.decimal_separator;
    }
    const reading = decimalReading(seen);
    const three = seen.has('.three') || seen.has(',three');
    // An empty column keeps the text of its cells: no separator would read it.
    if (reading === 'ask' || (reading && three && column.semantic === 'empty')) {
      column.decimal_ambiguous = true;
      delete column.decimal_separator;
    } else if (reading) column.decimal_separator = reading;
  }

  private usesOf(segment: Segment, sourceIndex: number): Set<SeparatorUse> {
    const uses = segment.uses.get(sourceIndex) ?? new Set<SeparatorUse>();
    segment.uses.set(sourceIndex, uses);
    return uses;
  }

  private emit(segment: Segment, line: SourceLine): void {
    const columns = segment.columns!;
    const known = new Set(columns.map((c) => c.source_index));
    line.cells.forEach((text, i) => {
      if (text !== '' && !known.has(i)) {
        const native = typeof line.values?.[i] === 'number';
        this.appendColumn(segment, i, [text], native ? [] : [text]);
        known.add(i);
      }
    });
    // Past the sample a figure can still leave its column in doubt: it is asked.
    for (const c of columns) {
      const text = line.cells[c.source_index] ?? '';
      if (text === '' || typeof line.values?.[c.source_index] === 'number') continue;
      this.rereadDecimals(segment, c, text);
    }
    const row: NormalizedRow = {
      row_number: line.row_number,
      cells: columns.map((c) =>
        readCell(
          line.cells[c.source_index] ?? '',
          c,
          line.values?.[c.source_index],
          this.today,
        ),
      ),
    };
    columns.forEach((c, i) => {
      if (line.merged?.includes(c.source_index)) row.cells[i].merged = true;
    });
    columns.forEach((c, i) => {
      const error = line.errors?.get(c.source_index);
      if (error) row.cells[i] = { raw: error, value: null };
    });
    checkSeparateDv(columns, row.cells);
    const last = this.out[this.out.length - 1];
    if (last && last.table_key === segment.table_key) last.rows.push(row);
    else this.out.push({ table_key: segment.table_key, columns, rows: [row] });
  }

  private drain(): NormalizedRowBatch[] {
    const batches = this.out;
    this.out = [];
    return batches;
  }
}

/** A figure under a title that is added up («Precio unitario» or «Peso» are of each row). */
function isAddedUp(segment: Segment, fill: MergeFill): boolean {
  const title = headerKey(segment.base_names[fill.column] || segment.names[fill.column] || '');
  if (PER_UNIT.test(title) && !OF_ALL.test(title)) return false;
  return ADDED_UP.test(title) && (typeof fill.value === 'number' || parseNumberCell(fill.text) !== null || parseQuantityCell(fill.text) !== null);
}

const VALUE_CHECKED_TYPES = new Set<NormalizedColumn['semantic']>([
  'money',
  'percent',
  'number',
  'integer',
  'quantity',
  'date',
  'email',
  'phone',
  'document',
]);

/**
 * Whether a cell fits its column's type: `null` when the type accepts any
 * text (product, category, free text) and so tells nothing.
 */
function fitsColumn(text: string, column: NormalizedColumn): boolean | null {
  switch (column.semantic) {
    case 'person_name':
    case 'first_name':
    case 'last_name':
      return isPersonNameText(text);
    case 'company_name':
      return isCompanyText(text);
    default:
      if (!VALUE_CHECKED_TYPES.has(column.semantic)) return null;
      return readCell(text, column).issue === undefined;
  }
}

/** «DV», «Dígito de verificación»: the NIT DV in its own column (Siigo). */
function isDvHeader(key: string): boolean {
  return /(^| )(dv|digito de verificacion|digito verificacion|dig verificacion)$/.test(
    key,
  );
}

/**
 * The DV written in its own column is checked against the NIT of the nearest
 * document column on its left: the document cell gets `dv`/`provided_dv` and
 * `nit_dv_mismatch` when they differ. A cédula column (`cc`) has no DV.
 */
function checkSeparateDv(
  columns: readonly NormalizedColumn[],
  cells: NormalizedCell[],
): void {
  for (const dvColumn of columns) {
    if (!isDvHeader(dvColumn.header_key)) continue;
    const documentColumn = columns
      .filter(
        (c) =>
          c.semantic === 'document' && c.source_index < dvColumn.source_index,
      )
      .sort((a, b) => b.source_index - a.source_index)[0];
    if (!documentColumn) continue;
    const documentCell = cells[documentColumn.index];
    const provided = cells[dvColumn.index]?.raw ?? '';
    const document = documentCell?.document;
    if (!document || !/^\d$/.test(provided)) continue;
    if (document.kind !== 'nit' && document.kind !== 'unknown') continue;
    // A DV already written in the NIT cell («900123456-8») was checked there.
    if (document.provided_dv) continue;
    const dv = computeNitDv(document.number);
    documentCell.document = {
      kind: 'nit',
      number: document.number,
      dv,
      provided_dv: provided,
    };
    if (provided !== dv) documentCell.issue = 'nit_dv_mismatch';
  }
}

/**
 * Stage 3 entry point. `session()` for chunked sources; `normalize()` for a
 * table already in memory (a `RawTable` of the document readers, tests).
 */
export class TableNormalizer {
  constructor(private readonly options: TableNormalizerOptions = {}) {}

  session(meta: TableNormalizerSessionMeta): TableNormalizerSession {
    return new TableNormalizerSession(meta, this.options);
  }

  normalize(input: NormalizeInput): NormalizedTable[] {
    const session = this.session({
      table_key: input.table_key,
      locator: input.locator,
      headers: input.headers,
      merges: input.merges,
      text_rendering: input.text_rendering,
      column_semantics: input.column_semantics,
    });
    const batches = session.push(
      input.rows,
      input.first_row_number ?? 1,
      undefined,
      input.numbers,
    );
    const end = session.finish();
    const rowsByTable = new Map<string, NormalizedRow[]>();
    for (const batch of [...batches, ...end.batches]) {
      const rows = rowsByTable.get(batch.table_key) ?? [];
      rows.push(...batch.rows);
      rowsByTable.set(batch.table_key, rows);
    }
    return end.tables.map((table) => {
      const rows = rowsByTable.get(table.table_key) ?? [];
      const width = table.columns.length;
      // Rows emitted before a column was appended get its empty cell.
      for (const row of rows) {
        while (row.cells.length < width)
          row.cells.push({ raw: '', value: null });
      }
      return { ...table, rows };
    });
  }
}
