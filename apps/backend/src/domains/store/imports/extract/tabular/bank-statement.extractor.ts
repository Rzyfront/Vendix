import { extname } from 'path';
import { detectImportDelimiter } from '@common/ai-ingest/ingest-file.detector';
import { mapColumnsBySynonyms } from '@common/ai-ingest/sheets/column-mapper';
import { CsvStatementParser } from '../../../accounting/bank-reconciliation/parsers/csv-statement.parser';
import type {
  ColumnMappingConfig,
  ParsedTransaction,
  StatementParseResult,
} from '../../../accounting/bank-reconciliation/parsers/interfaces/parsed-transaction.interface';
import { Mt940StatementParser } from '../../../accounting/bank-reconciliation/parsers/mt940-statement.parser';
import { OfxStatementParser } from '../../../accounting/bank-reconciliation/parsers/ofx-statement.parser';
import { StatementParserFactory } from '../../../accounting/bank-reconciliation/parsers/statement-parser.factory';
import { IMPORT_LIMITS } from '../../contracts/import-decisions';
import type {
  ExtractorContext,
  ExtractorInput,
  ImportSourceMeta,
} from '../../contracts/import-target-handler.types';
import { readWholeSource } from './byte-source';
import { isBlankRow } from './csv-stream.extractor';
import {
  IMPORT_EXTRACT_CHUNK_ROWS,
  ImportExtractError,
  ImportRowLimitError,
} from './tabular-limits';
import type {
  TabularChunk,
  TabularExtractor,
  TabularExtractorContext,
  TabularExtractorDeps,
} from './tabular-extract.types';
import { BANK_STATEMENT_IMPORT_FIELDS, BANK_STATEMENT_UNREADABLE_PREFIX } from './bank-statement.fields';

/**
 * Bank statement extractor of the universal importer (odd/tasks/importador-
 * universal.md §5.3.1 «Gastos y extractos · Lectura», SP4; unit u3-14).
 *
 * - Recognises a statement by its content: OFX (`OFXHEADER:` or `<OFX>`),
 *   MT940 (`:20:` + `:61:`) and a bank CSV by its headers (date +
 *   description + debit/credit or amount, the synonyms of the
 *   `bank_statement` handler).
 * - Parses it with the SAME parsers as «Importar extracto» of Bancos
 *   (`StatementParserFactory`, unchanged): identical dates, amounts and bank
 *   ids (OFX `FITID`, MT940 and CSV derived ids) in both paths (C1, D4).
 * - Hands the movements as one table whose headers are the labels of the
 *   handler's fields (Fecha, Descripción, Débito, Crédito…): the rule level
 *   maps every column without AI and the table goes to `bank_statement`.
 *   The statement's own account number (OFX `ACCTID`, MT940 `:25:`) goes in
 *   «Cuenta del extracto», so a store with several accounts loads into the
 *   matching one without a card.
 * - Never loses a line silently: a damaged file is `unreadable`; a line the
 *   parser rejects becomes an error row of the table.
 *
 * Wiring: `TabularExtractorRegistry` lists it before `TextExtractor`. It
 * runs in the analysis workers, so its value imports stay pure: the field
 * labels come from `bank-statement.fields.ts` (never the handler, which
 * reaches `revert/` and the writers) and the Bancos parsers are in the
 * allow-list of `architecture.spec.ts` (u2-03 · S20).
 *
 * PDF with text (u4-01) and scans or photos (u4-02) do NOT come through
 * here: they reach the same handler through the general pipeline, whose
 * tables R recognises by the same headers.
 *
 * Reach of the CSV branch: a plain `.csv` is taken first by
 * `CsvStreamExtractor` (the detector never classes a CSV as `bank`), so a
 * bank CSV normally reaches `bank_statement` by its headers in the general
 * pipeline (spec «CSV de banco por el pipeline general»). The CSV branch
 * here only serves a source with a statement extension or classed `bank`
 * whose content is a CSV (a bank that exports its CSV as `.sta`, for
 * example); it is kept because the scope asks the extractor to recognise
 * it, and it parses with the same `CsvStatementParser` as Bancos.
 */

