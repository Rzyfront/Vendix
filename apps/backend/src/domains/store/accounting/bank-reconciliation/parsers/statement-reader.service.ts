import { Injectable } from '@nestjs/common';
import { extname } from 'path';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import {
  inflateZipEntry,
  readZipDirectory,
} from '../../../imports/extract/tabular/zip-guard';
import { ImportExtractError } from '../../../imports/extract/tabular/tabular-limits';
import {
  AttachmentUnreadableError,
  parseCsv,
  readPdfLayout,
  readSheetValues,
  SheetCell,
} from '../../../vexi/attachment-text-extractor';
import {
  ColumnMappingConfig,
  StatementParseResult,
} from './interfaces/parsed-transaction.interface';
import { findBank, findBankInBody, StatementBank } from './statement-bank.util';
import {
  findStatementTable,
  isMoney,
  linesFromCells,
  linesFromPdf,
  readStatementTable,
  TableReading,
  TextLine,
} from './statement-table.util';
import { StatementParserFactory } from './statement-parser.factory';

export const MAX_STATEMENT_BYTES = 10 * 1024 * 1024;

export type StatementFormat = 'csv' | 'ofx' | 'mt940' | 'pdf' | 'sheet';

/** Tabla transcrita por la IA: textos tal como están impresos. */
export interface TranscribedTable {
  headers: string[];
  rows: SheetCell[][];
}

export interface StatementReading {
  format: StatementFormat;
  result: StatementParseResult;
  bank: StatementBank | null;
  /**
   * El banco está en el encabezado. Si solo se nombra en otra parte puede ser
   * publicidad o el destino de un envío: sirve para avisar, no para bloquear.
   */
  bank_in_header: boolean;
  period: { start: Date; end: Date };
  /** `movements`: el extracto no imprime el periodo; sale de las fechas. */
  period_source: 'header' | 'movements';
  break_at?: Date;
}

export interface StatementFile {
  buffer: Buffer;
  filename: string;
  format: StatementFormat;
}

/**
 * El archivo se abrió, pero las reglas no entendieron sus movimientos: es el
 * único caso en que se ofrece la lectura con IA.
 */
export class StatementNotRecognizedError extends Error {
  constructor(
    message: string,
    /** Texto por página; vacío si el PDF es una foto. */
    readonly pages: string[],
    readonly format: StatementFormat,
  ) {
    super(message);
  }
}

const parseError = (message: string) =>
  new VendixHttpException(ErrorCodes.STATEMENT_PARSE_ERROR, message);

const SUPPORTED = new Set([
  '.pdf', '.xls', '.xlsx', '.csv', '.txt', '.ofx', '.qfx', '.sta', '.mt940', '.940',
]);
const NO_MOVEMENTS = 'No encontramos la tabla de movimientos.';

/**
 * QUI-1330 — lector único de extractos: PDF, Excel y ZIP, y los formatos de
 * siempre por `StatementParserFactory`, cuya firma no cambia.
 */
@Injectable()
export class StatementReaderService {
  constructor(private readonly factory: StatementParserFactory) {}

  /** Saca el extracto del ZIP y reconoce el tipo por su contenido. */
  async open(buffer: Buffer, filename: string): Promise<StatementFile> {
    if (!buffer?.length) throw parseError('El archivo está vacío.');
    if (buffer.length > MAX_STATEMENT_BYTES) {
      throw parseError('El archivo pesa más de 10 MB.');
    }
    const extension = extname(filename).toLowerCase();
    if (startsWith(buffer, 'PK') && extension !== '.xlsx') {
      return this.unzip(buffer);
    }
    return this.identify(buffer, filename);
  }

  async read(
    file: StatementFile,
    options: {
      password?: string;
      column_mapping?: ColumnMappingConfig;
      transcribed?: TranscribedTable[];
      /** Texto del original: la IA no devuelve cuenta, banco ni periodo. */
      original_pages?: string[];
    } = {},
  ): Promise<StatementReading> {
    if (options.transcribed) {
      return this.fromLines(
        file.format,
        options.transcribed.flatMap(({ headers, rows }, page) =>
          linesFromCells([headers, ...rows], page),
        ),
        options.original_pages,
        headerTexts(options.original_pages ?? []),
      );
    }
    try {
      switch (file.format) {
        case 'pdf':
          return await this.readPdf(file, options.password);
        case 'sheet':
          return await this.readSheet(file);
        default:
          return await this.readText(file, options.column_mapping);
      }
    } catch (error) {
      if (error instanceof AttachmentUnreadableError) {
        throw parseError(error.message);
      }
      throw error;
    }
  }

