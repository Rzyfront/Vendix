/**
 * Stage 3 of the gateway (§3.1): `RawTable` → `NormalizedTable`.
 *
 * The normalizer finds the header row, splits several tables of one sheet,
 * drops title/total/blank rows, reads every cell by the semantic type of its
 * column and marks the columns that hold personal data. That mark is what the
 * D8 masker of u2-01 (§3.4 rule 3) uses to replace a whole column.
 *
 * Pure and deterministic: no AI, no I/O, no business writes (R5).
 */

/**
 * Semantic type of a column. `person_name`, `first_name`, `last_name`,
 * `email`, `phone`, `document` and `address` are personal (§3.4 rule 3);
 * the masker keeps `product_name`, `category`, `brand`, `color` and `size`
 * one-word values that happen to be in the name dictionary («Rosa»).
 */
export const IMPORT_SEMANTIC_TYPES = [
  'person_name',
  'first_name',
  'last_name',
  'email',
  'phone',
  'document',
  'address',
  'company_name',
  'city',
  'product_name',
  'category',
  'brand',
  'color',
  'size',
  'sku',
  'barcode',
  'account_code',
  'date',
  'money',
  'percent',
  'quantity',
  'unit',
  'number',
  'integer',
  'boolean',
  'text',
  'empty',
] as const;

export type ImportSemanticType = (typeof IMPORT_SEMANTIC_TYPES)[number];

/** §3.4 rule 3: columns replaced whole before going to the classifier. */
export const IMPORT_PERSONAL_SEMANTIC_TYPES: readonly ImportSemanticType[] = [
  'person_name',
  'first_name',
  'last_name',
  'email',
  'phone',
  'document',
  'address',
];

/** Kind of identity document a `document` column carries. */
export type ImportDocumentKind = 'nit' | 'cc' | 'ce' | 'passport' | 'mixed';

/** Order of day, month and year in the dates of a column. */
export type ImportDateOrder = 'dmy' | 'mdy' | 'ymd';

/**
 * How the extractor wrote the text of its cells. `sheetjs`: the spreadsheet
 * extractor (XLSX/XLS/ODS, `sheet_to_json` with `raw: false`) renders numeric
 * and date cells with SheetJS, always in en-US: «1,234.56», «0.125» and the
 * default short date (numFmt 14) as «m/d/yy», whatever the store locale.
 * Unset: text as the user wrote it (CSV, TXT, JSON strings, document readers).
 */
export type NormalizeTextRendering = 'sheetjs';

/** Why a cell could not be read as its column's type (never silent). */
export type NormalizeCellIssue =
  | 'invalid_number'
  | 'invalid_date'
  | 'invalid_email'
  | 'invalid_phone'
  | 'nit_dv_mismatch'
  | 'invalid_document';

/** Rows the normalizer drops, each one reported with its source row number. */
export type NormalizeSkipReason =
  /** Text above the header («Reporte de terceros», company, date…). */
  | 'title'
  /** Blank row inside the data. */
  | 'blank'
  /** «Total», «Subtotal», «Gran total»… with figures. */
  | 'total'
  /** One-cell text after the data («Generado por…»). */
  | 'footer'
  /** The header repeated (page breaks of an export). */
  | 'repeated_header';

export interface NormalizeSkippedRow {
  row_number: number;
  reason: NormalizeSkipReason;
}

