import { sniffBinaryMime } from '../utils/file-signature.util';

/**
 * Real type of an uploaded file for ai-ingest, decided by its bytes and only
 * then by its extension. The multipart `mimetype` (and the one the ai-scan
 * worker rebuilds from the S3 key) cannot be trusted: a `.xlsx` downloaded
 * back from S3 used to arrive as `image/jpeg` and was sent to the model as a
 * picture.
 */
export type IngestFileKind = 'sheet' | 'pdf' | 'image';
export type IngestSheetFormat = 'xlsx' | 'xls' | 'csv';

export interface DetectedIngestFile {
  kind: IngestFileKind;
  /** Canonical MIME of the detected type. */
  mime: string;
  sheetFormat?: IngestSheetFormat;
  extension: string;
}

export interface IngestFileLike {
  buffer: Buffer;
  originalName?: string | null;
  mimeType?: string | null;
}

const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const XLS_MIME = 'application/vnd.ms-excel';
const CSV_MIME = 'text/csv';

const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04];
const OLE_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const HEIC_BRANDS = ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'];
const TEXT_EXTENSIONS = ['csv', 'txt', 'tsv'];
const TEXT_MIMES = ['text/csv', 'application/csv', 'text/plain', 'text/tab-separated-values'];

function startsWith(buffer: Buffer, bytes: number[]): boolean {
  if (buffer.length < bytes.length) return false;
  return bytes.every((b, i) => buffer[i] === b);
}

