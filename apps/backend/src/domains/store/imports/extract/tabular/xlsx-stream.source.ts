/**
 * The xlsx reader by parts (u5-18, §12.3 step 2), plain CommonJS that
 * `TABULAR_WORKER_SOURCE` includes: it uses the helpers of that file.
 *
 * SheetJS still reads every cell (formats, dates, rich text, shared strings),
 * but never the whole sheet: the XML of a sheet is inflated as a stream and
 * cut by rows, and SheetJS gets one small workbook per window, with only the
 * shared strings that window uses. Neither the inflated XML of a sheet nor
 * its cells are ever whole in memory.
 *
 * A sheet is read twice: the first time counts it and learns its size, merged
 * ranges and decimals (the row cap has to be known before any row goes out);
 * the second one hands its rows over.
 *
 * What is not written as every spreadsheet writes it (rows out of order or
 * without their end, a shared string that does not exist, UTF-16, a sheet kept
 * out of worksheets/) throws NOT_STREAMABLE during the first reading and is
 * read whole, as xls and ods are. The thread says so ('read_whole'): it costs
 * the memory of before.
 */
export const XLSX_STREAM_SOURCE = String.raw`
const NOT_STREAMABLE = new Error('not streamable');
/** The XML before the rows; a sheet that has not reached them by here is not a usual one. */
const MAX_HEAD_BYTES = 8 * 1024 * 1024;
/** The cells of a row without its end; a real row takes far less. */
const MAX_ROW_BYTES = 8 * 1024 * 1024;
const CELL_TAG = /<(?:\w+:)?c[ \/>]/;
const NO_BYTES = Buffer.alloc(0);
const PIECE_BYTES = 256 * 1024;

/** The bytes of a ZIP entry, inflated piece by piece. */
async function* entryStream(entry) {
  const raw = entry.getCompressedData();
  if (Number(entry.header.method) === 0) {
    for (let at = 0; at < raw.length; at += PIECE_BYTES) yield raw.subarray(at, at + PIECE_BYTES);
    return;
  }
  const inflate = require('node:zlib').createInflateRaw({ chunkSize: PIECE_BYTES });
  inflate.end(raw);
  yield* inflate;
}

/**
 * The parts of the ZIP as SheetJS takes them. Each one is inflated when it is
 * asked for, so images and pivot caches never are; «given» replaces some.
 */
function zipFilesOf(entries, given) {
  const files = {};
  for (const entry of entries) {
    if (entry.isDirectory) continue;
    let content = given(entry.entryName);
    files[entry.entryName] = {
      name: entry.entryName,
      type: 2,
      get content() { return content || (content = inflateEntry(entry)); },
    };
  }
  return files;
}

/** The workbook read with a mark in the place of the rows of each of these parts, and the files it was read from. */
function markedBook(XLSX, entries, parts) {
  const files = zipFilesOf(entries, (name) => {
    const i = parts.findIndex((e) => e.entryName === name);
    if (i >= 0) return Buffer.from('<worksheet><sheetData><row r="1"><c r="A1" t="str"><v>@@part:' + i + '</v></c></row></sheetData></worksheet>');
    return /sharedStrings\.xml$/i.test(name) ? Buffer.from('<sst></sst>') : null;
  });
  return { files, wb: XLSX.parse_zip({ files }, { type: 'buffer', dense: true, cellNF: true, cellHTML: false }) };
}

/** The part a sheet of a marked workbook comes from; undefined when it is none of them. */
function markedPart(ws, parts) {
  const first = ws && ws['!data'] && ws['!data'][0] && ws['!data'][0][0];
  const mark = /^@@part:(\d+)$/.exec(first && typeof first.v === 'string' ? first.v : '');
  return mark ? parts[Number(mark[1])] : undefined;
}

/** The workbook without the rows of its sheets, or null when it is not an xlsx. */
function openStreamed(XLSX) {
  const entries = zipEntries();
  const parts = entries.filter((e) => !e.isDirectory && SHEET_PART.test(e.entryName));
  if (!parts.length) {
    if (entries.some((e) => /(^|\/)workbook\.xml$/i.test(e.entryName))) throw NOT_STREAMABLE;
    return null;
  }
  const { files, wb } = markedBook(XLSX, entries, parts);
  const directory = wb.Directory || {};
  const book = { files, wb, strings_part: partName(directory.sst), styles_part: partName(directory.style) };
  lightenBook(book, partName((directory.workbooks || [])[0]));
  book.strings = sharedStringsOf(entries, book.strings_part);
  book.sheets = sheetsOf(XLSX, wb).map((s) => {
    const part = markedPart(s.ws, parts);
    if (!part) {
      // A chart, macro or dialog sheet: already read, and small. Any other one
      // without its mark has rows this reader does not see.
      if (s.ws && s.ws['!type']) return { ...s, ws: denseSheet(XLSX, s.ws) };
      throw NOT_STREAMABLE;
    }
    const comments = [];
    s.ws['!data'].forEach((row, r) => row.forEach((cell, c) => { if (cell && cell.c) comments.push({ r, c }); }));
    return { ...s, ws: null, part, comments };
  });
  return book;
}

/** SheetJS hands over the figures of a chart by address, whatever is asked for. */
function denseSheet(XLSX, ws) {
  if (ws['!data']) return ws;
  const data = [];
  for (const key of Object.keys(ws)) {
    if (key[0] === '!') continue;
    const { r, c } = XLSX.utils.decode_cell(key);
    (data[r] || (data[r] = []))[c] = ws[key];
  }
  return { ...ws, '!data': data };
}

const partName = (name) => String(name || '').replace(/^\//, '').toLowerCase();

/**
 * Each window opens the workbook again: what only the workbook uses (defined
 * names, properties, links to other files) is taken out once, here.
 */
function lightenBook(book, workbook_part) {
  const kept = [workbook_part, book.strings_part, book.styles_part];
  for (const name of Object.keys(book.files)) {
    const lower = name.toLowerCase();
    if (lower !== workbook_part && lower !== '[content_types].xml') continue;
    const xml = book.files[name].content.toString('latin1');
    const light = lower === workbook_part
      ? xml.replace(/<((?:\w+:)?definedNames)\b[^<>]*(?<!\/)>[^]*?<\/\1>/, '')
      : xml.replace(/<(?:\w+:)?Override\b[^<>]*>/g, (tag) => {
        const part = /\sPartName\s*=\s*["']([^"']*)["']/.exec(tag);
        return part && !kept.includes(partName(part[1])) ? '' : tag;
      });
    book.files[name] = { name, type: 2, content: Buffer.from(light, 'latin1') };
  }
}

/** The raw XML of the shared strings and where each one ends (4 bytes per string, no text built); null without them. */
function sharedStringsOf(entries, part) {
  const entry = part && entries.find((e) => e.entryName.toLowerCase() === part);
  if (!entry) return null;
  // The only part held whole: a file without the caps of the analysis may bring any size.
  if (opts.maxStringsBytes && Number(entry.header.size) > opts.maxStringsBytes) {
    throw readableError('uncompressed_too_large', opts.tooBigMessage);
  }
  const xml = inflateEntry(entry);
  const head = xml.toString('latin1', 0, 1024 * 1024);
  const open = /<((?:\w+:)?sst)\b[^<>]*>/.exec(head);
  if (!open) throw NOT_STREAMABLE;
  const start = open.index + open[0].length;
  const end = xml.indexOf('</' + open[1] + '>', start);
  if (end < 0) return null;
  const first = /<\/(?:\w+:)?(?:si|sstItem)>/.exec(head);
  if (!first && xml.length > head.length) throw NOT_STREAMABLE;
  const close = first ? first[0] : '</si>';
  const each = (use) => { for (let at = xml.indexOf(close, start); at >= 0 && at < end; at = xml.indexOf(close, at + 1)) use(at); };
  let count = 0;
  each(() => count++);
  const ends = new Uint32Array(count);
  let i = 0;
  each((at) => { ends[i++] = at; });
  return { xml, start, ends, close };
}

/** The XML of one shared string, as it is written. After the last one SheetJS sees one more, empty. */
function sharedString(strings, i) {
  if (!strings || !(i >= 0 && i <= strings.ends.length)) throw NOT_STREAMABLE;
  if (i === strings.ends.length) return strings.close;
  const from = i ? strings.ends[i - 1] + strings.close.length : strings.start;
  return strings.xml.toString('latin1', from, strings.ends[i] + strings.close.length);
}

const SHARED_CELL = /(<(?:\w+:)?c [^<>]*?\bt\s*=\s*["']?s\b["']?[^<>]*(?<!\/)>(?:(?!<\/?(?:\w+:)?c[ >\/])[^])*?<(?:\w+:)?v\b[^<>]*(?<!\/)>)([^<]*)/g;
/** The rows of a window with its own numbering of shared strings, and those strings. */
function ownStrings(strings, xml) {
  const used = new Map();
  let sst = '';
  const rows = xml.replace(SHARED_CELL, (all, before, text, at) => {
    // CDATA or a comment: the number is not all there, and SheetJS would read it.
    if (!xml.startsWith('</', at + all.length)) throw NOT_STREAMABLE;
    if (text === '') return all;
    const index = parseInt(text, 10);
    let own = used.get(index);
    if (own === undefined) {
      sst += sharedString(strings, index);
      used.set(index, own = used.size);
    }
    return before + own;
  });
  return { rows, sst: '<sst>' + sst + '</sst>' };
}

const STYLED_CELL = /(<(?:\w+:)?c(?= )[^<>]*?\ss\s*=\s*)(?:"(\d+)"|'(\d+)'|)/g;
/**
 * The same with the styles: a workbook may have tens of thousands of them, and
 * only the number format of a cell is used. SheetJS already read them all once.
 */
function ownStyles(wb, xml) {
  const styles = (wb.Styles || {}).CellXf;
  if (!Array.isArray(styles)) return { rows: xml, styles: '<styleSheet></styleSheet>' };
  const used = new Map();
  let formats = '';
  let xfs = '';
  const rows = xml.replace(STYLED_CELL, (_all, before, double, single) => {
    const given = double === undefined ? single : double;
    if (given === undefined) throw NOT_STREAMABLE;
    const xf = styles[Number(given)];
    const format = (xf && xf.numFmtId) || 0;
    let own = used.get(format);
    if (own === undefined) {
      used.set(format, own = used.size);
      const code = wb.SSF[format];
      if (format && code != null) formats += '<numFmt numFmtId="' + format + '" formatCode="' + String(code).replace(/[^\w ]/g, (ch) => '&#' + ch.charCodeAt(0) + ';') + '"/>';
      xfs += '<xf numFmtId="' + format + '"/>';
    }
    return before + '"' + own + '"';
  });
  return { rows, styles: '<styleSheet><numFmts>' + formats + '</numFmts><cellXfs>' + xfs + '</cellXfs></styleSheet>' };
}

const FORMULA = /<(?:\w+:)?f\b([^<>]*)>([^<]*)/g;
const FORMULA_ID = /\ssi\s*=\s*["'](\d+)["']/;
const EMPTY_CELL = /<((?:\w+:)?c)\b([^<>]*?)(?:\/>|>\s*(?:<(?:\w+:)?v\s*(?:\/>|><\/(?:\w+:)?v>))?\s*<\/\1>)/g;
/**
 * A formula without a saved result gives no value, but it counts for the size
 * of the sheet; an empty cell does not. Two kinds of formula are written only
 * where they start, maybe in an earlier window, so the cells they cover get
 * here a plain one of their own (its text is not used, only that there is one).
 */
function carryFormulas(XLSX, state, xml) {
  if (state.arrays.length) {
    xml = xml.replace(EMPTY_CELL, (all, name, attrs) => {
      const ref = /\sr\s*=\s*["']([A-Z]+\d+)["']/.exec(attrs);
      if (!ref || /\st\s*=/.test(attrs)) return all;
      const { r, c } = XLSX.utils.decode_cell(ref[1]);
      const covered = state.arrays.some((a) => r >= a.s.r && r <= a.e.r && c >= a.s.c && c <= a.e.c);
      return covered ? '<' + name + attrs + '><f>0</f></' + name + '>' : all;
    });
  }
  if (!/<(?:\w+:)?f\b/.test(xml)) return xml;
  for (const [, tag, text] of xml.matchAll(FORMULA)) {
    if (!text) continue;
    const id = tag.includes('t="shared"') && FORMULA_ID.exec(tag);
    if (id) state.shared.add(id[1]);
    const ref = tag.includes('t="array"') && /ref=["']([^"']*:[^"']*)["']/.exec(tag);
    if (ref) state.arrays.push(XLSX.utils.decode_range(ref[1]));
  }
  if (!state.shared.size) return xml;
  return xml.replace(/<f\b([^<>]*)\/>|<((?:\w+:)?f)\b([^<>]*t="shared"[^<>]*)><\/\2>/g, (all, alone, _tag, pair) => {
    const id = FORMULA_ID.exec(alone === undefined ? pair : alone);
    return id && state.shared.has(id[1]) ? '<f>0</f>' : all;
  });
}

/** One worksheet of the book read by SheetJS from the XML given. */
function parseSheet(XLSX, book, s, xml, sst, styles) {
  const path = s.part.entryName;
  const cut = path.lastIndexOf('/') + 1;
  const given = { [path]: xml, [path.slice(0, cut) + '_rels/' + path.slice(cut) + '.rels']: NO_BYTES };
  const files = { ...book.files };
  for (const name of Object.keys(files)) {
    // Its comments are already known, and each window would read them again.
    const lower = name.toLowerCase();
    const content = given[name] || (lower === book.strings_part ? sst : lower === book.styles_part ? styles : null);
    if (content) files[name] = { name, type: 2, content };
  }
  const wb = XLSX.parse_zip({ files }, { type: 'buffer', dense: true, cellNF: true, cellHTML: false, sheets: [s.index] });
  const ws = wb.Sheets[wb.SheetNames[s.index]];
  if (!ws) throw NOT_STREAMABLE;
  return ws;
}

/**
 * The tag SheetJS takes for the row of this piece of XML: the first one not
 * closed in itself. «<row/>» has no cells and does not count for numbering.
 */
function rowTagOf(data, from, to) {
  let end = data.indexOf(0x3e, from);
  while (end >= 0 && end < to && data[end - 1] === 0x2f) end = data.indexOf(0x3e, end + 1);
  if (end < 0 || end >= to) throw NOT_STREAMABLE;
  const at = data.lastIndexOf(0x3c, end);
  const tag = data.toString('latin1', at, end + 1);
  const name = /^<(?:\w+:)?row\b/.exec(tag);
  if (at < from || !name) throw NOT_STREAMABLE;
  const given = /\sr\s*=\s*["'](\d+)["']/.exec(tag);
  return { number: given ? Number(given[1]) : 0, name_end: at + name[0].length };
}

/**
 * The windows of a sheet, in order: {from, first, last, next, ws} with 0-based
 * rows, «next» being where the following one starts (null in the last). A window
 * closes at «windowBytes» of XML, always between two blocks of CHUNK rows
 * counted from «origin», and at «cap». Fills «sheet.frame» (what surrounds
 * the rows) and «sheet.trailing_row» once it reaches the end.
 */
async function* sheetWindows(XLSX, book, s, origin, cap) {
  if (!s.part) {
    if (s.ws) yield { from: 0, first: 0, last: 0, next: null, ws: s.ws };
    return;
  }
  const formulas = { shared: new Set(), arrays: [] };
  const blockOf = (row) => Math.floor((row - origin) / CHUNK);
  let pieces = [];
  let size = 0;
  let from = 0;
  let first = -1;
  let last = -1;
  const close = (next) => {
    const window = { from, first, last, next };
    const text = carryFormulas(XLSX, formulas, Buffer.concat(pieces).toString('latin1'));
    pieces = [];
    size = 0;
    from = next;
    first = -1;
    const strung = ownStrings(book.strings, text);
    const { rows, styles } = ownStyles(book.wb, strung.rows);
    window.ws = parseSheet(XLSX, book, s, Buffer.from('<worksheet><sheetData>' + rows + '</sheetData></worksheet>', 'latin1'), Buffer.from(strung.sst, 'latin1'), Buffer.from(styles, 'latin1'));
    formulas.arrays = formulas.arrays.filter((a) => a.e.r > window.last);
    window.ws['!data'].forEach((row, r) => { if (row.length && (r < window.from || r > window.last)) throw NOT_STREAMABLE; });
    sampleHeap();
    return window;
  };

  let head = null;
  let rowOpen = '';
  let rowEnd = '';
  let rowsEnd = '';
  let rest = NO_BYTES;
  let tail = null;
  // What is read and still without the end of its row. It is put together only
  // once that end arrives: looking for it again from the start with every
  // piece would cost the square of the size.
  let held = [];
  let seam = NO_BYTES;
  let openBytes = 0;
  const hold = (piece) => {
    held.push(piece);
    // An end may be split between two pieces.
    seam = Buffer.concat([seam, piece.subarray(-rowsEnd.length)]).subarray(1 - rowsEnd.length);
    // Rows without cells («<row/>») have no end to wait for.
    if (openBytes || CELL_TAG.test(piece.toString('latin1'))) openBytes += piece.length;
    if (openBytes > MAX_ROW_BYTES) throw NOT_STREAMABLE;
  };
  for await (const piece of entryStream(s.part)) {
    if (tail) { tail.push(piece); continue; }
    if (head !== null && held.length) {
      const fresh = Buffer.concat([seam, piece]);
      if (fresh.indexOf(rowEnd) < 0 && fresh.indexOf(rowsEnd) < 0) { hold(piece); continue; }
    }
    let data = held.length ? Buffer.concat([...held, piece]) : piece;
    held = [];
    seam = NO_BYTES;
    openBytes = 0;
    if (head === null) {
      const text = data.toString('latin1');
      const open = /<((?:\w+:)?)sheetData\b[^<>]*>/.exec(text);
      if (!open) {
        if (data.length > MAX_HEAD_BYTES) throw NOT_STREAMABLE;
        held = [data];
        continue;
      }
      const start = open.index + open[0].length;
      head = text.slice(0, start);
      rowOpen = '<' + open[1] + 'row';
      rowEnd = '</' + open[1] + 'row>';
      rowsEnd = '</' + open[1] + 'sheetData>';
      data = data.subarray(start);
      // <sheetData/>: no rows.
      if (open[0].endsWith('/>')) { tail = [data]; continue; }
    }
    const stop = data.indexOf(rowsEnd);
    const limit = stop < 0 ? data.length : stop;
    let at = 0;
    // Consecutive rows go as one piece.
    let run = 0;
    const flush = () => { if (at > run) pieces.push(data.subarray(run, at)); run = at; };
    for (let end = data.indexOf(rowEnd, at); end >= 0 && end < limit; end = data.indexOf(rowEnd, at)) {
      const to = end + rowEnd.length;
      const tag = rowTagOf(data, at, end);
      const row = (tag.number || last + 2) - 1;
      if (row < last || row < 0) throw NOT_STREAMABLE;
      // The row above has no end, or a comment names one: whoever reads it whole tells whether some cell is lost.
      const inner = data.indexOf(rowOpen, tag.name_end);
      if (inner >= 0 && inner < end) throw NOT_STREAMABLE;
      if (last >= 0 && row > last && ((size >= opts.windowBytes && blockOf(row) > blockOf(last)) || (last < cap && row >= cap))) {
        flush();
        yield close(last < cap && row >= cap ? cap : origin + blockOf(row) * CHUNK);
      }
      if (first < 0) {
        first = row;
        // SheetJS counts from the start of what it is given.
        if (!tag.number) {
          pieces.push(data.subarray(at, tag.name_end), Buffer.from(' r="' + (row + 1) + '"'));
          run = tag.name_end;
        }
      }
      size += to - at;
      last = row;
      at = to;
    }
    flush();
    rest = data.subarray(at, stop < 0 ? undefined : stop);
    if (stop >= 0) tail = [data.subarray(stop)];
    else if (rest.length) hold(rest);
  }
  // Its rows (UTF-16) or their end were not found: that is not an empty sheet.
  if (!tail) throw NOT_STREAMABLE;
  // Rows without cells after the last one still make the sheet longer.
  const closing = rest.toString('latin1').trim();
  if (/<(?:\w+:)?c[ \/>]/.test(closing)) throw NOT_STREAMABLE;
  if (closing) {
    const given = /\sr\s*=\s*["'](\d+)["']/.exec(closing.slice(closing.lastIndexOf('<')));
    s.trailing_row = given ? Number(given[1]) - 1 : last + 1;
  }
  if (!s.frame) {
    s.frame = parseSheet(XLSX, book, s, Buffer.concat([Buffer.from(head, 'latin1'), ...tail]), Buffer.from('<sst></sst>'), Buffer.from('<styleSheet></styleSheet>'));
  }
  if (pieces.length) yield close(null);
}

const NO_SIZE = () => ({ s: { r: Infinity, c: Infinity }, e: { r: -1, c: -1 } });
function widen(range, r, c) {
  range.s.r = Math.min(range.s.r, r);
  range.e.r = Math.max(range.e.r, r);
  range.s.c = Math.min(range.s.c, c);
  range.e.c = Math.max(range.e.c, c);
}

/**
 * What the first reading learns of some rows. Which columns are read is known
 * only at the end, so rows are counted by the first column with a value.
 */
function newStats() { return { size: NO_SIZE(), last_col: -1, filled: [], values: [], native: new Set(), typed: new Set() }; }
function addToStats(stats, ws, keep) {
  ws['!data'].forEach((row, r) => {
    if (!row.length || !keep(r)) return;
    widen(stats.size, r, row.findIndex(Boolean));
    widen(stats.size, r, row.length - 1);
    // Without a column cap, the ones only formatted would make every row endless.
    if (opts.whole) for (let c = row.length - 1; c > stats.last_col; c--) if (cellHasValue(row[c])) stats.last_col = c;
    let filled = false;
    let value = false;
    for (let c = 0; c < row.length; c++) {
      const cell = row[c];
      if (!cell) continue;
      if ((!filled || !value) && cellHasValue(cell)) {
        if (!filled) {
          filled = true;
          const seen = stats.filled[c] || (stats.filled[c] = { n: 0, last: -1 });
          seen.n++;
          seen.last = Math.max(seen.last, r);
        }
        if (!value && (opts.whole || cell.t !== 'e')) {
          value = true;
          stats.values[c] = (stats.values[c] || 0) + 1;
        }
      }
      noteDecimals(cell, c, stats.native, stats.typed);
    }
  });
}
/** The count of the rows with a value up to a column, and the last of them. */
function countUpTo(stats, lastCol) {
  let n = 0;
  let last = -1;
  stats.filled.forEach((seen, c) => { if (c <= lastCol) { n += seen.n; last = Math.max(last, seen.last); } });
  return { n, last, value_rows: stats.values.reduce((sum, rows, c) => (c <= lastCol ? sum + rows : sum), 0) };
}

/**
 * First reading of a sheet. The rows past the read window (cap) are looked at
 * only to tell whether they have a value, unless the sheet is wanted whole.
 */
async function surveySheet(XLSX, book, s, whole) {
  const cap = opts.sheetRows;
  const inside = newStats();
  const beyond = newStats();
  const written = NO_SIZE();
  let cut = false;
  for await (const w of sheetWindows(XLSX, book, s, 0, cap)) {
    if (opts.whole) await rest();
    addToStats(inside, w.ws, (r) => r < cap);
    addToStats(beyond, w.ws, (r) => r >= cap);
    if (w.from < cap && s.part) {
      const ref = w.ws['!ref'] && XLSX.utils.decode_range(w.ws['!ref']);
      if (ref) { widen(written, w.last, ref.s.c); widen(written, w.last, ref.e.c); }
      written.s.r = Math.min(written.s.r, w.first);
      written.e.r = Math.max(written.e.r, w.last);
    }
    const seen = countUpTo(inside, Infinity).last;
    if (!whole && (beyond.filled.length || seen >= cap - 1)) { cut = true; break; }
  }
  Object.assign(s, { inside, beyond, written, cut });
}

/** Comments and links leave a cell without a value where there is none. */
function notedCells(s, use) {
  for (const { r, c } of s.comments || []) use(r, c);
  ((s.frame && s.frame['!data']) || []).forEach((row, r) => { if (row.length) { use(r, row.findIndex(Boolean)); use(r, row.length - 1); } });
}

/** The range SheetJS would give the sheet read up to the window, widened by what it has out of it (see rangeOf). */
function rangeRead(XLSX, s) {
  if (!s.part) return rangeOf(XLSX, s.ws, s.name);
  const cap = opts.sheetRows;
  const { written, frame } = s;
  if (s.trailing_row < cap) {
    written.s.r = Math.min(written.s.r, s.trailing_row);
    written.e.r = Math.max(written.e.r, s.trailing_row);
  }
  const range = frame && frame['!ref'] ? XLSX.utils.decode_range(frame['!ref']) : { s: { ...written.s }, e: { ...written.e } };
  if (cap <= range.e.r) {
    // The size it declares goes past the window: SheetJS cuts it to the rows it read.
    s.goes_on = true;
    range.e.r = Math.min(cap - 1, Math.max(0, written.e.r));
    range.s.r = Math.min(range.s.r, range.e.r);
    range.e.c = Math.min(range.e.c, Math.max(0, written.e.c));
    range.s.c = Math.min(range.s.c, range.e.c);
  }
  const cells = (r, c) => widen(range, r, c);
  if (s.inside.size.e.r >= 0) { cells(s.inside.size.s.r, s.inside.size.s.c); cells(s.inside.size.e.r, s.inside.size.e.c); }
  notedCells(s, cells);
  if (range.e.r < range.s.r || range.e.c < range.s.c) return null;
  if (opts.whole) range.e.c = Math.max(range.s.c, s.inside.last_col);
  return capColumns(range, s.name);
}

/** First reading of the sheets of the book that «wanted» picks, each one with its range and its count. */
async function surveyBook(XLSX, book, wanted, whole) {
  book.sheets = book.sheets.filter(wanted);
  for (const s of book.sheets) await surveySheet(XLSX, book, s, whole && (s.hidden || opts.whole));
  // Once nothing can send the workbook to be read whole: a range may warn.
  for (const s of book.sheets) {
    s.range = rangeRead(XLSX, s);
    s.count = countUpTo(s.inside, s.range ? s.range.e.c : -1);
    s.truncated = s.count.last >= opts.sheetRows - 1;
    s.past = s.beyond.filled.length > 0;
  }
}

/** The same count countWorkbook and hasRowsBeyond make of the visible sheets of a workbook read whole. */
function countSurveyed(book) {
  const visible = book.sheets.filter((s) => !s.hidden);
  const tables = visible.filter((s) => s.count.n > 0).map((s) => ({ table_key: s.table_key, locator: s.name, rows: s.count.n - 1 }));
  const total = tables.reduce((sum, t) => sum + t.rows, 0);
  if (visible.some((s) => s.truncated)) return { tables, total, truncated: true };
  if (visible.some((s) => s.past)) return { tables, total: Math.max(total, opts.sheetRows), truncated: true };
  return { tables, total, truncated: false };
}

/** Second reading: the rows of «range», in the same chunks a sheet read whole gives. */
async function emitStreamed(XLSX, book, s, range, cap, value_rows, first) {
  const closing = { value_rows };
  let next = range.s.r;
  const emitTo = async (ws, to) => {
    if (to < next) return;
    // Without a size SheetJS gives no rows, not even the blank ones.
    ws['!ref'] = ws['!ref'] || 'A1';
    await emitRows(XLSX, s, ws, range, next, to, to >= range.e.r ? closing : null, next === range.s.r ? first : {});
    next = to + 1;
  };
  for await (const w of sheetWindows(XLSX, book, s, range.s.r, cap)) {
    if (w.from >= cap) break;
    await emitTo(w.ws, Math.min(w.next === null ? range.e.r : w.next - 1, range.e.r));
    if (next > range.e.r) return;
  }
  await emitTo({ '!data': [] }, range.e.r);
}

/** xlsx_extract of a streamed workbook, already surveyed. */
async function extractStreamed(XLSX, book) {
  // The whole file (opts.whole) has no row cap: nothing to count first.
  const counted = opts.whole ? { tables: [], total: 0 } : countSurveyed(book);
  if (counted.truncated || counted.total > opts.maxRows) return rowLimit(counted.total, counted.truncated);
  // A sheet without row cap (hidden, or any of a file read whole) that goes on
  // past the read window comes last, whole.
  const isLong = (s) => (s.hidden || opts.whole) && (s.goes_on || s.truncated || s.past);
  for (const s of book.sheets) {
    if (isLong(s) || s.count.n === 0) continue;
    const merges = mergesOf(s.frame || s.ws, s.range);
    const native = [...s.inside.native].filter((c) => !s.inside.typed.has(c) && c >= s.range.s.c && c <= s.range.e.c).map((c) => c - s.range.s.c);
    const first = { ...(merges.length ? { merges } : {}), ...(native.length ? { native_decimals: native } : {}) };
    await emitStreamed(XLSX, book, s, s.range, opts.sheetRows, s.count.value_rows, first);
  }
  for (const s of book.sheets.filter(isLong)) {
    const lastCol = opts.maxColumns - 1;
    const [inside, beyond] = [countUpTo(s.inside, lastCol), countUpTo(s.beyond, lastCol)];
    const last = Math.max(inside.last, beyond.last);
    if (last >= SHEET_MAX_ROWS) return rowLimit(SHEET_MAX_ROWS, true);
    if (last < 0) continue;
    const range = { s: { r: 0, c: firstColumnOf(s, s.range) }, e: { r: last, c: Math.max(s.inside.size.e.c, s.beyond.size.e.c) } };
    // Nothing that is only past the read window stays out.
    s.beyond.filled.forEach((_seen, c) => { range.s.c = Math.min(range.s.c, c); });
    if (opts.whole) range.e.c = Math.max(range.s.c, s.inside.last_col, s.beyond.last_col);
    else notedCells(s, (_r, c) => { range.e.c = Math.max(range.e.c, c); });
    range.e.c = Math.min(range.e.c, lastCol);
    if (s.beyond.size.e.c >= opts.maxColumns) capColumns({ s: { r: 0, c: 0 }, e: { ...s.beyond.size.e } }, s.name);
    const merges = mergesOf(s.frame || s.ws, { s: { r: 0, c: range.s.c }, e: { r: SHEET_MAX_ROWS - 1, c: lastCol } });
    await emitStreamed(XLSX, book, s, range, Infinity, inside.value_rows + beyond.value_rows, merges.length ? { merges } : {});
  }
  done({ tables: counted.tables, rows: counted.total });
}

/** The workbook streamed and surveyed; null when it has to be read whole. */
async function readStreamed(XLSX, wanted, whole) {
  if (!opts.windowBytes || !isZip()) return null;
  try {
    const book = openStreamed(XLSX);
    if (book) parentPort.postMessage({ type: 'by_parts' });
    if (book) await surveyBook(XLSX, book, wanted, whole);
    return book;
  } catch (e) {
    // The reader of whole workbooks says what is wrong with it, if anything is.
    if (e && e.importReason) throw e;
    // Read whole it takes several times its size: past the cap of the analysis nobody does.
    if (opts.maxWholeBytes && zipEntries().reduce((sum, entry) => sum + (Number(entry.header.size) || 0), 0) > opts.maxWholeBytes) {
      throw readableError('uncompressed_too_large', opts.tooBigMessage);
    }
    // Only the kind of error: its text may carry data of the person.
    parentPort.postMessage({ type: 'read_whole', reason: e === NOT_STREAMABLE ? 'unusual_format' : String((e && e.name) || 'error') });
    return null;
  }
}
`;
