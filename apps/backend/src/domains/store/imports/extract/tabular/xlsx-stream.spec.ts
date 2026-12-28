import { createHash } from 'node:crypto';
import * as AdmZip from 'adm-zip';
import * as XLSX from 'xlsx';
import { ImportParseSemaphore } from './parse-semaphore';
import type { TabularChunk, TabularExtractWarning } from './tabular-extract.types';
import { TabularWorkerJob, TabularWorkerOutcome, runTabularWorker, runTabularWorkerToEnd } from './tabular-worker';

const WHOLE = { windowBytes: 0 };
/** A window per block of rows: every formula, string and size crosses windows. */
const SMALL = { windowBytes: 1, chunkRows: 3 };
const SHEET = 'xl/worksheets/sheet1.xml';

type Read = { chunks: TabularChunk[]; warnings: TabularExtractWarning[]; payload: unknown };

const jobOf = (bytes: Buffer, options: Record<string, unknown>): TabularWorkerJob => ({
  mode: 'xlsx_extract',
  bytes,
  semaphore: new ImportParseSemaphore(1),
  options: { sheetRows: 100_120, maxRows: 100_000, ...options },
});

async function read(bytes: Buffer, options: Record<string, unknown>): Promise<Read> {
  const warnings: TabularExtractWarning[] = [];
  const chunks: TabularChunk[] = [];
  let payload: unknown = null;
  const job = { ...jobOf(bytes, options), onWarning: (w: TabularExtractWarning) => warnings.push(w) };
  for await (const chunk of runTabularWorker(job, (o) => (payload = o.payload))) chunks.push(chunk);
  return { chunks, warnings, payload };
}

/** Rewrites parts of a workbook written by SheetJS. */
function edited(wb: XLSX.WorkBook, change: (xml: string) => string, part = SHEET, write: XLSX.WritingOptions = {}): Buffer {
  const zip = new AdmZip(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', bookSST: true, ...write }) as Buffer);
  zip.updateFile(part, Buffer.from(change(zip.readAsText(part))));
  return zip.toBuffer();
}

function bookOf(...sheets: unknown[][][]): XLSX.WorkBook {
  const wb = XLSX.utils.book_new();
  sheets.forEach((rows, i) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), `H${i + 1}`));
  return wb;
}

const catalog = (rows: number): unknown[][] => [
  ['Código', 'Nombre', 'Precio'],
  ...Array.from({ length: rows }, (_, i) => [`S-${i}`, i % 3 ? `Ñandú & «${i % 4}» 😀` : null, i * 1.5]),
];

/** 50.000 × 40 as Excel writes it: numbered cells, repeated shared strings and gaps. */
function wideShared(rows: number, cols: number): Buffer {
  const texts = 700;
  const zip = new AdmZip(XLSX.write(bookOf([['x']]), { type: 'buffer', bookType: 'xlsx', bookSST: true }) as Buffer);
  const lines: string[] = [];
  for (let r = 1; r <= rows + 1; r++) {
    let line = `<row r="${r}">`;
    for (let c = 0; c < cols; c++) {
      if ((r + c) % 11 === 0) continue;
      const ref = `r="${XLSX.utils.encode_col(c)}${r}"`;
      line += c % 3 === 0 ? `<c ${ref} t="s"><v>${(r * 31 + c) % texts}</v></c>` : `<c ${ref}><v>${(r * (c + 7)) / 4}</v></c>`;
    }
    lines.push(`${line}</row>`);
  }
  zip.updateFile(SHEET, Buffer.from(`<worksheet><dimension ref="A1:${XLSX.utils.encode_col(cols - 1)}${rows + 1}"/><sheetData>${lines.join('')}</sheetData></worksheet>`));
  const items = Array.from({ length: texts }, (_, i) => `<si><t>Artículo ${i} &amp; cía</t></si>`).join('');
  zip.updateFile('xl/sharedStrings.xml', Buffer.from(`<sst count="${texts}" uniqueCount="${texts}">${items}</sst>`));
  return zip.toBuffer();
}