export function fileExtension(name?: string | null): string {
  const base = (name ?? '').split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

function isHeic(buffer: Buffer): boolean {
  if (buffer.length < 12) return false;
  if (buffer.subarray(4, 8).toString('ascii') !== 'ftyp') return false;
  return HEIC_BRANDS.includes(buffer.subarray(8, 12).toString('ascii'));
}

/** No NUL bytes in the first 4 KB (UTF-16 with BOM is also text). */
function looksLikeText(buffer: Buffer): boolean {
  if (buffer.length === 0) return false;
  if (startsWith(buffer, [0xff, 0xfe]) || startsWith(buffer, [0xfe, 0xff])) {
    return true;
  }
  const head = buffer.subarray(0, 4096);
  return !head.includes(0);
}

/**
 * Detects pdf / png / jpeg / webp / heic by signature, xlsx by the ZIP
 * signature (plus the `xl/` part), xls by the OLE signature and csv as text
 * with a text extension or MIME. Returns null for anything else.
 */
export function detectIngestFile(file: IngestFileLike): DetectedIngestFile | null {
  const buffer = file.buffer;
  const extension = fileExtension(file.originalName);
  if (!buffer?.length) return null;

  const binary = sniffBinaryMime(buffer);
  if (binary === 'application/pdf') {
    return { kind: 'pdf', mime: binary, extension };
  }
  if (binary) return { kind: 'image', mime: binary, extension };
  if (isHeic(buffer)) return { kind: 'image', mime: 'image/heic', extension };

  if (startsWith(buffer, ZIP_SIGNATURE)) {
    // A ZIP is only a workbook when it carries the `xl/` parts; a .docx or a
    // plain archive renamed to .xlsx is rejected.
    if (buffer.includes('xl/', 0, 'latin1')) {
      return { kind: 'sheet', mime: XLSX_MIME, sheetFormat: 'xlsx', extension };
    }
    return null;
  }
  if (startsWith(buffer, OLE_SIGNATURE)) {
    return { kind: 'sheet', mime: XLS_MIME, sheetFormat: 'xls', extension };
  }

  const mime = (file.mimeType ?? '').toLowerCase();
  if (
    (TEXT_EXTENSIONS.includes(extension) || TEXT_MIMES.includes(mime)) &&
    looksLikeText(buffer)
  ) {
    return { kind: 'sheet', mime: CSV_MIME, sheetFormat: 'csv', extension };
  }
  // Excel "xls" exported by many ERPs is really an HTML or XML table.
  if (extension === 'xls' && looksLikeText(buffer)) {
    return { kind: 'sheet', mime: XLS_MIME, sheetFormat: 'xls', extension };
  }
  return null;
}

// ─── Universal importer: format classes (u1-04, plan §3.1 etapa 1) ──────────
//
// Additive: `detectIngestFile` above keeps its behaviour for the scanners and
// the legacy bulk importers. `detectImportFile` is the single entry point of
// the importer: every file (and pasted text) goes through it, so exports of
// other systems (Siigo, Alegra, World Office, Loggro…) need no extra step
// (D19).

/** Detailed class of a source (§3.1 etapa 1). */
export type ImportDetectedClass =
  | 'sheet'
  | 'pdf_text'
  | 'pdf_scan'
  | 'image'
  | 'json'
  | 'text'
  | 'docx'
  | 'xml'
  | 'zip'
  | 'bank';

/**
 * Class stored in `import_sources.detected_type` (`ImportFormatClass` of the
 * importer contract): PDF is one class whatever its pages hold, and a Word
 * file is text.
 */
export type ImportStoredFormatClass =
  | 'sheet'
  | 'pdf'
  | 'image'
  | 'json'
  | 'text'
  | 'xml'
  | 'zip'
  | 'bank';

export type ImportSheetFormat = 'xlsx' | 'xls' | 'csv' | 'ods';

export const IMPORT_CSV_DELIMITERS = [',', ';', '\t', '|'] as const;
export type ImportCsvDelimiter = (typeof IMPORT_CSV_DELIMITERS)[number];

export interface DetectedImportFile {
  detected_class: ImportDetectedClass;
  format: ImportStoredFormatClass;
  mime: string;
  extension: string;
  sheetFormat?: ImportSheetFormat;
  /** Delimited text (csv, tsv, delimited txt): the delimiter found. */
  delimiter?: ImportCsvDelimiter;
  bankFormat?: 'ofx' | 'mt940';
  /** UBL electronic document: derives to received documents (u3-18). */
  derived_target?: 'received_documents_xml';
}

/** Bytes looked at to decide a text format. */
export const IMPORT_DETECT_SAMPLE_BYTES = 64 * 1024;

const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const ODS_MIME = 'application/vnd.oasis.opendocument.spreadsheet';
const BANK_EXTENSIONS = ['ofx', 'qfx', 'mt940', 'sta'];
const OLE_NOT_SHEET_EXTENSIONS = ['doc', 'ppt', 'msg', 'pub'];

const DETECTED_TO_STORED: Record<ImportDetectedClass, ImportStoredFormatClass> = {
  sheet: 'sheet',
  pdf_text: 'pdf',
  pdf_scan: 'pdf',
  image: 'image',
  json: 'json',
  text: 'text',
  docx: 'text',
  xml: 'xml',
  zip: 'zip',
  bank: 'bank',
};

/** Stored class of a detailed class. */
export function toImportStoredFormat(
  detected: ImportDetectedClass,
): ImportStoredFormatClass {
  return DETECTED_TO_STORED[detected];
}

/** Fields per line for one delimiter, ignoring quoted separators. */
function countOutsideQuotes(line: string, delimiter: string): number {
  let inQuotes = false;
  let count = 0;
  for (const ch of line) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === delimiter && !inQuotes) count++;
  }
  return count;
}

/**
 * The delimiter of a delimited text, or `null` for free text. A delimiter
 * qualifies when it appears in at least 80 % of the first 20 non-empty lines
 * with the SAME count (the most frequent one); the one with the most columns
 * wins, ties broken by the order `,` `;` tab `|`. It needs at least two
 * non-empty lines: one line with a comma is prose, not a table.
 */