export type BankStatementFormat = 'ofx' | 'mt940' | 'csv';

/** File extensions that are statements by themselves. */
const STATEMENT_EXTENSIONS: Readonly<Record<string, 'ofx' | 'mt940'>> = {
  '.ofx': 'ofx',
  '.qfx': 'ofx',
  '.sta': 'mt940',
  '.mt940': 'mt940',
  '.940': 'mt940',
};

/** Name the factory picks its parser by (it routes by extension). */
const FACTORY_FILE_NAME: Readonly<Record<BankStatementFormat, string>> = {
  ofx: 'extracto.ofx',
  mt940: 'extracto.sta',
  csv: 'extracto.csv',
};

const labelOf = (key: string): string => {
  const field = BANK_STATEMENT_IMPORT_FIELDS.find((f) => f.key === key);
  if (!field) throw new Error(`bank statement field ${key} is not declared`);
  return field.label;
};

/** Columns of the extracted table: the labels of the handler's fields. */
export const BANK_STATEMENT_TABLE_HEADERS: readonly string[] = [
  labelOf('transaction_date'),
  labelOf('value_date'),
  labelOf('description'),
  labelOf('debit'),
  labelOf('credit'),
  labelOf('reference'),
  labelOf('external_id'),
  labelOf('counterparty'),
  labelOf('statement_account'),
];

/** Fields a bank CSV is recognised by (synonyms of the handler). */
type CsvField = 'transaction_date' | 'description' | 'debit' | 'credit' | 'amount' | 'reference' | 'external_id' | 'counterparty';
const CSV_FIELDS: readonly CsvField[] = ['transaction_date', 'description', 'debit', 'credit', 'amount', 'reference', 'external_id', 'counterparty'];

function csvSynonyms(): Record<CsvField, string[]> {
  const out = {} as Record<CsvField, string[]>;
  for (const key of CSV_FIELDS) {
    const field = BANK_STATEMENT_IMPORT_FIELDS.find((f) => f.key === key);
    out[key] = [...new Set([field?.label ?? key, ...(field?.synonyms ?? [])])];
  }
  return out;
}

/** First non-blank line of a text, split by its delimiter, unquoted. */
function csvHeaders(head: string): { headers: string[]; delimiter: string } | null {
  const line = head.split(/\r?\n/).find((l) => l.trim() !== '');
  if (!line) return null;
  const delimiter = detectImportDelimiter(head) ?? ',';
  const headers = line.split(delimiter).map((h) => h.trim().replace(/^"(.*)"$/, '$1').trim());
  return headers.length >= 3 ? { headers, delimiter } : null;
}

/**
 * Column mapping of a bank CSV for `CsvStatementParser`, or `null` when the
 * headers are not a bank statement: date, description and either debit and
 * credit, or one amount column.
 */