export interface NormalizedColumn {
  /** Position in the normalized row (0-based). */
  index: number;
  /** Position in the source row (0-based). */
  source_index: number;
  /** Clean header: «Datos del cliente · Nombre», «Columna C», «Precio (2)». */
  header: string;
  /** `headerKey(header)`: accent-free, lower-case key used by the mappers. */
  header_key: string;
  semantic: ImportSemanticType;
  /** `true` for the types of `IMPORT_PERSONAL_SEMANTIC_TYPES` (§3.4 rule 3). */
  personal: boolean;
  /** Share of the sampled non-empty cells that agree with `semantic`, 0..1. */
  confidence: number;
  /** `document` columns: which document (NIT columns validate the DV). */
  document_kind?: ImportDocumentKind;
  /** `date` columns: order used to read them. */
  date_order?: ImportDateOrder;
  /**
   * `date` columns where no value tells day from month (all parts ≤ 12): read
   * as `date_order` (store locale) but worth the K `format` question (D19).
   */
  date_ambiguous?: boolean;
  /**
   * Numeric columns where a written `,` or `.` reads as thousands in some
   * cells («2,500» → 2500) and as decimals in others («1,5» → 1.5): read
   * with `parseMoneyCell` (same as the writer) but worth the K `format`
   * question (D19). Native numbers (JSON) never count. Also a column whose
   * only figures with a separator have three digits after it («5.000»,
   * «12,000»), whatever the source and the row they come in.
   */
  decimal_ambiguous?: boolean;
  /** Its figures say the opposite of the separator the source-system profile declares: the one of the profile never settles the doubt. */
  decimal_contradicts?: true;
  /**
   * `percent` columns mixing written percents («19%» → 19) with fractions
   * («0,19» → 0.19): values are kept as read, the scale is for the user.
   */
  percent_scale_mixed?: boolean;
  /**
   * Numeric columns of a `sheetjs` source whose written figures are all in
   * the en-US form SheetJS renders and at least one can only be en-US
   * («1,234.56», «0.125», «1.5»): `.` is the decimal separator, and those figures reach `parseMoneyCell` as numbers, like a
   * native value. In any source, the one of a figure that starts with zero
   * («0,500») when no other contradicts it. `,`: a source-system profile declared it as the decimal
   * separator (D19); figures in the «4.500,50» / «320,125» form are read with
   * it (`.` as thousands) and reach `parseMoneyCell` as numbers.
   * Unset: the text goes to `parseMoneyCell` as written.
   */
  decimal_separator?: '.' | ',';
  /** `money` columns: ISO currency when the header or the values say it. */
  currency?: string;
  /** `quantity` columns: dominant unit («kg», «und», «lt»…). */
  unit?: string;
  /**
   * Text columns (product, category, brand, free text) where a fair share of
   * the cells end in a quantity with its unit («Arroz Diana 500 g»): worth
   * the K `format` question `unit: { strip, field }` (§7.7, D19).
   */
  embedded_unit?: true;
  /**
   * Text columns where most cells hold two fields joined by the same
   * separator of the closed `split` domain («Camisa roja talla M» →
   * `' talla '`): worth the K `format` question `split` (§7.7, D19).
   */
  compound_separator?: string;
}

/** Parsed identity document (NIT keeps its DV apart, always derived). */
export interface NormalizedDocument {
  /** `unknown`: a number in a mixed column («NIT/CC») with no prefix or DV. */
  kind: Exclude<ImportDocumentKind, 'mixed'> | 'unknown';
  /** Digits only (letters kept upper-case for passports and CE). */
  number: string;
  /** NIT only: DV derived with the DIAN modulo-11 algorithm. */
  dv?: string;
  /** NIT only: DV written in the file, when it had one. */
  provided_dv?: string | null;
}

export interface NormalizedCell {
  /** The cell as it came, trimmed (`''` for an empty cell). */
  raw: string;
  /**
   * Typed value: `number` for money/number/percent/quantity, ISO
   * `YYYY-MM-DD` for dates, `boolean`, canonical strings for email, phone
   * (`+57…`) and documents (number without DV), cleaned text otherwise.
   * `null` for an empty cell or one that could not be read (see `issue`).
   *
   * Invariant for staging and the writers (u2-02 parity spec, u2-05): store
   * and write this `value`, never re-parse `raw`. A figure rendered by
   * SheetJS in en-US («0.125» with `decimal_separator: '.'`) is 0.125 here,
   * while `parseMoneyCell('0.125')` on the raw text gives 125.
   */
  value: string | number | boolean | null;
  issue?: NormalizeCellIssue;
  /**
   * The cell was a number in the source and its text has a separator («12.375»
   * of a spreadsheet, 0.125 of a JSON): this is the number, whatever its column
   * reads and whoever answers how its texts are written.
   */
  native?: number;
  /** The file has one count merged over this row and others: it stays in the first one. */
  merged?: true;
  /** `document` cells. */
  document?: NormalizedDocument;
  /** `quantity` cells whose unit differs from the column's. */
  unit?: string;
}

export interface NormalizedRow {
  /** 1-based row number in the source (sheet row, line, record). */
  row_number: number;
  cells: NormalizedCell[];
}

/**
 * Figures of the «Total» row of a table, by `NormalizedColumn.index`: numbers
 * only, never a document nor a name (u6-13, S26b).
 */
export interface NormalizedSourceTotals {
  row_number: number;
  values: Record<string, string>;
  /** The digits and separators of the ones written as text: the person may say later which one is the decimal. */
  texts?: Record<string, string>;
}