  // ─── Archivo ───────────────────────────────────────────────────────

  private async unzip(buffer: Buffer): Promise<StatementFile> {
    try {
      const entries = readZipDirectory(buffer);
      // Un Excel renombrado también es un ZIP.
      if (entries.some((entry) => entry.name === 'xl/workbook.xml')) {
        return { buffer, filename: 'extracto.xlsx', format: 'sheet' };
      }
      const statements = entries.filter(
        (entry) =>
          !entry.isDirectory &&
          !/(^|\/)(__MACOSX\/|\.)/.test(entry.name) &&
          SUPPORTED.has(extname(entry.name).toLowerCase()),
      );
      if (statements.length !== 1) {
        throw parseError(
          statements.length === 0
            ? 'El ZIP no trae un extracto en PDF, Excel, CSV, OFX o MT940.'
            : 'El ZIP trae varios extractos. Sube uno a la vez.',
        );
      }
      const [entry] = statements;
      const content = await inflateZipEntry(entry, MAX_STATEMENT_BYTES);
      return this.identify(content, entry.name.split('/').pop() as string);
    } catch (error) {
      if (error instanceof ImportExtractError) throw parseError(error.message);
      throw error;
    }
  }

  private identify(buffer: Buffer, filename: string): StatementFile {
    const extension = extname(filename).toLowerCase();
    if (buffer.subarray(0, 1024).includes('%PDF-')) {
      return { buffer, filename, format: 'pdf' };
    }
    if (
      extension === '.xls' ||
      extension === '.xlsx' ||
      startsWith(buffer, '\xd0\xcf\x11\xe0')
    ) {
      return { buffer, filename, format: 'sheet' };
    }
    if (!SUPPORTED.has(extension) || extension === '.pdf') {
      throw parseError(
        extension === '.pdf'
          ? 'El archivo no es un PDF válido.'
          : 'Sube el extracto en PDF, Excel, CSV, OFX, MT940 o ZIP.',
      );
    }
    // Excel guarda el CSV con una marca invisible al inicio que se pega al
    // nombre de la primera columna.
    const has_bom = startsWith(buffer, '\xef\xbb\xbf');
    const content = has_bom ? buffer.subarray(3) : buffer;
    return {
      buffer: content,
      filename,
      format: this.factory.getParser(filename, content),
    };
  }

  // ─── Lectura por formato ───────────────────────────────────────────

  private async readPdf(
    file: StatementFile,
    password?: string,
  ): Promise<StatementReading> {
    const layout = await readPdfLayout(file.buffer, password);
    if (layout.status !== 'ok') {
      throw new VendixHttpException(
        layout.status === 'password_required'
          ? ErrorCodes.BANK_STATEMENT_PASSWORD_REQUIRED
          : ErrorCodes.BANK_STATEMENT_PASSWORD_INCORRECT,
      );
    }
    const lines = linesFromPdf(layout.pages);
    const pages = layout.pages.map((_, page) =>
      plainText(lines.filter((line) => line.page === page)),
    );
    return this.fromLines('pdf', lines, pages);
  }

  private async readSheet(file: StatementFile): Promise<StatementReading> {
    const sheets = (await readSheetValues(file.buffer)).map((rows) =>
      linesFromCells(rows),
    );
    const with_table = sheets.filter(
      (lines) => (findStatementTable(lines)?.rows.length ?? 0) > 0,
    );
    if (with_table.length > 1) {
      throw parseError(
        'El Excel trae movimientos en varias hojas. Deja una sola y súbelo otra vez.',
      );
    }
    return this.fromLines(
      'sheet',
      with_table[0] ?? sheets.flat(),
      sheets.map(plainText),
    );
  }