export function detectImportDelimiter(sample: string): ImportCsvDelimiter | null {
  const lines = sample
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .slice(0, 40)
    .filter((l) => l.trim().length > 0);
  // The last line of a full sample may be cut.
  if (lines.length > 2 && sample.length >= IMPORT_DETECT_SAMPLE_BYTES) lines.pop();
  const probe = lines.slice(0, 20);
  if (probe.length < 2) return null;
  let best: { delimiter: ImportCsvDelimiter; columns: number } | null = null;
  for (const delimiter of IMPORT_CSV_DELIMITERS) {
    const freq = new Map<number, number>();
    for (const line of probe) {
      const c = countOutsideQuotes(line, delimiter);
      if (c > 0) freq.set(c, (freq.get(c) ?? 0) + 1);
    }
    let mode = 0;
    let modeHits = 0;
    for (const [c, hits] of freq) {
      if (hits > modeHits || (hits === modeHits && c > mode)) {
        mode = c;
        modeHits = hits;
      }
    }
    const threshold = mode >= 2 && modeHits >= 3 ? 0.6 : 0.8;
    if (mode === 0 || modeHits / probe.length < threshold) continue;
    if (!best || mode > best.columns) best = { delimiter, columns: mode };
  }
  return best?.delimiter ?? null;
}

