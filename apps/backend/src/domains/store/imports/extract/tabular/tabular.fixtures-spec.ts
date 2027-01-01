/**
 * Fixtures shared by the specs of `extract/tabular`. The name ends in
 * `spec.ts` so `tsconfig.build.json` (`**\/*spec.ts`) keeps it out of `dist`,
 * and has no `.spec.ts` so Jest never runs it as a suite.
 */
import * as AdmZip from 'adm-zip';
import { Readable } from 'stream';
import { deflateRawSync } from 'zlib';
import * as XLSX from 'xlsx';
import type { RawTableChunk } from '../../contracts/imports-contract';

export async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

export function rowsOf(chunks: RawTableChunk[], tableKey?: string): unknown[][] {
  return chunks
    .filter((c) => !tableKey || c.table_key === tableKey)
    .flatMap((c) => c.rows);
}

function columnLetter(index: number): string {
  let out = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
  }
  return out;
}

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Minimal valid xlsx written by hand (no SheetJS in the spec process): one
 * header row plus `rows` data rows of `cols` columns; every 4th column is a
 * short inline string, the rest numbers. `sheets` repeats the same sheet.
 */
export function buildWideXlsx(
  rows: number,
  cols: number,
  sheets = 1,
  /** `dimensionRows`: rows the `<dimension>` declares (Excel counts formatted empty cells). */
  options: { dimension?: boolean; dimensionRows?: number } = {},
): { buffer: Buffer; xmlBytes: number } {
  const declaredRows = options.dimensionRows ?? (options.dimension ? rows + 1 : 0);
  const dimension = declaredRows
    ? `<dimension ref="A1:${columnLetter(cols - 1)}${declaredRows}"/>`
    : '';
  const parts: string[] = [
    `${XML_HEAD}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${dimension}<sheetData>`,
  ];
  let header = '<row>';
  for (let c = 0; c < cols; c++) {
    header += `<c t="inlineStr"><is><t>col${c}</t></is></c>`;
  }
  parts.push(`${header}</row>`);
  for (let r = 1; r <= rows; r++) {
    let line = '<row>';
    for (let c = 0; c < cols; c++) {
      line +=
        c % 4 === 0
          ? `<c t="inlineStr"><is><t>S${r}-${c}</t></is></c>`
          : `<c><v>${r * 7 + c}</v></c>`;
    }
    parts.push(`${line}</row>`);
  }
  parts.push('</sheetData></worksheet>');
  const sheetXml = Buffer.from(parts.join(''));

  const zip = new AdmZip();
  const overrides = Array.from(
    { length: sheets },
    (_, i) =>
      `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
  ).join('');
  zip.addFile(
    '[Content_Types].xml',
    Buffer.from(
      `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${overrides}</Types>`,
    ),
  );
  zip.addFile(
    '_rels/.rels',
    Buffer.from(
      `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ),
  );
  const sheetTags = Array.from(
    { length: sheets },
    (_, i) => `<sheet name="Datos${i + 1}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`,
  ).join('');
  zip.addFile(
    'xl/workbook.xml',
    Buffer.from(
      `${XML_HEAD}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheetTags}</sheets></workbook>`,
    ),
  );
  const rels = Array.from(
    { length: sheets },
    (_, i) =>
      `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
  ).join('');
  zip.addFile(
    'xl/_rels/workbook.xml.rels',
    Buffer.from(
      `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`,
    ),
  );
  for (let i = 0; i < sheets; i++) {
    zip.addFile(`xl/worksheets/sheet${i + 1}.xml`, sheetXml);
  }
  return { buffer: zip.toBuffer(), xmlBytes: sheetXml.length * sheets };
}

/** Small workbook written with SheetJS (for formatted cells and dates). */
export function buildXlsx(
  sheets: Record<string, unknown[][]>,
  bookType: XLSX.BookType = 'xlsx',
  options: { cellDates?: boolean; formats?: Record<string, string> } = {},
): Buffer {
  const wb = XLSX.utils.book_new();
  for (const [name, aoa] of Object.entries(sheets)) {
    const ws = XLSX.utils.aoa_to_sheet(aoa, { cellDates: options.cellDates });
    for (const [addr, z] of Object.entries(options.formats ?? {})) {
      if (ws[addr]) ws[addr].z = z;
    }
    XLSX.utils.book_append_sheet(wb, ws, name);
  }
  return XLSX.write(wb, { type: 'buffer', bookType }) as Buffer;
}

// ─── ZIP written by hand (to lie about sizes) ───────────────────────────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export interface HandZipEntry {
  name: string;
  data: Buffer;
  /** Uncompressed size written in the headers (defaults to the real one). */
  declaredSize?: number;
  /** Sets the «encrypted» general-purpose flag (bit 0). */
  encrypted?: boolean;
}

/** ZIP with deflated entries whose declared sizes can lie. */
export function buildHandZip(entries: HandZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const compressed = deflateRawSync(e.data);
    const crc = crc32(e.data);
    const declared = e.declaredSize ?? e.data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(e.encrypted ? 1 : 0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(declared, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(e.encrypted ? 1 : 0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(declared, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralSize = centrals.reduce((s, b) => s + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

// ─── Streams ────────────────────────────────────────────────────────────────

/**
 * A CSV produced lazily, line by line, as a byte stream: the spec can tell
 * how many bytes the extractor has pulled at any time.
 */
export function lazyCsv(
  rows: number,
  options: { delimiter?: string; cols?: number } = {},
): { stream: Readable; pulled: () => number; lineBytes: number } {
  const delimiter = options.delimiter ?? ',';
  const cols = options.cols ?? 6;
  const line = (r: number) =>
    Array.from({ length: cols }, (_, c) =>
      r === 0 ? `col${c}` : `v${String(r).padStart(6, '0')}-${c}`,
    ).join(delimiter) + '\n';
  let pulled = 0;
  let r = 0;
  const stream = new Readable({
    highWaterMark: 16 * 1024,
    read() {
      if (r > rows) {
        this.push(null);
        return;
      }
      const text = Buffer.from(line(r++));
      pulled += text.length;
      this.push(text);
    },
  });
  return { stream, pulled: () => pulled, lineBytes: Buffer.byteLength(line(1)) };
}

export function csvText(rows: number, delimiter = ','): string {
  const out: string[] = ['sku' + delimiter + 'nombre' + delimiter + 'precio'];
  for (let r = 1; r <= rows; r++) {
    out.push(`SKU-${r}${delimiter}Producto ${r}${delimiter}${r * 100}`);
  }
  return out.join('\n') + '\n';
}

export const escapeForXml = escapeXml;

/** A Word file: its paragraphs, then its tables. */
export function buildDocx({ tables = [], paragraphs = [] }: { tables?: string[][][]; paragraphs?: string[] }): Buffer {
  const para = (text: string) => `<w:p><w:r><w:t>${escapeXml(text)}</w:t></w:r></w:p>`;
  const table = (rows: string[][]) =>
    `<w:tbl>${rows.map((r) => `<w:tr>${r.map((c) => `<w:tc>${para(c)}</w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`;
  const zip = new AdmZip();
  zip.addFile('[Content_Types].xml', Buffer.from('<Types/>'));
  zip.addFile(
    'word/document.xml',
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.map(para).join('')}${tables.map(table).join('')}</w:body></w:document>`,
    ),
  );
  return zip.toBuffer();
}