export function bankCsvColumnMapping(headers: readonly string[], sample?: string | readonly string[]): ColumnMappingConfig | null {
  const mapping = mapColumnsBySynonyms(headers, csvSynonyms());
  const column = new Map<CsvField, string>();
  for (const [header, field] of mapping) column.set(field, header);
  const date = column.get('transaction_date');
  const description = column.get('description');
  if (!date || !description) return null;
  const debit = column.get('debit');
  const credit = column.get('credit');
  const amount = column.get('amount');
  if (!(debit && credit) && !amount) return null;
  const lines = typeof sample === 'string' ? [sample] : [...(sample ?? [])];
  return {
    date_column: date,
    description_column: description,
    ...(debit && credit ? { debit_column: debit, credit_column: credit } : { amount_column: amount }),
    ...(column.get('reference') ? { reference_column: column.get('reference') } : {}),
    ...(column.get('external_id') ? { external_id_column: column.get('external_id') } : {}),
    ...(column.get('counterparty') ? { counterparty_column: column.get('counterparty') } : {}),
    // Colombian banks write day/month/year and «1.234,56»; ISO stays ISO.
    date_format: lines.some((l) => /(^|[;,\t"])\s*\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(l)) ? 'YYYY-MM-DD' : 'DD/MM/YYYY',
    decimal_separator: decimalSeparatorOf(lines),
  };
}

/**
 * Decimal separator of a bank CSV from its sample lines: an unambiguous
 * thousands group decides («1.234,56» → `,`; «1,234.56» → `.`); otherwise
 * a «,dd» at the end of a field in a line that has no «.dd» means `,`.
 * One line alone is not trusted to say `,` when another line says `.`.
 */
function decimalSeparatorOf(lines: readonly string[]): ',' | '.' {
  if (lines.some((l) => /\d\.\d{3},\d{1,2}\b/.test(l))) return ',';
  if (lines.some((l) => /\d,\d{3}\.\d{1,2}\b/.test(l))) return '.';
  const comma = lines.some((l) => /\d,\d{1,2}(?=\s*(["\t;]|$))/.test(l));
  const dot = lines.some((l) => /\d\.\d{1,2}(?=\s*(["\t;,]|$))/.test(l));
  return comma && !dot ? ',' : '.';
}

/** Up to 20 data lines after the header, for the CSV format guesses. */
function sampleLines(text: string): string[] {
  return text.split(/\r?\n/).filter((l) => l.trim() !== '').slice(1, 21);
}

/**
 * Statement format of a source by its first characters: OFX and MT940 by
 * signature, CSV by its headers. `null` when it is not a statement.
 */
export function detectBankStatementFormat(head: string): BankStatementFormat | null {
  const text = head.slice(0, 8192);
  if (/OFXHEADER\s*:/i.test(text) || /<OFX>/i.test(text)) return 'ofx';
  if (/(^|\n):20:/.test(text) && /(^|\n):61:/.test(text)) return 'mt940';
  const csv = csvHeaders(text);
  if (csv) {
    if (bankCsvColumnMapping(csv.headers, sampleLines(text))) return 'csv';
  }
  return null;
}

/** Local calendar day of a parser date (the parsers build local dates). */
function day(date: Date | undefined): string {
  if (!date || Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** One movement as a row of the table (`BANK_STATEMENT_TABLE_HEADERS`). */
function rowOf(tx: ParsedTransaction, externalId: string, statementAccount: string): string[] {
  const amount = Math.abs(tx.amount).toFixed(2);
  return [
    day(tx.date),
    day(tx.value_date),
    tx.description ?? '',
    tx.type === 'debit' ? amount : '',
    tx.type === 'credit' ? amount : '',
    tx.reference ?? '',
    externalId,
    tx.counterparty ?? '',
    statementAccount,
  ];
}

/**
 * A line the parser could not read, as a row with only its description:
 * the table shows it as an error in Revisar («La fecha es obligatoria…»)
 * instead of the movement disappearing without a word.
 */
function unreadableRow(message: string, statementAccount: string): string[] {
  return ['', '', `${BANK_STATEMENT_UNREADABLE_PREFIX} ${message}`, '', '', '', '', '', statementAccount];
}

/**
 * Ids to hand for each movement. A derived id (MT940 always, CSV without an
 * id column: the parsers hash date, amount and text) that repeats inside
 * the file is NOT a bank id — two equal fees the same day would collapse
 * into one. Those are handed blank, so the importer numbers the repeated
 * rows (ordinal `imp:` id) and loads both. Bank ids (OFX `FITID`, an id
 * column) are kept as they come.
 */
function externalIdsOf(transactions: readonly ParsedTransaction[], derived: boolean): string[] {
  const ids = transactions.map((tx) => tx.external_id ?? '');
  if (!derived) return ids;
  const seen = new Map<string, number>();
  for (const id of ids) if (id !== '') seen.set(id, (seen.get(id) ?? 0) + 1);
  return ids.map((id) => ((seen.get(id) ?? 0) > 1 ? '' : id));
}

/** The legacy parsers, wired like `AccountingModule` does (no dependencies). */
export function bankStatementParserFactory(): StatementParserFactory {
  return new StatementParserFactory(new CsvStatementParser(), new OfxStatementParser(), new Mt940StatementParser());
}

export class BankStatementExtractor implements TabularExtractor {
  readonly key = 'bank_statement';

  constructor(
    private readonly deps: TabularExtractorDeps = {},
    private readonly factory: StatementParserFactory = bankStatementParserFactory(),
  ) {}

  /** Sources the detector classed as `bank` or with a statement extension. */
  canHandle(src: ImportSourceMeta): boolean {
    return src.format === 'bank' || extname(src.file_name ?? '').toLowerCase() in STATEMENT_EXTENSIONS;
  }

  async *extract(
    input: ExtractorInput,
    ctx: ExtractorContext | TabularExtractorContext,
  ): AsyncIterable<TabularChunk> {
    const maxBytes = IMPORT_LIMITS.maxBytesByFormat.text;
    const buffer = await readWholeSource(input, this.deps, maxBytes, ctx.signal);
    const head = buffer.toString('utf-8', 0, Math.min(buffer.length, 8192));
    const format = detectBankStatementFormat(head) ?? STATEMENT_EXTENSIONS[extname(input.file_name ?? '').toLowerCase()] ?? null;
    if (!format) {
      throw new ImportExtractError('unsupported', 'Este archivo no parece un extracto bancario (OFX, MT940 o CSV del banco).');
    }
    let mapping: ColumnMappingConfig | undefined;
    if (format === 'csv') {
      const csv = csvHeaders(head);
      mapping = (csv && bankCsvColumnMapping(csv.headers, sampleLines(head))) || undefined;
    }

    let result: StatementParseResult;
    try {
      result = await this.factory.parse(buffer, FACTORY_FILE_NAME[format], mapping);
    } catch (error) {
      const detail = error instanceof Error && error.message ? ` (${error.message})` : '';
      throw new ImportExtractError('unreadable', `No pudimos leer el extracto${detail}. Revisa que el archivo no esté dañado.`);
    }
    const errors = result.errors ?? [];
    // The parsers catch and report instead of throwing: a damaged file
    // comes back as no movements plus errors, never as an empty statement.
    if (result.transactions.length === 0 && errors.length > 0) {
      throw new ImportExtractError('unreadable', `No pudimos leer el extracto (${errors[0]}). Revisa que el archivo no esté dañado.`);
    }
    const statementAccount = result.account_number?.trim() ?? '';
    const derived = format === 'mt940' || (format === 'csv' && !mapping?.external_id_column);
    const ids = externalIdsOf(result.transactions, derived);
    const rows: string[][] = [
      ...result.transactions.map((tx, i) => rowOf(tx, ids[i], statementAccount)),
      ...errors.map((message) => unreadableRow(message, statementAccount)),
    ];
    const maxRows = (ctx as TabularExtractorContext).maxRows ?? IMPORT_LIMITS.maxRowsPerTable;
    if (rows.length > maxRows) throw new ImportRowLimitError(rows.length, maxRows);

    const locator = 'Extracto';
    if (rows.length === 0) {
      yield { table_key: 'b1', locator, headers: [...BANK_STATEMENT_TABLE_HEADERS], rows: [], first_row_number: 1, done: true, value_rows: 0 };
      return;
    }
    const withValue = rows.filter((row) => !isBlankRow(row)).length;
    for (let at = 0; at < rows.length; at += IMPORT_EXTRACT_CHUNK_ROWS) {
      const done = at + IMPORT_EXTRACT_CHUNK_ROWS >= rows.length;
      yield {
        table_key: 'b1',
        locator,
        headers: [...BANK_STATEMENT_TABLE_HEADERS],
        rows: rows.slice(at, at + IMPORT_EXTRACT_CHUNK_ROWS),
        first_row_number: at + 1,
        done,
        ...(done ? { value_rows: withValue } : {}),
      };
    }
  }
}