/** First bytes as text, enough to look for markers (encoding-tolerant). */
function headText(buffer: Buffer): string {
  const head = buffer.subarray(0, IMPORT_DETECT_SAMPLE_BYTES);
  if (head[0] === 0xff && head[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(head.subarray(2));
  }
  if (head[0] === 0xfe && head[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(head.subarray(2));
  }
  const start = head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0;
  return new TextDecoder('utf-8').decode(head.subarray(start));
}

/**
 * Source-level PDF hint. A PDF with fonts carries native text (E2, u4-01
 * classifies each page with `classifyPageText`); one with images and no font
 * is a scan (L, u4-02). Object streams can hide the font dictionaries, so an
 * undecidable PDF is `pdf_text`: E2 runs first and costs nothing.
 */
function pdfClass(buffer: Buffer): 'pdf_text' | 'pdf_scan' {
  if (buffer.includes('/Font', 0, 'latin1')) return 'pdf_text';
  if (buffer.includes('/ObjStm', 0, 'latin1')) return 'pdf_text';
  return buffer.includes('/Image', 0, 'latin1') ? 'pdf_scan' : 'pdf_text';
}

const UBL_ROOT =
  /<(?:[\w.-]+:)?(Invoice|CreditNote|DebitNote|AttachedDocument)\b[^>]*urn:oasis:names:specification:ubl/;

const JSON_START =
  /^(?:\{\s*(?:"|\})|\[\s*(?:\{|\[|"|-|\d|true|false|null|\]))/;

function looksLikeJson(trimmed: string): boolean {
  return JSON_START.test(trimmed);
}

function result(
  detected_class: ImportDetectedClass,
  mime: string,
  extension: string,
  extra: Partial<DetectedImportFile> = {},
): DetectedImportFile {
  return {
    detected_class,
    format: toImportStoredFormat(detected_class),
    mime,
    extension,
    ...extra,
  };
}

/**
 * Format class of an importer source, by its bytes first and its extension
 * only to break ties (§3.1 etapa 1). Returns null for anything the importer
 * does not read (the source fails with `format_unsupported`).
 *
 * - PDF (`pdf_text` / `pdf_scan` hint), PNG, JPEG, WebP, HEIC → by signature.
 * - ZIP → xlsx (`xl/`), docx (`word/document.xml`), ods (`mimetype`), else zip.
 * - OLE → xls (old Word/PowerPoint files are refused).
 * - Text → bank (OFX / MT940 markers), Excel XML 2003 or HTML table as xls,
 *   XML (UBL derives to received documents), JSON, CSV/TSV, delimited text
 *   as a sheet (any extension, D19) and otherwise free text.
 */
export function detectImportFile(file: IngestFileLike): DetectedImportFile | null {
  const buffer = file.buffer;
  const extension = fileExtension(file.originalName);
  if (!buffer?.length) return null;

  const binary = sniffBinaryMime(buffer);
  if (binary === 'application/pdf') {
    return result(pdfClass(buffer), binary, extension);
  }
  if (binary) return result('image', binary, extension);
  if (isHeic(buffer)) return result('image', 'image/heic', extension);

  if (startsWith(buffer, ZIP_SIGNATURE)) {
    if (buffer.includes('word/document.xml', 0, 'latin1')) {
      return result('docx', DOCX_MIME, extension);
    }
    if (buffer.includes('xl/', 0, 'latin1')) {
      return result('sheet', XLSX_MIME, extension, { sheetFormat: 'xlsx' });
    }
    if (
      buffer.includes('mimetype', 0, 'latin1') &&
      buffer.includes(ODS_MIME, 0, 'latin1')
    ) {
      return result('sheet', ODS_MIME, extension, { sheetFormat: 'ods' });
    }
    return result('zip', 'application/zip', extension);
  }
  if (startsWith(buffer, OLE_SIGNATURE)) {
    if (OLE_NOT_SHEET_EXTENSIONS.includes(extension)) return null;
    return result('sheet', XLS_MIME, extension, { sheetFormat: 'xls' });
  }
  if (!looksLikeText(buffer)) return null;

  const head = headText(buffer);
  const trimmed = head.trimStart();

  if (/^OFXHEADER:/im.test(trimmed) || /<OFX>/i.test(head)) {
    return result('bank', 'application/x-ofx', extension, { bankFormat: 'ofx' });
  }
  if (/^:20:/m.test(head) && /^:25:/m.test(head) && /^:6[02][FM]:/m.test(head)) {
    return result('bank', 'text/plain', extension, { bankFormat: 'mt940' });
  }
  if (BANK_EXTENSIONS.includes(extension) && trimmed.startsWith('<')) {
    return result('bank', 'application/x-ofx', extension, { bankFormat: 'ofx' });
  }

  if (trimmed.startsWith('<')) {
    if (
      /<\?mso-application\s+progid="Excel\.Sheet"/i.test(head) ||
      head.includes('urn:schemas-microsoft-com:office:spreadsheet')
    ) {
      return result('sheet', XLS_MIME, extension, { sheetFormat: 'xls' });
    }
    if (/<(html|table)[\s>]/i.test(trimmed.slice(0, 4096))) {
      // ERPs export «xls» that is really an HTML table.
      return ['xls', 'xlsx'].includes(extension)
        ? result('sheet', XLS_MIME, extension, { sheetFormat: 'xls' })
        : null;
    }
    const ubl = UBL_ROOT.test(head);
    return result('xml', 'application/xml', extension, {
      ...(ubl ? { derived_target: 'received_documents_xml' as const } : {}),
    });
  }
  const mime = (file.mimeType ?? '').toLowerCase();
  if (
    looksLikeJson(trimmed) ||
    ((extension === 'json' || mime === 'application/json') &&
      (trimmed.startsWith('{') || trimmed.startsWith('[')))
  ) {
    return result('json', 'application/json', extension);
  }
  if (extension === 'tsv' || mime === 'text/tab-separated-values') {
    return result('sheet', CSV_MIME, extension, { sheetFormat: 'csv', delimiter: '\t' });
  }
  const delimiter = detectImportDelimiter(head);
  if (extension === 'csv' || mime === 'text/csv' || mime === 'application/csv') {
    return result('sheet', CSV_MIME, extension, {
      sheetFormat: 'csv',
      delimiter: delimiter ?? ',',
    });
  }
  if (extension === 'xls') {
    return result('sheet', XLS_MIME, extension, { sheetFormat: 'xls' });
  }
  if (delimiter) {
    return result('sheet', CSV_MIME, extension, { sheetFormat: 'csv', delimiter });
  }
  return result('text', 'text/plain', extension);
}
