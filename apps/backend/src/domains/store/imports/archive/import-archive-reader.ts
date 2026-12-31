import { gunzipSync } from 'node:zlib';
import { detectImportFile, type DetectedImportFile } from '@common/ai-ingest/ingest-file.detector';
import type { S3Service } from '@common/services/s3.service';
import type { ExtractorInput } from '../contracts/import-target-handler.types';
import { isReadByParts, openLargeSource } from '../extract/tabular/large-source';
import { TabularExtractorRegistry } from '../extract/tabular/tabular-extractors';
import { IMPORT_FREE_TEXT_HEADER, ImportExtractError } from '../extract/tabular/tabular-limits';
import { NORMALIZER_DEFAULT_LOCALE } from '../normalize';
import type { ImportReadRow } from './import-rows-archive';

/**
 * Reads what an import kept, to archive it (§18.2, u6-02): the original file,
 * by parts, or the copy of the rows of a document (u6-23). Never the staging
 * and never the AI.
 *
 * The original is read whole: hidden sheets, every sheet and every column,
 * past the caps of the analysis, and every cell with its text, also the one
 * the normalizer refused.
 */

/** A row of the file with its physical number (1 = the first). `c` ends in its last cell with a value. */
export interface ArchiveRow {
  n: number;
  c: string[];
  /**
   * The numbers of a spreadsheet that `c` does not have whole, by column (0 =
   * the first of `c`): the cell shows «1,235» and is 1234.5678. Absent when
   * there is none, and in what was archived before u6-36.
   */
  r?: Record<number, string>;
}

/** Something of the file is in the row, even if the sheet shows none of it. */
export const hasArchiveContent = (row: ArchiveRow): boolean => row.c.length > 0 || row.r !== undefined;

/** Consecutive rows of one sheet or list of the file. */
export interface ArchiveFilePart {
  /** Key of the extractor («s1»): the tables of a sheet are `s1`, `s1-t2`… */
  raw_key: string;
  locator: string;
  /** Names that come apart from the rows (JSON, XML): the rows are only data. */
  headers: string[] | null;
  /** Figures and dates written by the spreadsheet reader (en-US). */
  rendered: boolean;
  rows: ArchiveRow[];
  done: boolean;
}

/** The original being read. */
export interface ArchiveFileParts extends AsyncIterable<ArchiveFilePart> {
  /**
   * Once read: something of the file nobody reads (the prose around the
   * tables of a Word, a PDF inside a ZIP). Only its original has it.
   */
  readonly left_out: boolean;
  /** Once read: it has free text, whose rows only the document lane reads. */
  readonly free_text: boolean;
}

export interface ArchiveFile {
  file_name: string;
  mime: string | null;
  size_bytes?: bigint | number | null;
}

/** Workbook inside a ZIP, by its locator («libro.xlsx · Hoja1»). */
const ZIP_WORKBOOK = /\.(xlsx|xlsm|xls|ods) · /i;

/** The text of a cell as it came. */
export function archiveCellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString();
  return typeof value === 'object' ? JSON.stringify(value) : String(value as number | boolean | bigint);
}

/** Without the empty cells at the end; a blank row is `[]`. */
export function archiveCells(row: readonly unknown[]): string[] {
  const cells = Array.from(row, archiveCellText);
  let width = cells.length;
  while (width > 0 && cells[width - 1].trim() === '') width -= 1;
  return cells.slice(0, width);
}

export class ImportArchiveReader {
  private readonly extractors: TabularExtractorRegistry;

  constructor(private readonly s3: Pick<S3Service, 'downloadFile' | 'downloadStream' | 'downloadHead'>) {
    this.extractors = new TabularExtractorRegistry({ openSource: async (key) => (await s3.downloadStream(key)).body });
  }

  /** The kept rows of a document, by table, in the order they were read. */
  async copy(key: string): Promise<Map<string, ImportReadRow[]>> {
    const tables = new Map<string, ImportReadRow[]>();
    const body = await this.s3.downloadFile(key);
    try {
      for (const line of gunzipSync(body).toString('utf8').split('\n')) {
        if (line === '') continue;
        const row = JSON.parse(line) as ImportReadRow;
        const rows = tables.get(row.table_key);
        if (rows) rows.push(row);
        else tables.set(row.table_key, [row]);
      }
    } catch {
      // S3 did answer: trying again gives the same bytes.
      throw new ImportExtractError('unreadable', 'La copia de las filas leídas está dañada.');
    }
    return tables;
  }

  /**
   * The original, chunk by chunk; `null` when it has no columns of its own (PDF,
   * photo). A text or a workbook over the cap of the analysis never comes whole to the memory
   * of the process (u6-12).
   */
  async original(key: string, file: ArchiveFile, storeId: number, signal?: AbortSignal, runId?: number): Promise<ArchiveFileParts | null> {
    if (isReadByParts(file.file_name, Number(file.size_bytes ?? 0))) {
      const large = await openLargeSource(this.s3, key, file, signal);
      return large && this.read(large.input, large.size_bytes, large.detected, file, storeId, signal, runId);
    }
    return this.parts(await this.s3.downloadFile(key), file, storeId, signal, runId);
  }

  parts(buffer: Buffer, file: ArchiveFile, storeId: number, signal?: AbortSignal, runId?: number): ArchiveFileParts | null {
    const detected = detectImportFile({ buffer, originalName: file.file_name, mimeType: file.mime ?? undefined });
    return detected && this.read({ buffer }, buffer.length, detected, file, storeId, signal, runId);
  }

  private read(
    input: Pick<ExtractorInput, 'buffer' | 's3_key'>,
    size_bytes: number,
    detected: DetectedImportFile,
    file: ArchiveFile,
    storeId: number,
    signal?: AbortSignal,
    runId?: number,
  ): ArchiveFileParts | null {
    const meta = { source_id: 0, file_name: file.file_name, mime: detected.mime, format: detected.format, size_bytes };
    const extractor = this.extractors.pick(meta);
    if (!extractor) return null;
    const workbook = extractor.key === 'xlsx';
    const read = { left_out: false, free_text: false };
    const chunks = extractor.extract(
      { ...meta, ...input },
      {
        store_id: storeId,
        run_id: runId,
        locale: NORMALIZER_DEFAULT_LOCALE,
        signal,
        whole: true,
        // Read whole, the only warnings left are about what stays out.
        onWarning: () => void (read.left_out = true),
      },
    );
    async function* parts(): AsyncGenerator<ArchiveFilePart> {
      for await (const chunk of chunks) {
        // Free text of a Word, a text or a ZIP: only the document lane reads it.
        if (chunk.headers?.[0] === IMPORT_FREE_TEXT_HEADER) {
          read.free_text = true;
          continue;
        }
        yield {
          raw_key: chunk.table_key,
          locator: chunk.locator,
          headers: chunk.headers ?? null,
          rendered: workbook || ZIP_WORKBOOK.test(chunk.locator),
          rows: chunk.rows.map((cells, i) => {
            const r = chunk.raw_numbers?.[i];
            return { n: chunk.first_row_number + i, c: archiveCells(cells), ...(r ? { r } : {}) };
          }),
          done: chunk.done,
        };
      }
    }
    return {
      [Symbol.asyncIterator]: parts,
      get left_out() {
        return read.left_out;
      },
      get free_text() {
        return read.free_text;
      },
    };
  }
}
