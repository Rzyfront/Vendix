import { Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import * as AdmZip from 'adm-zip';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import * as XLSX from 'xlsx';
import { ImportParseSemaphore } from './parse-semaphore';
import { ImportRowLimitError } from './tabular-limits';
import type { TabularChunk, TabularExtractWarning } from './tabular-extract.types';
import { TabularWorkerJob, TabularWorkerOutcome, runTabularWorker, runTabularWorkerToEnd, sharedBytes, threadBytes, wholeFileOptions } from './tabular-worker';
import { TABULAR_WORKER_SOURCE } from './tabular-worker.source';

const WHOLE = { windowBytes: 0 };
/** A window per block of rows: every formula, string and size crosses windows. */
const SMALL = { windowBytes: 1, chunkRows: 3 };
const SHEET = 'xl/worksheets/sheet1.xml';

type Read = { chunks: TabularChunk[]; warnings: TabularExtractWarning[]; payload: unknown };
/** What the thread says of an xlsx it could not read by parts. */
const UNUSUAL = 'unusual_format';

const jobOf = (bytes: Buffer, options: Record<string, unknown>): TabularWorkerJob => ({
  mode: 'xlsx_extract',
  bytes,
  semaphore: new ImportParseSemaphore(1),
  options: { sheetRows: 100_120, maxRows: 100_000, ...options },
});

async function read(bytes: Buffer, options: Record<string, unknown>): Promise<Read & { read_whole: string | null }> {
  const warnings: TabularExtractWarning[] = [];
  const chunks: TabularChunk[] = [];
  let payload: unknown = null;
  let read_whole: string | null = null;
  const job = { ...jobOf(bytes, options), onWarning: (w: TabularExtractWarning) => warnings.push(w) };
  for await (const chunk of runTabularWorker(job, (o) => ({ payload, read_whole } = o))) chunks.push(chunk);
  return { chunks, warnings, payload, read_whole };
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

/** Moves a sheet to another folder of the ZIP, as its links say. */
function moved(bytes: Buffer, from: string, to: string, content?: string): Buffer {
  const zip = new AdmZip(bytes);
  const data = content === undefined ? (zip.getEntry(`xl/${from}`) as AdmZip.IZipEntry).getData() : Buffer.from(content);
  zip.deleteFile(`xl/${from}`);
  zip.addFile(`xl/${to}`, data);
  for (const part of ['xl/_rels/workbook.xml.rels', '[Content_Types].xml']) {
    zip.updateFile(part, Buffer.from(zip.readAsText(part).replace(from, to)));
  }
  return zip.toBuffer();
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
    expect(parts.read_whole).toBeNull();
    // 0,32 to 0,34 of it; the margin is for when the collector runs.
    expect(parts.peak_heap_bytes).toBeLessThan(whole.peak_heap_bytes * 0.5);
  });

  const sharedFormula = (xml: string) => {
    let n = 0;
    return xml.replace(/<c r="C(\d+)"[^>]*><v>[^<]*<\/v><\/c>/g, (_all, r: string) =>
      `<c r="C${r}"><f t="shared" ${n++ ? 'si="0"/>' : 'ref="C2:C21" si="0">B2+1</f>'}</c>`);
  };
  /** 900 styles over 12 formats, one of them with a number past the ones SheetJS keeps. */
  const manyStyles = () => {
    const formats = ['0.00%', 'dd/mm/yyyy', '#,##0.000', '"Año "0', '0.00E+00', '"$"#,##0', '000000', '[Red]0.0;\\-0.0', '@', '0.0" ñ & <b>"', 'hh:mm', '0.00'];
    const escaped = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const xfs = Array.from({ length: 900 }, (_, i) => `<xf numFmtId="${i % 5 ? 382 + (i % 12) : [0, 1, 9, 14, 22, 49][i % 6]}" fontId="0"><alignment wrapText="1"/></xf>`);
    const zip = new AdmZip(edited(bookOf([['x']]), () => {
      const rows = Array.from({ length: 40 }, (_, r) => `<row r="${r + 1}">${[0, 1, 2].map((c) =>
        `<c r="${'ABC'[c]}${r + 1}" s="${(r * 97 + c * 31) % 902}"><v>${[40000 + r, 770123456789 + r, r / 8][c]}</v></c>`).join('')}</row>`);
      return `<worksheet><sheetData>${rows.join('')}</sheetData></worksheet>`;
    }));
    zip.updateFile('xl/styles.xml', Buffer.from(`<styleSheet><numFmts>${formats.map((f, i) => `<numFmt numFmtId="${382 + i}" formatCode="${escaped(f)}"/>`).join('')}</numFmts><cellXfs>${xfs.join('')}</cellXfs></styleSheet>`));
    zip.updateFile('xl/workbook.xml', Buffer.from(zip.readAsText('xl/workbook.xml').replace('</workbook>', '<definedNames><definedName name="n">H1!$A$1</definedName></definedNames></workbook>')));
    return zip.toBuffer();
  };
  const utf16 = () => {
    const zip = new AdmZip(edited(bookOf(catalog(5), catalog(8)), (x) => x, SHEET, { bookSST: false }));
    zip.updateFile(SHEET, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(zip.readAsText(SHEET).replace('UTF-8', 'UTF-16'), 'utf16le')]));
    return zip.toBuffer();
  };
  const withChart = (sheet: string) => {
    const zip = new AdmZip(moved(edited(bookOf(catalog(20), catalog(5)), (x) => x), 'worksheets/sheet2.xml', 'chartsheets/sheet2.xml', sheet));
    const rels = 'xl/_rels/workbook.xml.rels';
    zip.updateFile(rels, Buffer.from(zip.readAsText(rels).replace(/<Relationship [^>]*chartsheets[^>]*>/, (tag) => tag.replace('relationships/worksheet', 'relationships/chartsheet'))));
    return zip.toBuffer();
  };
  /** The last value says why it is read whole; without it, it has to be read by parts. */
  const cases: [string, () => Buffer, string?][] = [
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
    }), UNUSUAL],
    ['the number of a shared string in CDATA', () => edited(bookOf(catalog(20)), (x) =>
      x.replace(/(<c r="A9"[^>]*t="s"[^>]*><v>)(\d+)(<\/v>)/, '$1<![CDATA[$2]]>$3')), UNUSUAL],
    ['a sheet in UTF-16 next to another one', utf16, UNUSUAL],
    ['a sheet out of worksheets/ next to another one', () => moved(edited(bookOf(catalog(20), catalog(5)), (x) => x), 'worksheets/sheet2.xml', 'otras/hoja2.xml'), UNUSUAL],
    ['the only sheet out of worksheets/', () => moved(edited(bookOf(catalog(20)), (x) => x), 'worksheets/sheet1.xml', 'otras/hoja1.xml'), UNUSUAL],
    ['a last row without its end', () => edited(bookOf(catalog(20)), (x) => x.replace(/<\/row>(?=<\/sheetData>)/, '')), UNUSUAL],
    ['a chart sheet next to one with rows', () => withChart('<chartsheet><sheetViews/></chartsheet>')],
    ['a chart sheet with its figures next to one with rows', () => {
      const zip = new AdmZip(withChart('<chartsheet><drawing r:id="rId1"/></chartsheet>'));
      const rels = (type: string, target: string) => Buffer.from(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/></Relationships>`);
      zip.addFile('xl/chartsheets/_rels/sheet2.xml.rels', rels('drawing', '../drawings/drawing1.xml'));
      zip.addFile('xl/drawings/drawing1.xml', Buffer.from('<xdr:wsDr><c:chart r:id="rId1"/></xdr:wsDr>'));
      zip.addFile('xl/drawings/_rels/drawing1.xml.rels', rels('chart', '../charts/chart1.xml'));
      const cache = (figures: number[]) => `<c:numCache><c:formatCode>General</c:formatCode>${figures.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join('')}</c:numCache>`;
      zip.addFile('xl/charts/chart1.xml', Buffer.from(`<c:chartSpace>${cache([1, 2, 3, 4])}${cache([5, 6, 7])}</c:chartSpace>`));
      return zip.toBuffer();
    }],
    ['hundreds of styles, number formats and defined names', manyStyles],
    ['the style as the first thing of a cell, without its number', () => {
      const zip = new AdmZip(manyStyles());
      zip.updateFile(SHEET, Buffer.from(zip.readAsText(SHEET).replace(/ r="[A-Z]*\d+"/g, '')));
      return zip.toBuffer();
    }],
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
  it.each(cases.map(([name, build, reason]) => [name, build, reason ?? null] as const))('%s: the same as the workbook read whole', async (_name, build, reason) => {
    const bytes = build();
    const cap = { sheetRows: 50, maxRows: 45 };
    const whole = await read(bytes, { ...SMALL, ...cap, ...WHOLE });
    expect(whole.chunks.length).toBeGreaterThan(0);
    expect(await read(bytes, { ...SMALL, ...cap })).toEqual({ ...whole, read_whole: reason });
    // As the analysis hands it over: the same file for both threads, untouched.
    const shared = sharedBytes(bytes);
    expect(threadBytes(shared).buffer).toBe(shared.buffer);
    expect(await read(shared, { ...SMALL, ...cap })).toEqual({ ...whole, read_whole: reason });
    expect(shared.equals(bytes)).toBe(true);
  });

  describe('the whole file, for the historical archive (u6-02)', () => {
    const all = { sheetRows: 50, maxRows: 45, ...wholeFileOptions({ whole: true }) };

    it.each(cases.map(([name, build, reason]) => [name, build, reason ?? null] as const))('%s: the same as the workbook read whole', async (_name, build, reason) => {
      const bytes = build();
      const whole = await read(bytes, { ...SMALL, ...all, ...WHOLE });
      expect(whole.chunks.length).toBeGreaterThan(0);
      expect(await read(bytes, { ...SMALL, ...all })).toEqual({ ...whole, read_whole: reason });
    });

    it('a long visible sheet, 210 columns, 25 sheets and error cells: every row and column, by parts', async () => {
      const long: unknown[][] = catalog(119);
      // Only past the read window does the sheet reach its column 210.
      long[100][209] = 'última';
      const wide = [Array.from({ length: 210 }, (_, c) => `c${c}`), Array.from({ length: 210 }, (_, c) => `v${c}`)];
      const wb = bookOf(long, wide, catalog(60), ...Array.from({ length: 22 }, (_, i) => [['Código'], [`H-${i}`]]));
      // Its size goes to the last column of a spreadsheet, as with formatted empty cells.
      wb.Sheets.H1['!ref'] = 'A1:XFD120';
      wb.Sheets.H2['!ref'] = 'A1:XFD9';
      wb.Sheets.H1.A111 = { t: 'e', v: 42, w: '#N/A' };
      wb.Sheets.H1.B111 = undefined as never;
      wb.Sheets.H1.C111 = undefined as never;
      wb.Sheets.H4.A3 = { t: 'e', v: 7, w: '#DIV/0!' };
      wb.Sheets.H4['!ref'] = 'A1:A3';
      wb.Workbook = { Sheets: wb.SheetNames.map((_, i) => ({ Hidden: i === 2 ? 1 : 0 })) };
      const bytes = edited(wb, (x) => x);

      const parts = await read(bytes, { ...SMALL, ...all });
      expect(parts).toEqual({ ...(await read(bytes, { ...SMALL, ...all, ...WHOLE })), read_whole: null });
      expect(parts.warnings).toEqual([]);
      const of = (sheet: string) => parts.chunks.filter((c) => c.locator === sheet);
      const rowsOf = (sheet: string) => of(sheet).flatMap((c) => c.rows);
      expect(new Set(parts.chunks.map((c) => c.locator)).size).toBe(25);
      expect(rowsOf('H1')).toHaveLength(120);
      expect(rowsOf('H1')[100]).toHaveLength(210);
      expect(rowsOf('H1')[100][209]).toBe('última');
      expect(rowsOf('H1')[110][0]).toBe('#N/A');
      expect(of('H1').at(-1)).toMatchObject({ done: true, value_rows: 120 });
      expect(rowsOf('H2')[1]).toEqual(wide[1]);
      expect(rowsOf('H3')).toHaveLength(61);
      expect(rowsOf('H4')[2]).toEqual(['#DIV/0!']);
      expect(of('H4').at(-1)).toMatchObject({ done: true, value_rows: 3 });
      for (const chunk of parts.chunks) expect(!!chunk.hidden).toBe(chunk.locator === 'H3');
    });

    it('the analysis of the same book keeps its caps', async () => {
      const outcome = read(edited(bookOf(catalog(119)), (x) => x), { ...SMALL, sheetRows: 50, maxRows: 45 });
      await expect(outcome).rejects.toMatchObject({ row_limit: expect.anything() });
    });
  });

  it('a hidden sheet that says no size keeps its last row, past the read cap and after a gap', async () => {
    const wb = bookOf(catalog(5), [['Código'], ['uno']]);
    wb.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: 1 }] };
    const rows = [4, 5, 69].map((r) => `<row r="${r}"><c r="A${r}" t="str"><v>fila ${r}</v></c></row>`).join('');
    const bytes = edited(wb, () => `<worksheet><sheetData>${rows}</sheetData></worksheet>`, 'xl/worksheets/sheet2.xml');
    const { chunks, read_whole } = await read(bytes, { ...SMALL, sheetRows: 50, maxRows: 45 });
    const texts = chunks.filter((c) => c.locator === 'H2').flatMap((c) => c.rows.flatMap((r) => JSON.stringify(r).match(/fila \d+/g) ?? []));
    expect(texts).toEqual(['fila 4', 'fila 5', 'fila 69']);
    expect(read_whole).toBeNull();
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

  it('no sheet is lost without a word: both are counted and handed over', async () => {
    for (const [build, rows] of cases.filter(([name]) => /^a sheet .* next to/.test(name)).map(([name, b]) => [b, name.includes('UTF-16') ? [6, 9] : [21, 6]] as const)) {
      const bytes = build();
      const { chunks } = await read(bytes, {});
      const rowsOf = (sheet: string) => chunks.filter((c) => c.locator === sheet).reduce((sum, c) => sum + c.rows.length, 0);
      expect([rowsOf('H1'), rowsOf('H2')]).toEqual(rows);
      const counted = await runTabularWorkerToEnd({ ...jobOf(bytes, { fingerprintMaxRows: 0 }), mode: 'xlsx_count' });
      expect(counted.payload).toMatchObject({ rows: rows[0] + rows[1] - 2 });
      expect(counted.read_whole).toBe(UNUSUAL);
    }
  });

  describe('a damaged workbook (u5-52)', () => {
    const UNREAD = 'No pudimos leer la hoja «H1» porque está dañada. Abre el archivo en Excel, guárdalo de nuevo y vuelve a subirlo.';
    const sheetOf = (rows: string, end = '</sheetData></worksheet>') => `<worksheet><sheetData>${rows}${end}`;
    const numbered = (n: number, cell: (r: number) => string) =>
      Array.from({ length: n }, (_, i) => `<row r="${i + 1}">${cell(i + 1)}</row>`).join('');
    /** Row 6 asks for a shared string that is not there. */
    const badString = (n: number) =>
      edited(bookOf(catalog(3), catalog(4)), () => sheetOf(numbered(n, (r) => `<c r="A${r}" t="s"><v>${r === 6 ? 999_999 : 0}</v></c>`)));
    /** `mb` of rows that never end. */
    const endless = (mb: number, end?: string) => {
      const row = `<row r="1">${'<c r="A1"><v>123456</v></c>'.repeat(20)}`;
      return edited(bookOf([['x']]), () => sheetOf(row.repeat(Math.floor((mb * 1024 * 1024) / row.length)), end));
    };
    const failure = (bytes: Buffer, options: Record<string, unknown> = {}) => read(bytes, options).then(() => null, (e: unknown) => e);
    const count = (bytes: Buffer, options: Record<string, unknown> = {}) =>
      runTabularWorkerToEnd({ ...jobOf(bytes, { fingerprintMaxRows: 0, ...options }), mode: 'xlsx_count' });
    const unread = { reason: 'unreadable', code: 'file_unreadable', message: UNREAD };

    it('rows that never end, inflated to 60 MB: said in about the time of the reader of before, and twice the size is not four times as long', async () => {
      const timed = async (bytes: Buffer, options: Record<string, unknown> = {}) => {
        const started = Date.now();
        expect(await failure(bytes, options)).toMatchObject(unread);
        return Date.now() - started;
      };
      const half = endless(30);
      const full = endless(60);
      expect(full.length).toBeLessThan(1024 * 1024);
      const before = await timed(full, WHOLE);
      const took = await timed(full);
      // Looking again from the start with every piece took 13 s more.
      expect(took).toBeLessThan(before * 2 + 2_000);
      expect(took).toBeLessThan((await timed(half)) * 3 + 1_000);
    });

    it.each([
      ['without the end of any row', () => endless(1)],
      ['cut before the end of its rows', () => endless(1, '')],
      ['with 500 rows and a shared string that does not exist', () => badString(500)],
      ['with 100.300 rows and a shared string that does not exist', () => badString(100_300)],
      ['with a shared string that does not exist and a comment', () => {
        const wb = bookOf(catalog(20));
        wb.Sheets.H1.A2.c = [{ a: 'x', t: 'nota' }];
        return edited(wb, (x) => x.replace(/(<c r="A6"[^>]*t="s"[^>]*><v>)\d+/, '$1999999'));
      }],
    ])('a sheet %s: the person is told, reading it and counting it; never empty', async (_name, build) => {
      const bytes = build();
      expect(await failure(bytes)).toMatchObject(unread);
      await expect(count(bytes)).rejects.toMatchObject(unread);
    });

    it('a hidden one is told as such, and the second reading, that leaves it out, goes on', async () => {
      const wb = bookOf(catalog(20), catalog(4));
      wb.Workbook = { Sheets: [{ Hidden: 1 }, { Hidden: 0 }] };
      const bytes = edited(wb, () => sheetOf('<row r="1"><c r="A1" t="s"><v>999999</v></c></row>'));
      expect(await failure(bytes)).toMatchObject({ message: expect.stringContaining('la hoja oculta «H1»') });
      const { chunks } = await read(bytes, { skipHidden: true });
      expect(chunks.map((c) => [c.locator, c.rows.length])).toEqual([['H2', 5]]);
    });

    it('the damage past the read window, after a blank row, is told too', async () => {
      const bytes = edited(bookOf([['x']]), () => sheetOf('<row r="1"><c r="A1"><v>1</v></c></row><row r="60"><c r="A60" t="s"><v>999999</v></c></row>'));
      const cap = { ...SMALL, sheetRows: 50, maxRows: 45 };
      expect(await failure(bytes, cap)).toMatchObject(unread);
      await expect(count(bytes, cap)).rejects.toMatchObject(unread);
      // Its sheet says no size: the archive must not take the first rows for all of them.
      const { warnings } = await read(bytes, { ...cap, ...wholeFileOptions({ whole: true }) });
      expect(warnings).toEqual([{ code: 'sheet_unreadable', locator: 'H1', message: UNREAD }]);
    });

    it('read whole for the historical archive, the other sheets come out and the damaged one is said (u6-02)', async () => {
      const { chunks, warnings } = await read(badString(500), wholeFileOptions({ whole: true }));
      expect(chunks.map((c) => [c.locator, c.rows.length])).toEqual([['H2', 5]]);
      expect(warnings).toEqual([{ code: 'sheet_unreadable', locator: 'H1', message: UNREAD }]);
    });

    it.each([
      ['without rows', '<worksheet><sheetData/></worksheet>'],
      ['with cells that only have a format', sheetOf('<row r="1"><c r="A1" s="0"/><c r="B1"><v></v></c></row><row r="2" ht="20"/>')],
      ['with a blank shared text', sheetOf('<row r="1"><c r="A1" t="s"><v>0</v></c></row>')],
    ])('a sheet %s is empty, not damaged', async (_name, xml) => {
      const zip = new AdmZip(edited(bookOf([['x']], catalog(4)), () => xml));
      zip.updateFile('xl/sharedStrings.xml', Buffer.from(zip.readAsText('xl/sharedStrings.xml').replace(/<si>.*?<\/si>/s, '<si><t></t></si>')));
      for (const options of [{}, WHOLE]) {
        const { chunks, warnings } = await read(zip.toBuffer(), options);
        expect(chunks.map((c) => c.locator)).toEqual(['H2']);
        expect(warnings).toEqual([]);
        expect((await count(zip.toBuffer(), options)).payload).toMatchObject({ rows: 4, truncated: false });
      }
    });

    it('a sheet whose only rows come after the read window is long, not damaged', async () => {
      const bytes = edited(bookOf([['x']]), () => sheetOf('<row r="60"><c r="A60"><v>1</v></c></row>'));
      for (const options of [{}, WHOLE]) {
        expect(await failure(bytes, { ...SMALL, sheetRows: 50, maxRows: 45, ...options })).toBeInstanceOf(ImportRowLimitError);
        const { chunks } = await read(bytes, { ...SMALL, sheetRows: 50, ...wholeFileOptions({ whole: true }), ...options });
        expect(chunks.flatMap((c) => c.rows)).toHaveLength(60);
        expect(chunks.at(-1)!.rows.at(-1)).toEqual(['1']);
      }
    });

    it('9 MB of rows without cells after the last one are still read by parts', async () => {
      const blank = Array.from({ length: 180_000 }, (_, i) => `<row r="${i + 2}" spans="1:3" ht="15" customHeight="1"/>`).join('');
      expect(blank.length).toBeGreaterThan(9 * 1024 * 1024);
      const { chunks, read_whole } = await read(edited(bookOf([['x']]), () => sheetOf(`<row r="1"><c r="A1"><v>1</v></c></row>${blank}`)), {});
      expect(read_whole).toBeNull();
      expect(chunks.flatMap((c) => c.rows).filter((r) => r.length)).toEqual([['1']]);
    });

    it('a row longer than several pieces of the file is still read by parts', async () => {
      const text = 'ñ'.repeat(30_000);
      const cells = Array.from({ length: 40 }, (_, c) => `<c r="${XLSX.utils.encode_col(c)}2" t="inlineStr"><is><t>${text}</t></is></c>`).join('');
      const bytes = edited(bookOf([['x']]), () => sheetOf(`<row r="1"><c r="A1"><v>1</v></c></row><row r="2">${cells}</row><row r="3"><c r="A3"><v>3</v></c></row>`));
      const parts = await read(bytes, {});
      expect(parts.read_whole).toBeNull();
      expect(parts.chunks).toEqual((await read(bytes, WHOLE)).chunks);
      expect(parts.chunks[0].rows[1]).toHaveLength(40);
    });

    it('the notice of a workbook read whole says which import it is, and nothing of the file', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        const bytes = cases.find(([name]) => name === 'rows out of order')![1]();
        await runTabularWorkerToEnd({ ...jobOf(bytes, {}), run_id: 4321 });
        expect(warn.mock.calls).toEqual([[`Excel de ${bytes.length} bytes leído entero y no por partes (xlsx_extract, importación 4321): ${UNUSUAL}`]]);
      } finally {
        warn.mockRestore();
      }
    });
  });

  /**
   * u6-36 · como dueño que carga el libro de su sistema anterior, quiero que
   * una hoja que Excel abre bien entre completa y que una dañada se diga por su
   * nombre, para no dar por guardado lo que falta.
   */
  describe('what a damaged or unusual sheet loses is said, and nothing else (u6-36)', () => {
    const archive = wholeFileOptions({ whole: true });
    const unreadable = (name: string) => `No pudimos leer la hoja «${name}» porque está dañada. Abre el archivo en Excel, guárdalo de nuevo y vuelve a subirlo.`;
    const said = (name: string) => [{ code: 'sheet_unreadable', locator: name, message: unreadable(name) }];
    const failure = (bytes: Buffer, options: Record<string, unknown> = {}) => read(bytes, options).then(() => null, (e: unknown) => e);
    const sheetOf = (rows: string) => `<worksheet><sheetData>${rows}</sheetData></worksheet>`;
    const rowsOf = ({ chunks }: Read, sheet = 'H1') => chunks.filter((c) => c.locator === sheet).flatMap((c) => c.rows);
    const bookWith = (rows: string) => edited(bookOf([['x']]), () => sheetOf(rows));
    const line = (r: number, ref: (col: string) => string = (col) => ` r="${col}${r}"`) =>
      `<row r="${r}"><c${ref('A')}><v>${r}</v></c><c${ref('B')}><v>${r * 2}</v></c>`;
    const lines = (n: number, each: (r: number) => string) => Array.from({ length: n }, (_, i) => each(i + 1)).join('');

    describe('rows without their end', () => {
      it('60.000 that say where each cell goes: all of them, with nothing to tell', async () => {
        const bytes = bookWith(lines(60_000, line));
        for (const options of [{}, WHOLE, archive]) {
          const parts = await read(bytes, options);
          expect(parts.warnings).toEqual([]);
          const rows = rowsOf(parts);
          expect(rows).toHaveLength(60_000);
          expect([rows[0], rows[1], rows[59_999]]).toEqual([['1', '2'], ['2', '4'], ['60000', '120000']]);
        }
      });

      it.each([
        ['without references', () => lines(300, (r) => line(r, () => ''))],
        ['with repeated references', () => lines(300, (r) => line(r, (col) => ` r="${col}${r === 200 ? 199 : r}"`))],
        ['with references repeated far apart', () => lines(300, (r) => line(r, (col) => ` r="${col}${r === 200 ? 5 : r}"`))],
      ])('%s: the sheet is said by its name', async (_name, build) => {
        const bytes = bookWith(build());
        for (const options of [{}, WHOLE]) expect(await failure(bytes, options)).toMatchObject({ reason: 'unreadable', message: unreadable('H1') });
        expect((await read(bytes, archive)).warnings).toEqual(said('H1'));
      });

      const oneLost = (ref?: (r: number) => (col: string) => string) => lines(300, (r) => line(r, ref?.(r)) + (r === 150 ? '' : '</row>'));
      it('one lost in the middle ends the same by parts and read whole', async () => {
        const fine = bookWith(oneLost());
        const whole = await read(fine, WHOLE);
        expect(rowsOf(whole)).toHaveLength(300);
        expect(rowsOf(whole)[150]).toEqual(['151', '302']);
        expect(await read(fine, {})).toEqual({ ...whole, read_whole: UNUSUAL });
        expect((await read(fine, archive)).warnings).toEqual([]);

        const lost = [bookWith(oneLost(() => () => '')), bookWith(oneLost((r) => (col) => ` r="${col}${r === 151 ? 150 : r}"`))];
        for (const bytes of lost) {
          for (const options of [{}, WHOLE]) expect(await failure(bytes, options)).toMatchObject({ message: unreadable('H1') });
          for (const options of [archive, { ...archive, ...WHOLE }]) expect((await read(bytes, options)).warnings).toEqual(said('H1'));
        }
      });

      it.each([
        ['between two rows', (r: number) => `${line(r)}</row>${r === 9 ? '<!-- <row r="40"><c> -->' : ''}`],
        ['inside a row', (r: number) => `${line(r)}${r === 9 ? '<!-- <row r="40"> -->' : ''}</row>`],
      ])('a row in a comment %s is not one', async (_name, each) => {
        for (const options of [{}, WHOLE, archive]) {
          const parts = await read(bookWith(lines(20, each)), options);
          expect(parts.warnings).toEqual([]);
          expect(rowsOf(parts).map((r) => r[0])).toEqual(Array.from({ length: 20 }, (_, i) => String(i + 1)));
        }
      });

      it.each([
        ['moves the one that follows', (r: number) => `${line(r, () => '')}</row>${r === 9 ? '<!-- <row r="40"> -->' : ''}`],
        ['takes the place of a cell', (r: number) => `${line(r, () => '')}${r === 9 ? '<!-- <row r="40"> -->' : ''}</row>`],
      ])('a row in a comment that %s is said', async (_name, each) => {
        const bytes = bookWith(lines(20, each));
        expect((await read(bytes, archive)).warnings).toEqual(said('H1'));
        for (const options of [{}, WHOLE]) expect(await failure(bytes, options)).toMatchObject({ message: unreadable('H1') });
      });
    });

    it('a row with its end and more than 8 MB is not held by parts: the file is read whole', async () => {
      const text = 'x'.repeat(30_000);
      const cells = Array.from({ length: 300 }, (_, c) => `<c r="${XLSX.utils.encode_col(c)}2" t="inlineStr"><is><t>${text}</t></is></c>`).join('');
      expect(cells.length).toBeGreaterThan(8 * 1024 * 1024);
      const parts = await read(bookWith(`<row r="1"><c r="A1"><v>1</v></c></row><row r="2">${cells}</row>`), archive);
      expect(parts.read_whole).toBe(UNUSUAL);
      expect(rowsOf(parts)[1]).toHaveLength(300);
    });

    describe('a sheet the workbook names', () => {
      const two = () => new AdmZip(edited(bookOf(catalog(3), catalog(4)), (x) => x));
      const without = () => { const zip = two(); zip.deleteFile(SHEET); return zip.toBuffer(); };
      const only = () => { const zip = new AdmZip(bookWith(line(1) + '</row>')); zip.deleteFile(SHEET); return zip.toBuffer(); };
      const instead = (text: string) => { const zip = two(); zip.deleteFile(SHEET); zip.addFile(SHEET, Buffer.from(text)); return zip.toBuffer(); };

      it.each([
        ['whose part is not in the file', without],
        ['with any other text in its place', () => instead('esto no es una hoja')],
        ['with nothing in its place', () => instead('')],
      ])('%s is said by its name; the other one goes on in the archive', async (_name, build) => {
        const bytes = build();
        for (const options of [{}, WHOLE]) expect(await failure(bytes, options)).toMatchObject({ reason: 'unreadable', message: unreadable('H1') });
        await expect(runTabularWorkerToEnd({ ...jobOf(bytes, { fingerprintMaxRows: 0 }), mode: 'xlsx_count' })).rejects.toMatchObject({ message: unreadable('H1') });
        const parts = await read(bytes, archive);
        expect(parts.warnings).toEqual(said('H1'));
        expect(rowsOf(parts, 'H2')).toHaveLength(5);
      });

      it('is said too when it is the only one', async () => {
        expect(await failure(only())).toMatchObject({ message: unreadable('H1') });
      });

      it('one that is really empty, or a chart nobody can read, is nothing to tell', async () => {
        const chart = new AdmZip(moved(two().toBuffer(), 'worksheets/sheet1.xml', 'chartsheets/sheet1.xml', '<chartsheet/>'));
        const rels = 'xl/_rels/workbook.xml.rels';
        chart.updateFile(rels, Buffer.from(chart.readAsText(rels).replace(/<Relationship [^>]*chartsheets[^>]*>/, (tag) => tag.replace('relationships/worksheet', 'relationships/chartsheet'))));
        const gone = new AdmZip(chart.toBuffer());
        gone.deleteFile('xl/chartsheets/sheet1.xml');
        for (const bytes of [instead('<worksheet><sheetData/></worksheet>'), instead('<worksheet/>'), chart.toBuffer(), gone.toBuffer()]) {
          for (const options of [{}, WHOLE, archive]) {
            const parts = await read(bytes, options);
            expect([parts.warnings, parts.chunks.map((c) => c.locator)]).toEqual([[], ['H2']]);
          }
        }
      });
    });

    it('a sheet with only the new errors of Excel is empty, not damaged', async () => {
      const errors = sheetOf('<row r="1"><c r="A1" t="e"><v>#SPILL!</v></c><c r="B1" t="e"><v>#CALC!</v></c></row>');
      const bytes = edited(bookOf([['x']], catalog(4)), () => errors);
      for (const options of [{}, WHOLE, archive, { ...archive, ...WHOLE }]) {
        const parts = await read(bytes, options);
        expect([parts.warnings, parts.chunks.map((c) => c.locator)]).toEqual([[], ['H2']]);
      }
    });

    it('an xlsb called xlsx gives the same rows and is opened once', async () => {
      const bytes = XLSX.write(bookOf(catalog(20), catalog(3)), { type: 'buffer', bookType: 'xlsb' }) as Buffer;
      const dir = mkdtempSync(join(tmpdir(), 'u636-'));
      try {
        const counted = join(dir, 'xlsx.js');
        writeFileSync(counted, `
          const XLSX = require(${JSON.stringify(require.resolve('xlsx'))});
          const { parentPort } = require('node:worker_threads');
          const told = (name) => (...args) => { parentPort.postMessage({ type: 'opened', name }); return XLSX[name](...args); };
          module.exports = { ...XLSX, read: told('read'), parse_zip: told('parse_zip') };`);
        const opened: string[] = [];
        const rows = await new Promise<number>((resolve, reject) => {
          let seen = 0;
          const worker = new Worker(TABULAR_WORKER_SOURCE, {
            eval: true,
            workerData: {
              mode: 'xlsx_extract', bytes: threadBytes(bytes),
              paths: { xlsx: counted, admZip: require.resolve('adm-zip'), xmldom: require.resolve('@xmldom/xmldom') },
              options: { chunkRows: 1_000, windowBytes: 1024 * 1024, maxColumns: 200, maxSheets: 20, sheetRows: 100_120, maxRows: 100_000 },
            },
          });
          worker.on('error', reject);
          worker.on('message', (m: { type: string; name: string; chunk: TabularChunk; message?: string }) => {
            if (m.type === 'opened') opened.push(m.name);
            else if (m.type === 'chunk') { seen += m.chunk.rows.length; worker.postMessage('ack'); }
            else if (m.type === 'fail') reject(new Error(m.message));
            else if (m.type === 'done') void worker.terminate().then(() => resolve(seen));
          });
        });
        expect([rows, opened]).toEqual([25, ['read']]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    describe('rows past the read window after a gap, in a file that is read whole and says no size', () => {
      const cap = { ...SMALL, sheetRows: 50, maxRows: 45 };
      const rowAt = (r: number, p = '') => `<${p}row r="${r}"><${p}c r="A${r}" t="str"><${p}v>fila ${r}</${p}v></${p}c></${p}row>`;
      const forms: [string, string | Buffer][] = [
        ['in order, with its last row without end', `<worksheet><sheetData>${[1, 2, 3].map((r) => rowAt(r)).join('')}${rowAt(80).replace('</row>', '')}</sheetData></worksheet>`],
        ['out of order', `<worksheet><sheetData>${[80, 1, 2, 3].map((r) => rowAt(r)).join('')}</sheetData></worksheet>`],
        ['out of order and with a prefix', `<x:worksheet><x:sheetData>${[80, 1, 2, 3].map((r) => rowAt(r, 'x:')).join('')}</x:sheetData></x:worksheet>`],
        ['in UTF-16', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`<?xml version="1.0" encoding="UTF-16"?><worksheet><sheetData>${[1, 2, 3, 80].map((r) => rowAt(r)).join('')}</sheetData></worksheet>`, 'utf16le')])],
      ];
      const book = (xml: string | Buffer, hidden: boolean) => {
        const wb = bookOf(catalog(5), [['x']]);
        wb.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: hidden ? 1 : 0 }] };
        const zip = new AdmZip(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', bookSST: true }) as Buffer);
        zip.updateFile('xl/worksheets/sheet2.xml', Buffer.from(xml));
        return zip.toBuffer();
      };
      const textsOf = (parts: Read) => rowsOf(parts, 'H2').flat().filter((v) => v !== '');

      it.each(forms)('%s: a hidden sheet gives them, in the import and in the archive', async (_name, xml) => {
        for (const options of [cap, { ...cap, ...archive }]) {
          const parts = await read(book(xml, true), options);
          expect(parts.read_whole).toBe(UNUSUAL);
          expect(parts.warnings).toEqual([]);
          expect(textsOf(parts)).toEqual(['fila 1', 'fila 2', 'fila 3', 'fila 80']);
        }
      });

      it('a visible one keeps the result it had: too many rows', async () => {
        expect(await failure(book(forms[0][1], false), cap)).toBeInstanceOf(ImportRowLimitError);
      });
    });

    it('a long sheet that starts at column C gives the same columns as the analysis', async () => {
      const rows = [1, 2, 3].map((r) => `<row r="${r}"><c r="C${r}" t="str"><v>c${r}</v></c><c r="D${r}"><v>${r}</v></c></row>`).join('');
      // Formatted rows without values take its size past the window.
      const blanks = '<row r="60" ht="20"><c r="C60" s="0"/></row>';
      const cap = { ...SMALL, sheetRows: 50, maxRows: 45 };
      const build = (more = '') => edited(bookOf([['x']]), () => `<worksheet><dimension ref="C1:D70"/><sheetData>${rows}${blanks}${more}</sheetData></worksheet>`);
      for (const way of [{}, WHOLE]) {
        const analysis = rowsOf(await read(build(), { ...cap, ...way }));
        const kept = rowsOf(await read(build(), { ...cap, ...archive, ...way }));
        expect(analysis.slice(0, 3)).toEqual([['c1', '1'], ['c2', '2'], ['c3', '3']]);
        expect(kept.slice(0, 3)).toEqual(analysis.slice(0, 3));
        // A value before that column, only past the window, is not left out.
        const early = rowsOf(await read(build('<row r="65"><c r="A65"><v>7</v></c></row>'), { ...cap, ...archive, ...way }));
        expect(early[64][0]).toBe('7');
        expect(early[0]).toEqual(['', '', 'c1', '1']);
      }
    });

    it('the numbers a format shows cut come apart in the archive, and only there', async () => {
      const wb = bookOf([['a', 'b', 'c', 'd', 'e', 'f'], [1234.5678, 0.12345, 987654, 1234.5, 0.5, 45322], [1, 2, 3, 4, 5, 6]]);
      const ws = wb.Sheets.H1;
      ['#,##0', '0%', ';;;', '"$" #,##0.00', '0%', 'mmm-yy'].forEach((z, c) => { (ws[XLSX.utils.encode_cell({ r: 1, c })] as XLSX.CellObject).z = z; });
      (ws.F3 as XLSX.CellObject).z = ';;;';
      const bytes = edited(wb, (x) => x);
      for (const way of [{}, WHOLE]) {
        const parts = await read(bytes, { ...archive, ...way });
        expect(rowsOf(parts)[1]).toEqual(['1,235', '12%', '', '$ 1,234.50', '50%', 'Jan-24']);
        expect(parts.chunks.map((c) => c.raw_numbers)).toEqual([{ 1: { 0: '1234.5678', 1: '0.12345', 2: '987654', 5: '45322' }, 2: { 5: '6' } }]);
        const analysis = await read(bytes, way);
        expect(rowsOf(analysis)).toEqual(rowsOf(parts));
        expect(analysis.chunks[0]).not.toHaveProperty('raw_numbers');
      }
      // A sheet that shows nothing of its numbers still has them.
      const silent = bookOf([[5]]);
      (silent.Sheets.H1.A1 as XLSX.CellObject).z = ';;;';
      const kept = await read(edited(silent, (x) => x), archive);
      expect(kept.chunks.map((c) => [c.rows, c.raw_numbers])).toEqual([[[[]], { 0: { 0: '5' } }]]);
      expect((await read(edited(silent, (x) => x), {})).chunks).toEqual([]);
    });
  });

  it('an xls is read whole and it is nothing to tell', async () => {
    const xls = XLSX.write(bookOf(catalog(5)), { type: 'buffer', bookType: 'xls' }) as Buffer;
    const { chunks, read_whole } = await read(xls, {});
    expect(chunks.reduce((sum, c) => sum + c.rows.length, 0)).toBe(6);
    expect(read_whole).toBeNull();
  });
});