describe('xlsx read by parts (u5-18, §12.3 step 2)', () => {
  jest.setTimeout(300_000);

  it('50.000 × 40: the same rows and cells as the workbook read whole, with far less memory', async () => {
    const bytes = wideShared(50_000, 40);
    const run = async (options: Record<string, unknown>) => {
      const hash = createHash('sha256');
      let rows = 0;
      let outcome: TabularWorkerOutcome | null = null;
      for await (const chunk of runTabularWorker(jobOf(bytes, options), (o) => (outcome = o))) {
        rows += chunk.rows.length;
        hash.update(JSON.stringify(chunk));
      }
      return { rows, cells: hash.digest('hex'), ...(outcome as unknown as TabularWorkerOutcome) };
    };
    const whole = await run(WHOLE);
    const parts = await run({});

    expect(parts.rows).toBe(50_001);
    expect({ rows: parts.rows, cells: parts.cells, payload: parts.payload }).toEqual({ rows: whole.rows, cells: whole.cells, payload: whole.payload });
    expect(parts.peak_heap_bytes).toBeLessThan(whole.peak_heap_bytes * 0.65);
  });

  const sharedFormula = (xml: string) => {
    let n = 0;
    return xml.replace(/<c r="C(\d+)"[^>]*><v>[^<]*<\/v><\/c>/g, (_all, r: string) =>
      `<c r="C${r}"><f t="shared" ${n++ ? 'si="0"/>' : 'ref="C2:C21" si="0">B2+1</f>'}</c>`);
  };
  const cases: [string, () => Buffer][] = [
    ['shared strings, accents, emoji and gaps', () => edited(bookOf(catalog(20), catalog(4)), (x) => x)],
    ['texts written in the cell', () => edited(bookOf(catalog(20)), (x) => x, SHEET, { bookSST: false })],
    ['a shared formula without saved results that starts in an earlier part', () => edited(bookOf(catalog(20)), sharedFormula)],
    ['an array formula whose empty cells fall in later parts', () => edited(bookOf(catalog(20)), (x) =>
      x.replace(/(<c r="C2"[^>]*>)/, '$1<f t="array" ref="C2:C21">B2:B21</f>')
        .replace(/<c r="C15"[^>]*><v>[^<]*<\/v>/, '<c r="C15">').replace(/<c r="C16"[^>]*><v>[^<]*<\/v>/, '<c r="C16" t="n">')
        .replace(/<c r="C18"[^>]*><v>[^<]*<\/v><\/c>/, '<c r="C18"/>'))],
    ['an array formula that only the second reading cuts', () => edited(bookOf(catalog(20)), (x) =>
      x.replace(/<dimension[^>]*>/, '').replace(/<row r="1".*?<\/row>/s, '')
        .replace(/(<c r="C4"[^>]*>)/, '$1<f t="array" ref="C4:C6">B4:B6</f>').replace(/<c r="C6"[^>]*><v>[^<]*<\/v>/, '<c r="C6">'))],
    ['a size that only the empty cells of an array formula give', () => edited(bookOf(catalog(20)), (x) =>
      x.replace(/<dimension[^>]*>/, '').replace(/(<c r="C2"[^>]*>)/, '$1<f t="array" ref="C2:E21">B2:B21</f>')
        .replace(/(<row r="15".*?)<\/row>/s, '$1<c r="E15"/></row>'))],
    ['rows and cells without a number', () => edited(bookOf(catalog(20)), (x) => x.replace(/ r="[A-Z]*\d+"/g, ''))],
    ['tags with a prefix', () => edited(bookOf(catalog(20)), (x) => x.replace(/<(\/?)(worksheet|sheetData|row|c|v|dimension)\b/g, '<$1x:$2'))],
    ['rows out of order', () => edited(bookOf(catalog(20)), (x) => {
      const rows = x.match(/<row .*?<\/row>/gs) as string[];
      return x.replace(rows.join(''), [...rows.slice(10), ...rows.slice(0, 10)].join(''));
    })],
    ['a size smaller than what the sheet has', () => edited(bookOf(catalog(20)), (x) => x.replace(/<dimension[^>]*>/, '<dimension ref="A1:B2"/>'))],
    ['no size and empty rows after the last one', () => edited(bookOf(catalog(20)), (x) =>
      x.replace(/<dimension[^>]*>/, '').replace('</sheetData>', '<row r="40"/><row r="44" ht="3"/></sheetData>'))],
    ['an empty sheet next to one with rows', () => edited(bookOf(catalog(9), []), (x) => x)],
    ['merged ranges, comments, links and formats', () => {
      const wb = bookOf(catalog(20));
      const ws = wb.Sheets.H1;
      ws['!merges'] = [{ s: { r: 2, c: 0 }, e: { r: 12, c: 0 } }];
      ws.C4.z = '#,##0.000';
      ws.C5 = { t: 'n', v: 45000, z: 'dd/mm/yyyy' };
      ws.A9.c = [{ a: 'x', t: 'nota' }];
      ws.E18 = { t: 's', v: 'enlace', l: { Target: 'https://example.com' } } as XLSX.CellObject;
      ws['!ref'] = 'A1:E30';
      return edited(wb, (x) => x);
    }],
    ['more columns than the cap', () => edited(bookOf([Array.from({ length: 205 }, (_, c) => `c${c}`), Array(205).fill('x')]), (x) => x)],
    ['a hidden sheet longer than the read cap', () => {
      const wb = bookOf(catalog(5), catalog(60));
      wb.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: 1 }] };
      return edited(wb, (x) => x);
    }],
  ];
  it.each(cases)('%s: the same as the workbook read whole', async (_name, build) => {
    const bytes = build();
    const cap = { sheetRows: 50, maxRows: 45 };
    const whole = await read(bytes, { ...SMALL, ...cap, ...WHOLE });
    expect(whole.chunks.length).toBeGreaterThan(0);
    expect(await read(bytes, { ...SMALL, ...cap })).toEqual(whole);
  });

  it('counts a workbook as when it is read whole', async () => {
    const bytes = edited(bookOf(catalog(60), catalog(8)), (x) => x);
    const count = async (options: Record<string, unknown>) =>
      (await runTabularWorkerToEnd({ ...jobOf(bytes, { fingerprintMaxRows: 10, ...options }), mode: 'xlsx_count' })).payload;
    const whole = await count(WHOLE);
    expect(whole).toMatchObject({ rows: 68, truncated: false });
    expect(await count(SMALL)).toEqual(whole);
    expect(await count({ ...SMALL, sheetRows: 40 })).toEqual(await count({ ...WHOLE, sheetRows: 40 }));
  });
});
