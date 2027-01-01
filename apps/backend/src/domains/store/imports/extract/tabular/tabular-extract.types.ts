import type { Readable } from 'stream';
import type {
  Extractor,
  ExtractorContext,
  ExtractorInput,
} from '../../contracts/import-target-handler.types';
import type { RawTableChunk } from '../../contracts/imports-contract';

/** Something an extractor warns about without failing (shown in Archivos). */
export interface TabularExtractWarning {
  code:
    | 'columns_truncated'
    | 'zip_entry_skipped'
    /** Only when the file is read `whole`: a Word with tables also has text outside them. */
    | 'text_outside_tables'
    /** Only when the file is read `whole`: a damaged sheet; otherwise the file is refused. */
    | 'sheet_unreadable';
  message: string;
  /** Sheet or ZIP entry the warning is about. */
  locator?: string;
}

/**
 * Context of the tabular extractors: the contract's `ExtractorContext` plus
 * the row cap of the run (`IMPORT_MAX_ROWS`, or `IMPORT_SPLIT_MAX_ROWS` for a
 * run the user asked to split, u2-10) and a warning sink.
 */
export interface TabularExtractorContext extends ExtractorContext {
  maxRows?: number;
  onWarning?: (warning: TabularExtractWarning) => void;
  /** Leaves the hidden sheets out: they were already counted (second reading). */
  skipHidden?: boolean;
  /**
   * The file as it came, for its historical archive (§18.2, u6-02): every
   * sheet, row and column, without the caps of the analysis, and an error of
   * a formula with its text. The columns after the last one with a value are
   * not read. The checks against bombs stay.
   */
  whole?: boolean;
  /** Import the file belongs to, only for the log of the platform. */
  run_id?: number;
}

/**
 * Opens a stored source as a byte stream (S3 `GetObject` body). Injected by
 * whoever wires the extractors (the analysis lane): the extractors never talk
 * to S3 themselves.
 */
export type ImportSourceOpener = (s3Key: string) => Promise<Readable>;

export interface TabularExtractorDeps {
  openSource?: ImportSourceOpener;
}

/**
 * What the tabular extractors add to the contract's chunk, for the analysis
 * only (it never travels to the frontend).
 */
export interface TabularChunk extends RawTableChunk {
  /** Hidden sheet: registered, never classified nor loaded (§5.6, §18.1). */
  hidden?: true;
  /**
   * Rows of the WHOLE table with some value, counted where they are read;
   * only in its last chunk. The analysis fails when the rows it accounts for
   * are not these (§18.1): a lost row never becomes a count that adds up.
   */
  value_rows?: number;
  /**
   * Cells of these rows that are numbers of the workbook and whose text has a
   * separator, flat: row (index in `rows`), column, number. «12.375» may be
   * 12.375 or a typed 12375: only the reader of the workbook can tell.
   */
  numbers?: number[];
  /**
   * Only reading a file whole (`whole`): the numbers of a spreadsheet that
   * `rows` does not have whole because of their format («1,235» of 1234.5678),
   * by position in `rows` and by column. Nobody loads them: the archive keeps them.
   */
  raw_numbers?: Record<number, Record<number, string>>;
}

/** An `Extractor` of §3.5 that also honours the tabular context. */
export interface TabularExtractor extends Extractor {
  extract(
    input: ExtractorInput,
    ctx: TabularExtractorContext,
  ): AsyncIterable<TabularChunk>;
}