export interface NormalizedTable {
  /** `<source table_key>` or `<source table_key>.t<n>` for the n-th table of a sheet. */
  table_key: string;
  /** Source table it came from. */
  source_table_key: string;
  /** Sheet name, or «tabla 2 de Hoja1» when one sheet holds several tables. */
  locator: string;
  /**
   * `detected`: header row found in the data (`header_row_number`);
   * `given`: headers came with the source (JSON keys, XML elements);
   * `positional`: no header, columns named «Columna A, B…».
   */
  header_source: 'detected' | 'given' | 'positional';
  /** 1-based source row of the detected header; `null` otherwise. */
  header_row_number: number | null;
  /** Row of the group titles joined to the header; `null` without one. */
  header_band_row_number: number | null;
  /**
   * What is written above the header, top down, when it reads as a name
   * («Ferretería Prueba», «CLIENTES»). Only a hint to classify it: never
   * stored nor sent to the classifier.
   */
  titles?: string[];
  columns: NormalizedColumn[];
  rows: NormalizedRow[];
  skipped: NormalizeSkippedRow[];
  /** The total the file itself says of the whole table; absent without one, or with several that differ. */
  source_totals?: NormalizedSourceTotals;
}

/** A merged range of the source (1-based rows, 0-based columns, inclusive). */
export interface NormalizeMergedRange {
  first_row: number;
  last_row: number;
  first_col: number;
  last_col: number;
}

/**
 * Rows normalized from one push, for one output table. A column appended
 * later (a cell the sample never saw) is not back-filled in batches already
 * handed out: their rows have fewer cells than `columns`, and a missing
 * trailing cell is empty (`normalize()` pads them itself).
 */
export interface NormalizedRowBatch {
  table_key: string;
  /** The columns its cells are under. The list itself: it grows with the table. */
  columns: readonly NormalizedColumn[];
  rows: NormalizedRow[];
}

export interface TableNormalizerOptions {
  /** Store locale (§3.5 `ExtractorContext.locale`). Default `es-CO`. */
  locale?: string;
  /**
   * Data rows read to decide the semantic type of each column. The rest are
   * read with the decided type.
   */
  sampleRows?: number;
  /**
   * Today as ISO `YYYY-MM-DD`: decides the century of a two-digit birth year
   * («1/1/28» is 1928 while 2028 is in the future). Default: the clock when
   * the session starts. Fix it to keep a reading deterministic.
   */
  today?: string;
}

/**
 * Type of a column declared by whoever knows the file (a source-system
 * profile, D19): the normalizer reads the column with it instead of inferring
 * one. Keyed by `headerKey` of the header in `NormalizeInput.column_semantics`.
 */
export interface NormalizeDeclaredColumn {
  semantic: ImportSemanticType;
  /** `document` columns: what the column holds (no per-cell guess). */
  document_kind?: Exclude<ImportDocumentKind, 'mixed'>;
  /** `date` columns: the order the system writes (never ambiguous). */
  date_order?: ImportDateOrder;
  /** Numeric columns: the decimal separator the system writes. */
  decimal_separator?: ',' | '.';
}

/** What the normalizer reads: a `RawTable` or the rows of its chunks. */
export interface NormalizeInput {
  table_key: string;
  locator: string;
  /**
   * Known headers (JSON keys, XML elements): no header detection and no
   * table split; every row is data.
   */
  headers?: string[];
  rows: unknown[][];
  /** Source row number of `rows[0]`. Default 1. */
  first_row_number?: number;
  /**
   * Merged ranges of the sheet. Inside the data, a range spanning several
   * rows repeats its value down its first column; one-row ranges (titles, section
   * labels) and ranges anchored on or above the header row (title, band, header)
   * keep the value in the anchor only.
   * Note: `RawTableChunk` does not carry merges yet (u0-03/u1-04).
   */
  merges?: NormalizeMergedRange[];
  /**
   * How the extractor rendered the cell text (`sheetjs` for spreadsheets).
   * Note: `RawTableChunk` does not carry it yet (u0-03/u1-04).
   */
  text_rendering?: NormalizeTextRendering;
  /** `TabularChunk.numbers` of `rows`. */
  numbers?: readonly number[];
  /**
   * Declared column types by `headerKey` (source-system profiles, u2-12).
   * A declared column skips type inference; the rest infer as usual.
   */
  column_semantics?: Readonly<Record<string, NormalizeDeclaredColumn>>;
}
