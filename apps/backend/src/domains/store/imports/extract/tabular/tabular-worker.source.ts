/**
 * Plain CommonJS run by the parse thread of the importer (§3.2, §12.2), with
 * `eval: true`. Libraries are required by the absolute paths the parent
 * resolved, so it works the same under ts-jest and from `dist` (same pattern
 * as `parseXlsxInWorker`, attachment-text-extractor.ts).
 *
 * Protocol (thread → parent):
 *   { type: 'chunk', chunk }         one RawTableChunk (≤ chunkRows rows);
 *                                     the thread WAITS for 'ack' before the next
 *   { type: 'warning', warning }     no ack
 *   { type: 'row_limit', rows, at_least } data rows above the cap (`at_least`:
 *                                     a lower bound); the thread stops
 *   { type: 'fail', reason, message } readable failure for the person
 *   { type: 'done', payload, peak_heap_bytes }
 *
 * Modes:
 *   xlsx_extract  workbook → chunks (SheetJS dense, `sheetRows` cap); the
 *                 hidden sheets come marked, out of the row cap and whole:
 *                 the ones longer than the read cap come last, by parts
 *   xlsx_count    cheap count per sheet + C4 fingerprint when rows ≤ cap
 *   fingerprint   only the C4 fingerprint (CSV ≤ 10.000 rows)
 *   docx          tables → chunks, paragraphs → text (count-only with emit=false)
 *   xml           UBL header (derivation) or the repeated record → chunks
 *
 * C4 · `fingerprintOf` is a byte-for-byte replica of
 * `computeBulkFileFingerprint` (bulk-file-fingerprint.util.ts:33-55): same
 * extension regex, same `XLSX.read` options, same `sheet_to_json` options and
 * the same `normalizeSheetRows`. The parity spec compares both on the same
 * files, so any drift fails CI.
 */