  private fromLines(
    format: StatementFormat,
    lines: TextLine[],
    pages: string[] = [],
    context: string[] = [],
  ): StatementReading {
    const unknown = (reason: string) =>
      new StatementNotRecognizedError(reason, pages, format);
    const table = findStatementTable(lines);
    if (!table || table.rows.length === 0) throw unknown(NO_MOVEMENTS);
    let reading: TableReading;
    try {
      reading = readStatementTable(table, context);
    } catch (error) {
      throw unknown((error as Error).message);
    }
    if (reading.transactions.length === 0) {
      // La fila se encontró y se rechazó: otra lectura diría lo mismo.
      throw parseError(reading.errors[0] ?? NO_MOVEMENTS);
    }
    const text = (items: TextLine[]) =>
      items.flatMap((line) => line.cells.map((cell) => cell.text)).join(' ');
    const { transactions, errors, account_number, account_candidates } =
      reading;
    const header_bank =
      findBank(text(table.loose.slice(0, table.heading))) ??
      // Con lectura de IA la tabla no trae encabezado: se mira el original.
      findBank(context.length > 0 ? pageHeader(pages[0]) : '');
    return {
      format,
      result: {
        transactions,
        errors,
        account_number,
        account_candidates,
        opening_balance: reading.opening_balance,
        closing_balance: reading.closing_balance,
      },
      bank:
        header_bank ??
        findBankInBody(text(table.loose)) ??
        findBankInBody(context.join(' ')),
      bank_in_header: !!header_bank,
      ...periodOf(transactions, reading.period),
      break_at: reading.break_at,
    };
  }

  /** CSV, OFX y MT940: los lectores de siempre. */
  private async readText(
    file: StatementFile,
    column_mapping?: ColumnMappingConfig,
  ): Promise<StatementReading> {
    let result: StatementParseResult;
    try {
      result = await this.factory.parse(
        file.buffer,
        file.filename,
        column_mapping,
      );
    } catch (error) {
      throw parseError((error as Error).message);
    }
    result.errors = result.errors.map((error) =>
      error.replace(/^(Row|Transaction) (\d+):/, 'Fila $2:'),
    );
    if (result.transactions.length === 0) {
      throw parseError(
        result.errors[0] ??
          'No encontramos movimientos en el archivo. Revisa las columnas elegidas.',
      );
    }
    const reading: StatementReading = {
      format: file.format,
      result,
      bank: null,
      bank_in_header: false,
      ...periodOf(result.transactions),
    };
    return file.format === 'csv' ? this.withCsvBalances(file, reading) : reading;
  }

  /** Si el CSV trae la columna de saldo, no hay que pedirlos. */
  private withCsvBalances(
    file: StatementFile,
    reading: StatementReading,
  ): StatementReading {
    const text = file.buffer.toString('utf8');
    const first = text.split(/\r?\n/, 1)[0];
    const delimiter = first.split(';').length > first.split(',').length ? ';' : ',';
    try {
      const table = findStatementTable(
        linesFromCells(parseCsv(text, delimiter)),
      );
      if (!table) return reading;
      const { transactions, opening_balance, closing_balance, break_at } =
        readStatementTable(table);
      if (transactions.length !== reading.result.transactions.length) {
        return reading;
      }
      return {
        ...reading,
        result: { ...reading.result, opening_balance, closing_balance },
        break_at,
      };
    } catch {
      return reading;
    }
  }
}

/** Lo impreso arriba del primer valor de la página. */
function pageHeader(page = ''): string {
  const lines = page.split('\n').map((line) => line.split(' | '));
  const first = lines.findIndex((cells) => cells.some(isMoney));
  return (first === -1 ? lines : lines.slice(0, first)).flat().join(' ');
}

/** Renglones sin valores: el de un movimiento puede nombrar otra cuenta. */
function headerTexts(pages: string[]): string[] {
  return pages
    .flatMap((page) => page.split('\n'))
    .map((line) => line.split(' | '))
    .filter((cells) => !cells.some(isMoney))
    .map((cells) => cells.join(' '));
}

function plainText(lines: TextLine[]): string {
  return lines
    .map((line) => line.cells.map((cell) => cell.text).join(' | '))
    .join('\n');
}

function startsWith(buffer: Buffer, mark: string): boolean {
  return buffer.subarray(0, mark.length).toString('latin1') === mark;
}

function periodOf(
  transactions: StatementParseResult['transactions'],
  printed?: { start: Date; end: Date },
): Pick<StatementReading, 'period' | 'period_source'> {
  if (printed) return { period: printed, period_source: 'header' };
  const times = transactions.map((tx) => tx.date.getTime());
  return {
    period: {
      start: new Date(times.reduce((a, b) => Math.min(a, b))),
      end: new Date(times.reduce((a, b) => Math.max(a, b))),
    },
    period_source: 'movements',
  };
}