export const TABULAR_WORKER_SOURCE = String.raw`
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const v8 = require('node:v8');
const crypto = require('node:crypto');

const opts = workerData.options || {};
const paths = workerData.paths;
const bytes = Buffer.from(workerData.bytes.buffer, workerData.bytes.byteOffset, workerData.bytes.byteLength);
const CHUNK = opts.chunkRows;

let peak = 0;
function sampleHeap() {
  const used = v8.getHeapStatistics().used_heap_size;
  if (used > peak) peak = used;
}

let ackResolve = null;
parentPort.on('message', (m) => {
  if (m === 'ack' && ackResolve) { const r = ackResolve; ackResolve = null; r(); }
});
function emit(chunk) {
  sampleHeap();
  return new Promise((resolve) => {
    ackResolve = resolve;
    parentPort.postMessage({ type: 'chunk', chunk });
  });
}
const warned = new Set();
function warn(warning) {
  const key = warning.code + '|' + (warning.locator || '');
  if (warned.has(key)) return;
  warned.add(key);
  parentPort.postMessage({ type: 'warning', warning });
}
function done(payload) {
  sampleHeap();
  parentPort.postMessage({ type: 'done', payload, peak_heap_bytes: peak });
}
function fail(reason, message) { parentPort.postMessage({ type: 'fail', reason, message }); }
/** An error whose reason and message reach the person as they are. */
function readableError(reason, message) {
  const e = new Error(message);
  e.importReason = reason;
  return e;
}
function rowLimit(rows, atLeast) { parentPort.postMessage({ type: 'row_limit', rows, at_least: !!atLeast }); }

const blank = (v) => v == null || String(v).trim() === '';
const isBlankRow = (row) => row.every(blank);

// ── C4 fingerprint (replica of computeBulkFileFingerprint) ─────────────────
const SPREADSHEET_EXTENSION = /\.(xlsx|xlsm|xls|csv|ods)$/i;
const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
function normalizeSheetRows(rows) {
  const normalized = [];
  for (const row of rows) {
    const cells = (Array.isArray(row) ? row : []).map((cell) => String(cell == null ? '' : cell).trim());
    while (cells.length > 0 && cells[cells.length - 1] === '') cells.pop();
    if (cells.length > 0) normalized.push(cells);
  }
  return normalized;
}
function fingerprintOf(XLSX, buffer, fileName) {
  if (fileName && SPREADSHEET_EXTENSION.test(fileName)) {
    try {
      const workbook = XLSX.read(buffer, { type: 'buffer' });
      const sheets = workbook.SheetNames.map((name) =>
        normalizeSheetRows(
          XLSX.utils.sheet_to_json(workbook.Sheets[name], {
            header: 1,
            raw: false,
            defval: '',
            blankrows: false,
          }),
        ),
      );
      return sha256Hex(JSON.stringify(sheets));
    } catch (e) {
      // Same as the util: an unreadable sheet is recognised by its bytes.
    }
  }
  return sha256Hex(buffer);
}

// ── Workbooks ──────────────────────────────────────────────────────────────
const BOMB_MESSAGE = 'Este archivo comprimido declara un contenido mucho mayor del que realmente trae (posible archivo malicioso). No lo podemos abrir.';

/** The XML at «at» opens a row, and not «<rowBreaks>». */
const isRowTag = (xml, at) => /^<row[\s\/>]/.test(xml.toString('latin1', at, at + 5));

/** Last row any sheet of the ZIP writes, whatever size it declares; 0 when it cannot be told. */
let lastRowWritten = 0;
function noteLastRow(name, xml) {
  if (!SHEET_PART.test(name)) return;
  let at = xml.lastIndexOf('<row');
  while (at > 0 && !isRowTag(xml, at)) at = xml.lastIndexOf('<row', at - 1);
  if (at < 0) return;
  const given = /\sr\s*=\s*["'](\d+)["']/.exec(xml.toString('latin1', at, xml.indexOf('>', at) + 1));
  let last = given ? Number(given[1]) : 0;
  // Without numbers the rows are consecutive.
  if (!given) for (let i = xml.indexOf('<row'); i >= 0; i = xml.indexOf('<row', i + 4)) if (isRowTag(xml, i)) last++;
  lastRowWritten = Math.max(lastRowWritten, last);
}

/**
 * ZIP workbooks (xlsx, ods): SheetJS inflates every part WITHOUT an output
 * cap (with native zlib it ignores the declared size) and the heap limit
 * does not bound zlib's external buffers. So, before SheetJS, every entry is
 * inflated here with an output cap equal to the size it declares (the parent
 * already checked the declared total ≤ IMPORT_XLSX_MAX_UNCOMPRESSED_BYTES):
 * one that expands past it, or to another size, is a bomb. One entry at a
 * time, its output dropped at once. Returns a failure or null.
 */
function zipWorkbookBomb() {
  if (!(bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04)) return null;
  const AdmZip = require(paths.admZip);
  const zlib = require('node:zlib');
  let entries;
  try {
    entries = new AdmZip(bytes).getEntries();
  } catch (e) {
    return { reason: 'unreadable', message: 'No pudimos leer la hoja de cálculo. Verifica que no esté dañada o protegida con contraseña.' };
  }
  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const declared = Math.max(0, Number(entry.header.size) || 0);
    const method = Number(entry.header.method);
    const raw = entry.getCompressedData();
    let size;
    if (method === 0) {
      size = raw.length;
      noteLastRow(entry.entryName, raw);
    } else if (method === 8) {
      try {
        const xml = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, declared) });
        size = xml.length;
        noteLastRow(entry.entryName, xml);
      } catch (err) {
        if (err && err.code === 'ERR_BUFFER_TOO_LARGE') return { reason: 'zip_bomb', message: BOMB_MESSAGE };
        return { reason: 'unreadable', message: 'No pudimos leer la hoja de cálculo: su contenido comprimido está dañado. Vuelve a guardarla.' };
      }
    } else {
      continue; // SheetJS refuses it itself as unreadable.
    }
    if (size !== declared) return { reason: 'zip_bomb', message: BOMB_MESSAGE };
  }
  return null;
}

/** Runs the bomb check; true when it already failed the parse. */
function failOnBomb() {
  const bomb = zipWorkbookBomb();
  if (!bomb) return false;
  fail(bomb.reason, bomb.message);
  return true;
}

function readWorkbook(XLSX, sheetRows) {
  try {
    return XLSX.read(bytes, { type: 'buffer', dense: true, sheetRows, cellNF: true });
  } catch (e) {
    return null;
  }
}

function cellHasValue(cell) {
  return !!cell && cell.v != null && !blank(cell.w != null ? cell.w : cell.v);
}

function rangeOf(XLSX, ws, locator) {
  if (!ws || !ws['!ref']) return null;
  const range = XLSX.utils.decode_range(ws['!ref']);
  // The size a sheet declares may be smaller than what it has: the rows and
  // columns outside it would be lost without a word.
  (ws['!data'] || []).forEach((row, r) => {
    if (!row || !row.length) return;
    range.s.r = Math.min(range.s.r, r);
    range.e.r = Math.max(range.e.r, r);
    range.s.c = Math.min(range.s.c, row.findIndex(Boolean));
    range.e.c = Math.max(range.e.c, row.length - 1);
  });
  if (range.e.c - range.s.c + 1 > opts.maxColumns) {
    range.e.c = range.s.c + opts.maxColumns - 1;
    warn({
      code: 'columns_truncated',
      locator,
      message: 'La hoja «' + locator + '» tiene más de ' + opts.maxColumns + ' columnas; se leyeron las primeras ' + opts.maxColumns + '.',
    });
  }
  return range;
}

/**
 * Non-blank rows of a sheet, walking the dense cells (no row arrays built),
 * and the index of the last row with a value.
 */
function countSheet(XLSX, ws, range) {
  const data = ws['!data'];
  let n = 0;
  let last = -1;
  if (data) {
    for (let r = range.s.r; r <= range.e.r; r++) {
      const row = data[r];
      if (!row) continue;
      for (let c = range.s.c; c <= range.e.c && c < row.length; c++) {
        if (cellHasValue(row[c])) { n++; last = r; break; }
      }
    }
    return { n, last };
  }
  for (let r = range.s.r; r <= range.e.r; r += CHUNK) {
    const block = XLSX.utils.sheet_to_json(ws, {
      header: 1, raw: false, defval: '', blankrows: false,
      range: { s: { r, c: range.s.c }, e: { r: Math.min(r + CHUNK - 1, range.e.r), c: range.e.c } },
    });
    n += block.length;
  }
  return { n, last: n > 0 ? range.e.r : -1 };
}

/**
 * Rows of a sheet that reach the parent with some value, from its cells and
 * not from the rows built for the chunks. An error (#N/A) has no value: it is
 * handed over empty.
 */
function countValueRows(XLSX, ws, range) {
  const data = ws['!data'];
  let n = 0;
  for (let r = range.s.r; r <= range.e.r; r++) {
    if (data && !data[r]) continue;
    for (let c = range.s.c; c <= range.e.c; c++) {
      const cell = data ? data[r][c] : ws[XLSX.utils.encode_cell({ r, c })];
      if (cellHasValue(cell) && cell.t !== 'e') { n++; break; }
    }
  }
  return n;
}

/** Every sheet with its key; the hidden ones say so. */
function sheetsOf(XLSX, wb) {
  // ods and xls carry no per-sheet ZIP entries to pre-check: the cap applies here.
  if (opts.maxSheets && wb.SheetNames.length > opts.maxSheets) {
    throw readableError('too_many_sheets', 'El libro tiene ' + wb.SheetNames.length + ' hojas y el máximo son ' + opts.maxSheets + '. Divide el libro en varios archivos');
  }
  const out = [];
  wb.SheetNames.forEach((name, i) => {
    const meta = wb.Workbook && wb.Workbook.Sheets && wb.Workbook.Sheets[i];
    const ws = wb.Sheets[name];
    out.push({ name, ws, index: i, table_key: 's' + (i + 1), hidden: !!(meta && meta.Hidden) });
  });
  return out;
}

/**
 * Per visible sheet: data rows = non-blank rows − 1 (header), truncated flag.
 * «beyond» are the sheets that say they go on past the read window while its
 * last row is blank: only reading them tells formatted blank rows from data.
 */
function countWorkbook(XLSX, wb) {
  const tables = [];
  let total = 0;
  let truncated = false;
  const beyond = [];
  for (const s of sheetsOf(XLSX, wb)) {
    if (s.hidden) continue;
    const range = rangeOf(XLSX, s.ws, s.name);
    const counted = range ? countSheet(XLSX, s.ws, range) : { n: 0, last: -1 };
    const goesOn = (s.ws && s.ws['!fullref']) || lastRowWritten > opts.sheetRows;
    if (opts.sheetRows && goesOn && counted.last < opts.sheetRows - 1) beyond.push(s.index);
    const nonBlank = counted.n;
    // Cut by sheetRows only when the LAST row read still has a value: more
    // rows may follow and the count is a lower bound. The declared size
    // (<dimension>, '!fullref') is not a count: Excel puts formatted empty
    // cells in it, so a 30-row sheet may declare 200.000 rows.
    if (opts.sheetRows && counted.last >= opts.sheetRows - 1) truncated = true;
    if (nonBlank === 0) continue;
    const rows = Math.max(0, nonBlank - 1);
    tables.push({ table_key: s.table_key, locator: s.name, rows });
    total += rows;
  }
  return { tables, total, truncated, beyond };
}

/** Some of these sheets has a value past the read window. Reads them by parts, never whole, and all in one go over the file. */
function hasRowsBeyond(XLSX, indexes) {
  for (const sheets of longSheets(XLSX, indexes)) {
    for (const ws of sheets) {
      const range = ws && ws['!ref'] ? XLSX.utils.decode_range(ws['!ref']) : null;
      if (!range) continue;
      (ws['!data'] || []).forEach((row, r) => {
        if (!row || !row.length) return;
        range.e.r = Math.max(range.e.r, r);
        range.e.c = Math.max(range.e.c, row.length - 1);
      });
      range.s = { r: 0, c: 0 };
      if (countSheet(XLSX, ws, range).last >= opts.sheetRows) return true;
      sampleHeap();
    }
  }
  return false;
}

/** Non-blank rows of the hidden sheets: they never count for the row cap. */
function countHiddenSheets(XLSX, wb) {
  let rows = 0;
  let truncated = false;
  wb.SheetNames.forEach((name, i) => {
    const meta = wb.Workbook && wb.Workbook.Sheets && wb.Workbook.Sheets[i];
    const ws = wb.Sheets[name];
    const range = meta && meta.Hidden ? rangeOf(XLSX, ws, name) : null;
    if (!range) return;
    const counted = countSheet(XLSX, ws, range);
    if (opts.sheetRows && counted.last >= opts.sheetRows - 1) truncated = true;
    rows += counted.n;
  });
  return { rows, truncated };
}

/**
 * Merged ranges as the contract carries them: 1-based sheet rows and 0-based
 * columns of the emitted rows (which start at range.s.c), cut to what is read.
 */
function mergesOf(ws, range) {
  const out = [];
  for (const m of ws['!merges'] || []) {
    const first_row = Math.max(m.s.r, range.s.r);
    const last_row = Math.min(m.e.r, range.e.r);
    const last_col = Math.min(m.e.c, range.e.c);
    // A range anchored outside the read window has no value to repeat.
    if (m.s.r < range.s.r || m.s.c < range.s.c || first_row > last_row || m.s.c > last_col) continue;
    out.push({ first_row: first_row + 1, last_row: last_row + 1, first_col: m.s.c - range.s.c, last_col: last_col - range.s.c });
  }
  return out;
}

/**
 * All the digits of a number the workbook shows cut: General renders at most
 * 11 characters («7.70123E+12» for a barcode, «123456789.1» for 123456789.12)
 * and so does any scientific format. The other formats of a cell (date,
 * money, percent, zeros on the left) are what the person sees: null.
 */
const SCIENTIFIC = /^[-+(]*\d+(\.\d*)?E[-+]?\d+\)*$/i;
function wholeNumberText(cell) {
  if (!cell || cell.t !== 'n' || typeof cell.v !== 'number' || !Number.isFinite(cell.v)) return null;
  const plain = cell.z === 'General' || cell.z === '@';
  if (!plain && !SCIENTIFIC.test(String(cell.w == null ? '' : cell.w).trim())) return null;
  if (Number.isInteger(cell.v)) return Math.abs(cell.v) < 1e21 ? BigInt(cell.v).toString() : null;
  // 15 digits, the precision of a spreadsheet: 0.1 + 0.2 is 0.3.
  const text = String(Number(cell.v.toPrecision(15)));
  return /e/i.test(text) ? Number(text).toFixed(20).replace(/0+$/, '') : text;
}
function showWholeNumbers(XLSX, ws, range, from, to) {
  const data = ws['!data'];
  for (let r = from; r <= to; r++) {
    for (let c = range.s.c; c <= range.e.c; c++) {
      const cell = data ? data[r] && data[r][c] : ws[XLSX.utils.encode_cell({ r, c })];
      const text = wholeNumberText(cell);
      if (text !== null) cell.w = text;
    }
  }
}

/**
 * Columns whose only «d.ddd» figures are numbers of the workbook: «1.250» is
 * 1.25 there, whatever separator the system that wrote it uses. A typed
 * «5.000» in the same column leaves the doubt.
 */
const THREE_DECIMALS = /^[1-9]\d{0,2}\.\d{3}$/;
function nativeDecimalsOf(XLSX, ws, range) {
  const data = ws['!data'];
  const found = new Set();
  const typed = new Set();
  for (let r = range.s.r; r <= range.e.r; r++) {
    for (let c = range.s.c; c <= range.e.c; c++) {
      const cell = data ? data[r] && data[r][c] : ws[XLSX.utils.encode_cell({ r, c })];
      if (!cell || cell.v == null) continue;
      const shown = String(cell.w == null ? cell.v : cell.w);
      if (shown.length > 16) continue;
      const figure = shown.replace(/[^\d.,]/g, '');
      if (!THREE_DECIMALS.test(figure)) continue;
      // The value tells a real decimal from a format that paints a dot.
      const native = cell.t === 'n' && Math.abs(Math.abs(cell.v) - Number(figure)) < 0.00051;
      (native ? found : typed).add(c - range.s.c);
    }
  }
  return [...found].filter((c) => !typed.has(c));
}

/**
 * The number a numeric cell shows («12.375», «$1,234.50», «19.5%» → 19.5), or
 * null when its text has no separator or does not say its value (a date). The
 * text of an .ods is the one of the system that wrote it: «12,375» too.
 */
function shownNumber(cell) {
  if (!cell || cell.t !== 'n' || typeof cell.v !== 'number' || !Number.isFinite(cell.v)) return null;
  const shown = String(cell.w == null ? cell.v : cell.w);
  if (shown.length > 64 || !/[.,]/.test(shown)) return null;
  const figure = shown.replace(/[^\d.,]/g, '').replace(/[.,]$/, '');
  if (!/[.,]/.test(figure)) return null;
  const value = Math.abs(cell.v) * (shown.includes('%') ? 100 : 1);
  for (const [thousands, decimal] of [[',', '.'], ['.', ',']]) {
    const parts = figure.split(decimal);
    if (parts.length > 2) continue;
    const whole = parts[0].split(thousands);
    if (whole.length > 1 && (!/^\d{1,3}$/.test(whole[0]) || whole.slice(1).some((g) => g.length !== 3))) continue;
    if (parts[1] !== undefined && !/^\d+$/.test(parts[1])) continue;
    const n = Number((whole.join('') || '0') + '.' + (parts[1] || '0'));
    const places = (parts[1] || '').length;
    if (Math.abs(value - n) <= 0.501 * Math.pow(10, -places) + value * 1e-12) return cell.v < 0 && n !== 0 ? -n : n;
  }
  return null;
}
function numbersOf(XLSX, ws, range, from, to) {
  const data = ws['!data'];
  const out = [];
  for (let r = from; r <= to; r++) {
    for (let c = range.s.c; c <= range.e.c; c++) {
      const n = shownNumber(data ? data[r] && data[r][c] : ws[XLSX.utils.encode_cell({ r, c })]);
      if (n !== null) out.push(r - from, c - range.s.c, n);
    }
  }
  return out;
}

/** Hands over the rows from..to of a sheet; the caller says which chunk closes it. */
async function emitRows(XLSX, s, ws, range, from, to, closing, first) {
  for (let r = from; r <= to; r += CHUNK) {
    const end = Math.min(r + CHUNK - 1, to);
    showWholeNumbers(XLSX, ws, range, r, end);
    const rows = XLSX.utils.sheet_to_json(ws, {
      header: 1, raw: false, defval: '', blankrows: true,
      range: { s: { r, c: range.s.c }, e: { r: end, c: range.e.c } },
    });
    // A blank row keeps its number as [].
    for (let i = 0; i < rows.length; i++) if (isBlankRow(rows[i])) rows[i] = [];
    const chunk = { table_key: s.table_key, locator: s.name, rows, first_row_number: r + 1, done: !!closing && end >= to };
    if (r === from) Object.assign(chunk, first);
    const numbers = numbersOf(XLSX, ws, range, r, end);
    if (numbers.length) chunk.numbers = numbers;
    if (s.hidden) chunk.hidden = true;
    if (chunk.done) chunk.value_rows = closing.value_rows;
    await emit(chunk);
  }
}

/** Rows a spreadsheet can have. */
const SHEET_MAX_ROWS = 1048576;
const SHEET_PART = /(^|\/)worksheets\/[^\/]+\.xml$/i;

/**
 * Where to cut the XML of a sheet so that each part has at most «rows» rows,
 * or null when it is not written as every spreadsheet writes it.
 */
function cutSheetXml(xml, rows) {
  const open = xml.indexOf('<sheetData');
  const start = open < 0 ? -1 : xml.indexOf('>', open) + 1;
  const end = xml.lastIndexOf('</sheetData>');
  if (start <= 0) return null;
  // Without rows: <sheetData/>.
  if (end < start) return xml[start - 2] === 0x2f ? { xml, start, end: start, cuts: [] } : null;
  const cuts = [];
  let count = 0;
  let last = 0;
  for (let at = xml.indexOf('<row', start); at >= 0 && at < end; at = xml.indexOf('<row', at + 4)) {
    if (!isRowTag(xml, at)) continue;
    const tag = xml.toString('latin1', at, xml.indexOf('>', at) + 1);
    const given = /\sr\s*=\s*["'](\d+)["']/.exec(tag);
    const number = given ? Number(given[1]) : last + 1;
    if (number <= last) return null;
    last = number;
    // A row that does not say its number is told, or a part would start at 1.
    if (count++ % rows === 0) cuts.push({ at, open: given ? '<row' : '<row r="' + number + '"' });
  }
  if (!count && xml.subarray(start, end).toString('latin1').trim()) return null;
  return { xml, start, end, cuts };
}

function sheetXmlPart(sheet, n) {
  const cut = sheet.cuts[n];
  // Its declared size would be the one of the whole sheet.
  const head = sheet.xml.toString('latin1', 0, sheet.start).replace(/<dimension[^>]*>/, '');
  if (!cut) return Buffer.concat([Buffer.from(head, 'latin1'), sheet.xml.subarray(sheet.end)]);
  const to = sheet.cuts[n + 1] ? sheet.cuts[n + 1].at : sheet.end;
  return Buffer.concat([Buffer.from(head + cut.open, 'latin1'), sheet.xml.subarray(cut.at + 4, to), sheet.xml.subarray(sheet.end)]);
}

/**
 * The sheets «indexes» whole, past the read window, each time a part of every
 * one with consecutive rows: xlsx by parts of its XML, so a sheet of a million
 * rows never has more cells in memory than a window; the other formats give
 * one whole sheet at a time.
 */
function* longSheets(XLSX, indexes) {
  // Formulas and rich text are not used, and they take a third of the memory.
  const read = { type: 'buffer', dense: true, cellNF: true, cellHTML: false, cellFormula: false, sheets: indexes };
  let zip = null;
  let sheets = [];
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    zip = XLSX.CFB.read(bytes, { type: 'buffer' });
    zip.FullPaths.forEach((path, i) => {
      if (SHEET_PART.test(path)) sheets.push({ file: zip.FileIndex[i], cut: cutSheetXml(Buffer.from(zip.FileIndex[i].content), opts.sheetRows) });
    });
  }
  if (!sheets.length || sheets.some((s) => !s.cut)) {
    zip = sheets = null;
    for (const index of indexes) {
      const wb = XLSX.read(bytes, { ...read, sheets: [index], sheetRows: SHEET_MAX_ROWS + 1 });
      yield [wb.Sheets[wb.SheetNames[index]]];
    }
    return;
  }
  const parts = Math.max(...sheets.map((s) => s.cut.cuts.length));
  for (let n = 0; n < parts; n++) {
    for (const s of sheets) s.file.content = sheetXmlPart(s.cut, n);
    const wb = XLSX.parse_zip(zip, { ...read });
    yield indexes.map((index) => wb.Sheets[wb.SheetNames[index]]);
  }
}

/** Every row of a hidden sheet longer than the read window; false when it goes on past what a sheet can have. */
async function emitLongSheet(XLSX, s) {
  let next = 0;
  let valueRows = 0;
  for (const [ws] of longSheets(XLSX, [s.index])) {
    const range = rangeOf(XLSX, ws, s.name);
    if (!range) continue;
    range.s.c = 0;
    range.e.c = Math.min(range.e.c, opts.maxColumns - 1);
    const { last } = countSheet(XLSX, ws, range);
    if (last >= SHEET_MAX_ROWS) return false;
    if (last < 0) continue;
    valueRows += countValueRows(XLSX, ws, range);
    const merges = next ? [] : mergesOf(ws, { s: { r: 0, c: 0 }, e: { r: SHEET_MAX_ROWS - 1, c: opts.maxColumns - 1 } });
    // The blank rows since the part before go with this one.
    await emitRows(XLSX, s, ws, range, next, last, null, merges.length ? { merges } : {});
    next = last + 1;
    sampleHeap();
  }
  if (next) {
    await emit({ table_key: s.table_key, locator: s.name, rows: [], first_row_number: next + 1, done: true, hidden: true, value_rows: valueRows });
  }
  return true;
}

async function xlsxExtract() {
  if (failOnBomb()) return;
  const XLSX = require(paths.xlsx);
  let wb = readWorkbook(XLSX, opts.sheetRows);
  if (!wb) return fail('unreadable', 'No pudimos leer la hoja de cálculo. Verifica que no esté dañada o protegida con contraseña.');
  sampleHeap();
  const counted = countWorkbook(XLSX, wb);
  if (counted.truncated || counted.total > opts.maxRows) return rowLimit(counted.total, counted.truncated);
  if (counted.beyond.length) {
    // One of the two at a time in memory.
    wb = null;
    if (hasRowsBeyond(XLSX, counted.beyond)) return rowLimit(Math.max(counted.total, opts.sheetRows), true);
    wb = readWorkbook(XLSX, opts.sheetRows);
  }
  // A hidden sheet has no row cap: one that may go on past the read window
  // is read apart, once the memory of the others is free.
  const long = [];
  for (const s of sheetsOf(XLSX, wb)) {
    if (s.hidden && opts.skipHidden) continue;
    const range = rangeOf(XLSX, s.ws, s.name);
    const seen = range ? countSheet(XLSX, s.ws, range) : { n: 0, last: -1 };
    if (s.hidden && opts.sheetRows && s.ws && (s.ws['!fullref'] || seen.last >= opts.sheetRows - 1)) {
      long.push({ name: s.name, table_key: s.table_key, index: s.index, hidden: true });
      continue;
    }
    if (seen.n === 0) continue;
    const merges = mergesOf(s.ws, range);
    const native = nativeDecimalsOf(XLSX, s.ws, range);
    const first = { ...(merges.length ? { merges } : {}), ...(native.length ? { native_decimals: native } : {}) };
    await emitRows(XLSX, s, s.ws, range, range.s.r, range.e.r, { value_rows: countValueRows(XLSX, s.ws, range) }, first);
  }
  wb = null;
  for (const s of long) if (!(await emitLongSheet(XLSX, s))) return rowLimit(SHEET_MAX_ROWS, true);
  done({ tables: counted.tables, rows: counted.total });
}

function xlsxCount() {
  if (failOnBomb()) return;
  const XLSX = require(paths.xlsx);
  let wb = readWorkbook(XLSX, opts.sheetRows);
  if (!wb) return fail('unreadable', 'No pudimos leer la hoja de cálculo. Verifica que no esté dañada o protegida con contraseña.');
  sampleHeap();
  const counted = countWorkbook(XLSX, wb);
  const hidden = countHiddenSheets(XLSX, wb);
  wb = null;
  if (!counted.truncated && counted.beyond.length && hasRowsBeyond(XLSX, counted.beyond)) {
    counted.truncated = true;
    counted.total = Math.max(counted.total, opts.sheetRows);
  }
  let fingerprint = null;
  // The C4 re-read has no sheetRows and covers hidden sheets too: they count
  // for the cap, so a small visible sheet next to a huge hidden one gets no
  // fingerprint instead of an unbounded re-read.
  if (
    !counted.truncated &&
    !hidden.truncated &&
    counted.total + hidden.rows <= opts.fingerprintMaxRows
  ) {
    fingerprint = fingerprintOf(XLSX, bytes, opts.fileName);
  }
  done({ tables: counted.tables, rows: counted.total, truncated: counted.truncated, content_fingerprint: fingerprint });
}

function fingerprintOnly() {
  if (failOnBomb()) return;
  const XLSX = require(paths.xlsx);
  done({ content_fingerprint: fingerprintOf(XLSX, bytes, opts.fileName) });
}

// ── XML helpers (docx and xml) ─────────────────────────────────────────────
function parseXml(text) {
  const { DOMParser } = require(paths.xmldom);
  let fatal = null;
  // xmldom 0.8 reports a mismatched or unclosed tag only as a warning
  // («unclosed xml attribute») and still returns a tree: well-formed XML
  // (UBL, Word) never warns, so any warning means a damaged file.
  const doc = new DOMParser({
    errorHandler: { warning(m) { fatal = m; }, error(m) { fatal = m; }, fatalError(m) { fatal = m; } },
  }).parseFromString(text, 'text/xml');
  if (fatal || !doc || !doc.documentElement) return null;
  return doc;
}
const ELEMENT = 1;
function elementChildren(el) {
  const out = [];
  for (let n = el.firstChild; n; n = n.nextSibling) if (n.nodeType === ELEMENT) out.push(n);
  return out;
}
const localOf = (el) => el.localName || String(el.nodeName).split(':').pop();
function textOf(el) { return String(el.textContent == null ? '' : el.textContent).replace(/\s+/g, ' ').trim(); }

async function emitTable(table_key, locator, headers, rows) {
  const valueRows = rows.filter((row) => !isBlankRow(row)).length;
  let at = 0;
  do {
    const part = rows.slice(at, at + CHUNK);
    const chunk = { table_key, locator, rows: part, first_row_number: at + 1, done: at + CHUNK >= rows.length };
    if (headers) chunk.headers = headers;
    if (chunk.done) chunk.value_rows = valueRows;
    await emit(chunk);
    at += CHUNK;
  } while (at < rows.length);
}

// ── DOCX ───────────────────────────────────────────────────────────────────
function docxCellText(tc) {
  const parts = [];
  const ps = tc.getElementsByTagName('w:p');
  for (let i = 0; i < ps.length; i++) {
    const ts = ps[i].getElementsByTagName('w:t');
    let line = '';
    for (let j = 0; j < ts.length; j++) line += ts[j].textContent || '';
    if (line.trim()) parts.push(line.trim());
  }
  return parts.join(' ');
}
function insideTable(el) {
  for (let p = el.parentNode; p; p = p.parentNode) if (p.nodeName === 'w:tbl') return true;
  return false;
}
async function docxMode() {
  const AdmZip = require(paths.admZip);
  const zlib = require('node:zlib');
  let xml;
  try {
    const entry = new AdmZip(bytes).getEntry('word/document.xml');
    if (!entry) return fail('unreadable', 'No pudimos leer el Word: le falta el documento principal. Vuelve a guardarlo desde Word.');
    const declared = Math.max(0, Number(entry.header.size) || 0);
    const method = Number(entry.header.method);
    const raw = entry.getCompressedData();
    let data;
    if (method === 0) {
      data = raw;
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, declared) });
      } catch (err) {
        if (err && err.code === 'ERR_BUFFER_TOO_LARGE') {
          return fail('zip_bomb', 'Este archivo comprimido declara un contenido mucho mayor del que realmente trae (posible archivo malicioso). No lo podemos abrir.');
        }
        return fail('unreadable', 'No pudimos leer el Word: su contenido comprimido está dañado. Vuelve a guardarlo desde Word.');
      }
    } else {
      return fail('unsupported', 'El Word usa una compresión que no soportamos. Vuelve a guardarlo desde Word.');
    }
    if (data.length !== declared) {
      return fail('zip_bomb', 'Este archivo comprimido declara un contenido mucho mayor del que realmente trae (posible archivo malicioso). No lo podemos abrir.');
    }
    xml = data.toString('utf8');
  } catch (e) {
    return fail('unreadable', 'No pudimos leer el Word: su contenido comprimido está dañado. Vuelve a guardarlo desde Word.');
  }
  const doc = parseXml(xml);
  xml = null;
  if (!doc) return fail('unreadable', 'No pudimos leer el Word: su contenido está dañado. Vuelve a guardarlo desde Word.');
  sampleHeap();
  const tables = [];
  const all = doc.getElementsByTagName('w:tbl');
  let index = 0;
  for (let i = 0; i < all.length; i++) {
    const tbl = all[i];
    if (insideTable(tbl)) continue;
    index++;
    const rows = elementChildren(tbl)
      .filter((tr) => tr.nodeName === 'w:tr')
      .map((tr) => elementChildren(tr).filter((tc) => tc.nodeName === 'w:tc').slice(0, opts.maxColumns).map(docxCellText));
    const nonBlank = rows.filter((r) => !isBlankRow(r)).length;
    if (nonBlank === 0) continue;
    tables.push({ table_key: 't' + index, locator: 'Tabla ' + index, rows: Math.max(0, nonBlank - 1), data: rows });
  }
  const total = tables.reduce((s, t) => s + t.rows, 0);
  if (opts.emit && total > opts.maxRows) return rowLimit(total);
  let text = '';
  let textChars = 0;
  if (tables.length === 0) {
    const ps = doc.getElementsByTagName('w:p');
    for (let i = 0; i < ps.length; i++) {
      if (insideTable(ps[i])) continue;
      const ts = ps[i].getElementsByTagName('w:t');
      let line = '';
      for (let j = 0; j < ts.length; j++) line += ts[j].textContent || '';
      textChars += line.length + 1;
      if (text.length <= opts.freeTextMaxChars) text += line + '\n';
    }
  }
  if (opts.emit) {
    for (const t of tables) await emitTable(t.table_key, t.locator, undefined, t.data);
  }
  done({
    tables: tables.map((t) => ({ table_key: t.table_key, locator: t.locator, rows: t.rows })),
    rows: total,
    text: tables.length === 0 ? text : null,
    text_chars: textChars,
  });
}

// ── XML (UBL → received documents, otherwise the repeated record) ──────────
const UBL_ROOTS = { Invoice: 'invoice', CreditNote: 'credit_note', DebitNote: 'debit_note' };
const UBL_HEADERS = ['document_type', 'number', 'cufe', 'issue_date', 'currency', 'supplier_nit', 'supplier_name', 'customer_nit', 'customer_name', 'tax_total', 'total', 'lines'];
function child(el, name) {
  if (!el) return null;
  for (const c of elementChildren(el)) if (localOf(c) === name) return c;
  return null;
}
function pathText(el, names) {
  let cur = el;
  for (const n of names) { cur = child(cur, n); if (!cur) return ''; }
  return textOf(cur);
}
function isUbl(root) {
  return /oasis:names:specification:ubl/i.test(root.namespaceURI || '');
}
function ublDocument(root) {
  if (localOf(root) !== 'AttachedDocument') return UBL_ROOTS[localOf(root)] ? root : null;
  // DIAN AttachedDocument: the invoice travels as text inside the attachment.
  const inner = pathText(root, ['Attachment', 'ExternalReference', 'Description']);
  const raw = child(child(child(root, 'Attachment'), 'ExternalReference'), 'Description');
  const xmlText = raw ? String(raw.textContent || '') : inner;
  const doc = xmlText ? parseXml(xmlText.trim()) : null;
  return doc && UBL_ROOTS[localOf(doc.documentElement)] ? doc.documentElement : null;
}
function partyValues(doc, role) {
  const party = child(child(doc, role), 'Party');
  return {
    nit: pathText(party, ['PartyTaxScheme', 'CompanyID']) || pathText(party, ['PartyIdentification', 'ID']),
    name: pathText(party, ['PartyTaxScheme', 'RegistrationName']) || pathText(party, ['PartyName', 'Name']),
  };
}
function ublRow(doc) {
  const kind = UBL_ROOTS[localOf(doc)];
  const supplier = partyValues(doc, 'AccountingSupplierParty');
  const customer = partyValues(doc, 'AccountingCustomerParty');
  const lineName = localOf(doc) + 'Line';
  const lines = elementChildren(doc).filter((c) => localOf(c) === lineName).length;
  return [
    kind,
    pathText(doc, ['ID']),
    pathText(doc, ['UUID']),
    pathText(doc, ['IssueDate']),
    pathText(doc, ['DocumentCurrencyCode']),
    supplier.nit,
    supplier.name,
    customer.nit,
    customer.name,
    pathText(doc, ['TaxTotal', 'TaxAmount']),
    pathText(doc, ['LegalMonetaryTotal', 'PayableAmount']),
    String(lines),
  ];
}

/** The (parent, name) with the most same-named element children. */
function recordSet(root) {
  let best = null;
  const stack = [{ el: root, depth: 0 }];
  while (stack.length) {
    const { el, depth } = stack.pop();
    const kids = elementChildren(el);
    const counts = new Map();
    for (const k of kids) counts.set(localOf(k), (counts.get(localOf(k)) || 0) + 1);
    for (const [name, count] of counts) {
      if (!best || count > best.count || (count === best.count && depth < best.depth)) {
        best = { parent: el, name, count, depth };
      }
    }
    if (depth < 8) for (const k of kids) stack.push({ el: k, depth: depth + 1 });
  }
  if (!best) return null;
  return { name: best.name, records: elementChildren(best.parent).filter((k) => localOf(k) === best.name) };
}

/**
 * XML bytes → text by the XML rules: a BOM decides (UTF-8, UTF-16 LE/BE);
 * otherwise the encoding of the declaration (<?xml … encoding="ISO-8859-1"?>,
 * common in exports of local ERPs, D19); without one, strict UTF-8 and, when
 * that fails, Windows-1252 (the same fallback as the CSV reader).
 */
function decodeXml(data) {
  if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) return data.toString('utf8', 3);
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data.subarray(2));
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data.subarray(2));
  const head = data.toString('latin1', 0, Math.min(data.length, 256));
  const declared = /^\s*<\?xml[^>]*?encoding\s*=\s*["']([A-Za-z0-9._-]+)["']/.exec(head);
  if (declared) {
    try {
      return new TextDecoder(declared[1].toLowerCase()).decode(data);
    } catch (e) {
      // Unknown label: fall through to the sniffing below.
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch (e) {
    return new TextDecoder('windows-1252').decode(data);
  }
}

async function xmlMode() {
  let text = decodeXml(bytes);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const doc = parseXml(text);
  text = null;
  if (!doc) return fail('unreadable', 'No pudimos leer el XML: su contenido está dañado o incompleto.');
  sampleHeap();
  const root = doc.documentElement;
  if (isUbl(root)) {
    const ubl = ublDocument(root);
    if (!ubl) return fail('unsupported', 'Este XML es un documento electrónico que Vendix aún no reconoce. Sube la factura (Invoice), nota crédito o nota débito.');
    if (opts.emit) await emitTable('ubl1', 'Documento electrónico', UBL_HEADERS, [ublRow(ubl)]);
    return done({ tables: [{ table_key: 'ubl1', locator: 'Documento electrónico', rows: 1 }], rows: 1, derived_target: 'received_documents_xml' });
  }
  const set = recordSet(root);
  if (!set || set.records.length === 0) {
    return done({ tables: [], rows: 0 });
  }
  const headers = [];
  const index = new Map();
  const col = (name) => {
    if (!index.has(name)) {
      if (headers.length >= opts.maxColumns) return -1;
      index.set(name, headers.length);
      headers.push(name);
    }
    return index.get(name);
  };
  const rows = set.records.map((rec) => {
    const row = [];
    const put = (name, value) => {
      const at = col(name);
      if (at < 0) return;
      while (row.length < at) row.push('');
      row[at] = row[at] ? row[at] + '; ' + value : value;
    };
    if (rec.attributes) for (let i = 0; i < rec.attributes.length; i++) put('@' + rec.attributes[i].name, rec.attributes[i].value);
    const kids = elementChildren(rec);
    if (kids.length === 0) put(set.name, textOf(rec));
    for (const k of kids) put(localOf(k), textOf(k));
    return row;
  });
  if (opts.emit && rows.length > opts.maxRows) return rowLimit(rows.length);
  if (opts.emit) await emitTable('x1', set.name, headers, rows);
  done({ tables: [{ table_key: 'x1', locator: set.name, rows: rows.length }], rows: rows.length });
}

const MODES = { xlsx_extract: xlsxExtract, xlsx_count: xlsxCount, fingerprint: fingerprintOnly, docx: docxMode, xml: xmlMode };
Promise.resolve()
  .then(() => MODES[workerData.mode]())
  // The parent terminates the thread once it reads 'done' or 'fail'.
  // Internal messages never reach the person: only readable errors keep theirs.
  .catch((e) => (e && e.importReason
    ? fail(e.importReason, e.message)
    : fail('unreadable', 'No pudimos leer el archivo. Verifica que no esté dañado e inténtalo otra vez.')));
`;
