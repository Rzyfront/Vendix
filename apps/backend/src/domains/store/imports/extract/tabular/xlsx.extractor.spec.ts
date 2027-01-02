import { inferDateOrder, parseDateCell } from '../../normalize/value-parsers';
import { IMPORT_LIMITS } from '../../contracts/import-decisions';
import type { RawTableChunk } from '../../contracts/imports-contract';
import { ImportParseSemaphore } from './parse-semaphore';
import * as AdmZip from 'adm-zip';
import * as XLSX from 'xlsx';
import {
  IMPORT_ANALYZE_LOCK_DURATION_MS,
  IMPORT_ZIP_MAX_ENTRIES,
  ImportExtractError,
  ImportRowLimitError,
} from './tabular-limits';
import type { TabularExtractWarning } from './tabular-extract.types';
import { TabularWorkerOutcome, runTabularWorker, runTabularWorkerToEnd, threadBytes } from './tabular-worker';
import { XlsxWorkerExtractor } from './xlsx.extractor';
import {
  buildHandZip,
  buildWideXlsx,
  buildXlsx,
  collect,
  rowsOf,
} from './tabular.fixtures-spec';

const ctx = { store_id: 1, locale: 'es-CO' };
const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function input(buffer: Buffer, file_name = 'productos.xlsx') {
  return {
    source_id: 1,
    file_name,
    mime: XLSX_MIME,
    format: 'sheet' as const,
    size_bytes: buffer.length,
    buffer,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('XlsxWorkerExtractor (u1-04, §3.2, §12.2)', () => {
  jest.setTimeout(180_000);

  it('handles workbooks of the sheet class only', () => {
    const extractor = new XlsxWorkerExtractor();
    expect(extractor.canHandle(input(Buffer.alloc(1)))).toBe(true);
    expect(
      extractor.canHandle({ ...input(Buffer.alloc(1), 'datos.ods'), mime: '' }),
    ).toBe(true);
    expect(
      extractor.canHandle({ ...input(Buffer.alloc(1), 'a.csv'), mime: 'text/csv' }),
    ).toBe(false);
    expect(
      extractor.canHandle({ ...input(Buffer.alloc(1)), format: 'pdf' }),
    ).toBe(false);
  });

  it('50.000 × 40: chunks of ≤ 1.000 rows, worker heap under its cap, job event loop never blocked', async () => {
    const { buffer, xmlBytes } = buildWideXlsx(50_000, 40);
    // The wide fixture fits the uncompressed cap (§12.1, calibrated by u5-15).
    expect(xmlBytes).toBeLessThan(IMPORT_LIMITS.xlsxMaxUncompressedBytes);

    let outcome: TabularWorkerOutcome | null = null;
    const extractor = new XlsxWorkerExtractor(
      {},
      {
        semaphore: new ImportParseSemaphore(1),
        onOutcome: (o) => (outcome = o),
      },
    );

    // Event-loop lag of the job's thread while the worker parses.
    let maxLag = 0;
    let last = Date.now();
    const probe = setInterval(() => {
      const now = Date.now();
      maxLag = Math.max(maxLag, now - last - 20);
      last = now;
    }, 20);

    let rows = 0;
    let chunks = 0;
    let biggest = 0;
    let first: RawTableChunk | null = null;
    let lastChunk: RawTableChunk | null = null;
    try {
      for await (const chunk of extractor.extract(input(buffer), ctx)) {
        chunks++;
        rows += chunk.rows.length;
        biggest = Math.max(biggest, chunk.rows.length);
        first ??= chunk;
        lastChunk = chunk;
        // Staging write simulated (the slow-consumer proof is the next spec).
        if (chunks % 10 === 0) await sleep(1);
      }
    } finally {
      clearInterval(probe);
    }

    expect(rows).toBe(50_001); // header + 50.000
    expect(biggest).toBeLessThanOrEqual(1_000);
    expect(chunks).toBe(51);
    expect(first!.table_key).toBe('s1');
    expect(first!.locator).toBe('Datos1');
    expect(first!.first_row_number).toBe(1);
    expect(first!.rows[0]).toHaveLength(40);
    expect(first!.rows[1].slice(0, 3)).toEqual(['S1-0', '8', '9']);
    expect(lastChunk!.done).toBe(true);
    expect(lastChunk!.first_row_number).toBe(50_001);

    expect(outcome).not.toBeNull();
    const peakMb = outcome!.peak_heap_bytes / 1024 / 1024;
    expect(peakMb).toBeGreaterThan(0);
    expect(peakMb).toBeLessThan(IMPORT_LIMITS.xlsxWorkerHeapMb);
    // Backpressure: the thread never got ahead of the consumer.
    expect(outcome!.max_buffered_chunks).toBe(1);
    // The job's lock is renewed by its event loop: it was never blocked for
    // anything close to the lock (a stalled job needs lockDuration).
    expect(maxLag).toBeLessThan(1_000);
    expect(IMPORT_ANALYZE_LOCK_DURATION_MS).toBeGreaterThan(
      IMPORT_LIMITS.xlsxParseTimeoutMs,
    );
  });

  it('backpressure: with a slow consumer the thread never posts a chunk before the ack', async () => {
    // 12 chunks; the consumer takes 40 ms per chunk, far more than the thread
    // needs to build the next one. Without the ack wait every chunk would
    // pile up in the job's thread while the consumer sleeps.
    const { buffer } = buildWideXlsx(12_000, 5);
    let outcome: TabularWorkerOutcome | null = null;
    let chunks = 0;
    for await (const _chunk of runTabularWorker(
      {
        mode: 'xlsx_extract',
        bytes: buffer,
        options: { sheetRows: 20_000, maxRows: 50_000 },
        semaphore: new ImportParseSemaphore(1),
      },
      (o) => (outcome = o),
    )) {
      chunks++;
      await sleep(40);
    }
    expect(chunks).toBeGreaterThanOrEqual(12);
    expect(outcome).not.toBeNull();
    expect(outcome!.max_buffered_chunks).toBe(1);
  });

  it('a view over a bigger buffer reaches the thread as its exact bytes only', async () => {
    const book = buildXlsx({ Hoja1: [['sku'], ['A-1']] });
    // Like a stored ZIP entry: a slice of a much bigger buffer.
    const whole = Buffer.concat([Buffer.alloc(4 * 1024 * 1024), book, Buffer.alloc(1024)]);
    const view = whole.subarray(4 * 1024 * 1024, 4 * 1024 * 1024 + book.length);
    expect(view.buffer.byteLength).toBeGreaterThan(4 * 1024 * 1024);
    const copy = threadBytes(view);
    expect(copy.buffer.byteLength).toBe(book.length);
    expect(Buffer.from(copy).equals(book)).toBe(true);
    // The caller's buffer is not detached by the transfer and still parses.
    const chunks = await collect(new XlsxWorkerExtractor().extract(input(view), ctx));
    expect(rowsOf(chunks)).toEqual([['sku'], ['A-1']]);
    expect(view.equals(book)).toBe(true);
  });

  it('two xlsx at once: the second waits for the first (one parse per process)', async () => {
    const semaphore = new ImportParseSemaphore(1);
    const extractor = new XlsxWorkerExtractor({}, { semaphore });
    const a = buildXlsx({ A: [['sku'], ['A-1'], ['A-2']] });
    const b = buildXlsx({ B: [['sku'], ['B-1']] });

    const first = extractor.extract(input(a), ctx)[Symbol.asyncIterator]();
    const firstChunk = await first.next();
    expect(firstChunk.value.rows).toEqual([['sku'], ['A-1'], ['A-2']]);
    expect(semaphore.stats()).toEqual({ active: 1, waiting: 0 });

    let secondStarted = false;
    const second = collect(extractor.extract(input(b), ctx)).then((c) => {
      secondStarted = true;
      return c;
    });
    await sleep(300);
    expect(semaphore.stats()).toEqual({ active: 1, waiting: 1 });
    expect(secondStarted).toBe(false);

    await first.next(); // finishes the first parse
    const chunks = await second;
    expect(rowsOf(chunks)).toEqual([['sku'], ['B-1']]);
    expect(semaphore.stats()).toEqual({ active: 0, waiting: 0 });
  });

  it('rejects an xlsx above IMPORT_XLSX_MAX_UNCOMPRESSED_BYTES before parsing', async () => {
    const semaphore = new ImportParseSemaphore(1);
    const extractor = new XlsxWorkerExtractor({}, { semaphore });
    const bomb = buildHandZip([
      { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
      { name: 'xl/workbook.xml', data: Buffer.from('<workbook/>') },
      {
        name: 'xl/worksheets/sheet1.xml',
        data: Buffer.from('<worksheet/>'),
        declaredSize: 433 * 1024 * 1024,
      },
    ]);
    const acquire = jest.spyOn(semaphore, 'acquire');
    const error = await collect(extractor.extract(input(bomb), ctx)).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ImportExtractError);
    expect((error as ImportExtractError).reason).toBe('uncompressed_too_large');
    expect((error as ImportExtractError).code).toBe('file_unreadable');
    expect((error as Error).message).toBe(
      'El archivo ocupa 434 MB al abrirlo y el máximo son 128 MB. Divídelo en archivos más pequeños o guarda solo las hojas que necesitas.',
    );
    // No parse thread was ever requested.
    expect(acquire).not.toHaveBeenCalled();
  });

  it('a lying header inside an xlsx (5 MB part declared as 1 KB) is a ZIP bomb, refused before SheetJS', async () => {
    const bomb = buildHandZip([
      { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
      { name: 'xl/workbook.xml', data: Buffer.from('<workbook/>') },
      {
        name: 'xl/worksheets/sheet1.xml',
        data: Buffer.alloc(5 * 1024 * 1024, 0x41),
        declaredSize: 1024,
      },
    ]);
    const error = await collect(new XlsxWorkerExtractor().extract(input(bomb), ctx)).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ImportExtractError);
    expect((error as ImportExtractError).reason).toBe('zip_bomb');
    expect((error as Error).message).toContain('posible archivo malicioso');
  });

  it('a <dimension> inflated by formatted empty cells (30 rows, 200.000 declared) reads its 30 rows', async () => {
    const { buffer } = buildWideXlsx(30, 2, 1, { dimensionRows: 200_000 });
    const chunks = await collect(new XlsxWorkerExtractor().extract(input(buffer), ctx));
    expect(rowsOf(chunks)).toHaveLength(31);
  });

  it('a sheet with more rows than the cap reports its real count', async () => {
    const { buffer } = buildWideXlsx(500, 2);
    const error = await collect(
      new XlsxWorkerExtractor().extract(input(buffer), { ...ctx, maxRows: 100 }),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImportRowLimitError);
    expect((error as ImportRowLimitError).atLeast).toBe(false);
    expect((error as Error).message).toBe('Tu archivo tiene 500 filas y podemos leer hasta 100. Divide el archivo y súbelo por partes');
  });

  it('data reaching row 60.000 through blank rows extracts like it was counted (no false row limit)', async () => {
    const ws = XLSX.utils.aoa_to_sheet([['sku'], ['A-1']]);
    XLSX.utils.sheet_add_aoa(ws, [['A-2']], { origin: 'A60000' });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Hoja1');
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const chunks = await collect(new XlsxWorkerExtractor().extract(input(buffer), ctx));
    const filled = chunks.flatMap((c) =>
      c.rows
        .map((row, i) => ({ row, n: c.first_row_number + i }))
        .filter(({ row }) => row.length > 0),
    );
    expect(filled).toEqual([
      { row: ['sku'], n: 1 },
      { row: ['A-1'], n: 2 },
      { row: ['A-2'], n: 60_000 },
    ]);
  });

  it('an xlsx whose ZIP declares more than 500 entries is refused before parsing', async () => {
    const semaphore = new ImportParseSemaphore(1);
    const extractor = new XlsxWorkerExtractor({}, { semaphore });
    const parts = [
      { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
      { name: 'xl/workbook.xml', data: Buffer.from('<workbook/>') },
      ...Array.from({ length: IMPORT_ZIP_MAX_ENTRIES }, (_, i) => ({
        name: `xl/media/vacio${i}.bin`,
        data: Buffer.alloc(0),
      })),
    ];
    const acquire = jest.spyOn(semaphore, 'acquire');
    const error = await collect(extractor.extract(input(buildHandZip(parts)), ctx)).catch(
      (e: unknown) => e,
    );
    expect((error as ImportExtractError).reason).toBe('too_many_entries');
    expect((error as Error).message).toContain('trae demasiados archivos (502; el máximo son 500)');
    expect(acquire).not.toHaveBeenCalled();
  });

  it('rejects a workbook with more than 20 sheets before parsing', async () => {
    const { buffer } = buildWideXlsx(1, 2, 21);
    const error = await collect(
      new XlsxWorkerExtractor().extract(input(buffer), ctx),
    ).catch((e: unknown) => e);
    expect((error as ImportExtractError).reason).toBe('too_many_sheets');
    expect((error as Error).message).toContain('tiene 21 hojas y el máximo son 20');
  });

  it('applies the sheet cap to ods and xls too (no per-sheet ZIP entries to pre-check)', async () => {
    const sheets = Object.fromEntries(
      Array.from({ length: 21 }, (_, i) => [`Hoja${i + 1}`, [['a'], ['1']]]),
    );
    for (const [bookType, name] of [
      ['ods', 'alegra.ods'],
      ['biff8', 'siigo.xls'],
    ] as const) {
      const error = await collect(
        new XlsxWorkerExtractor().extract(input(buildXlsx(sheets, bookType), name), ctx),
      ).catch((e: unknown) => e);
      expect((error as ImportExtractError).reason).toBe('too_many_sheets');
      expect((error as Error).message).toContain('tiene 21 hojas y el máximo son 20');
    }
  });

  it('kills a parse past its time budget, but staging time does not count', async () => {
    const { buffer } = buildWideXlsx(20_000, 20);
    const tooSlow = await collect(
      runTabularWorker({
        mode: 'xlsx_extract',
        bytes: buffer,
        timeoutMs: 5,
        semaphore: new ImportParseSemaphore(1),
        options: { sheetRows: 30_000, maxRows: 50_000 },
      }),
    ).catch((e: unknown) => e);
    expect((tooSlow as ImportExtractError).reason).toBe('parse_timeout');

    const small = buildXlsx({ H: [['a'], ['1'], ['2']] });
    const chunks: RawTableChunk[] = [];
    for await (const chunk of runTabularWorker({
      mode: 'xlsx_extract',
      bytes: small,
      timeoutMs: 1_500,
      semaphore: new ImportParseSemaphore(1),
      options: { sheetRows: 200, maxRows: 50_000 },
    })) {
      chunks.push(chunk);
      await sleep(2_000); // slower than the whole budget
    }
    expect(rowsOf(chunks)).toEqual([['a'], ['1'], ['2']]);
  });

  it('turns a heap overflow of the thread into a readable error', async () => {
    // 2M dense cells: far beyond 16 MB on any platform (20.000 × 20 fit on
    // Linux under aggressive GC, so the overflow was not deterministic).
    // Both caps sit above the fixture: with `sheetRows` below its rows the
    // read is cut and, where the cut part fits the heap (Linux CI), the parse
    // ends in ImportRowLimitError instead of the overflow under test.
    const { buffer } = buildWideXlsx(50_000, 40);
    const error = await collect(
      runTabularWorker({
        mode: 'xlsx_extract',
        bytes: buffer,
        heapMb: 16,
        semaphore: new ImportParseSemaphore(1),
        // Read whole, as xls and ods are: by parts it needs far less (u5-18).
        options: { sheetRows: 60_000, maxRows: 100_000, windowBytes: 0 },
      }),
    ).catch((e: unknown) => e);
    expect((error as ImportExtractError).reason).toBe('parse_out_of_memory');
    expect((error as Error).message).toContain('demasiado grande para leerlo');
  });

  it('marks hidden sheets, cuts columns past 200 and keeps blank rows as []', async () => {
    const wide = [Array.from({ length: 205 }, (_, c) => `c${c}`), Array(205).fill('x')];
    const XLSX = jest.requireActual<typeof import('xlsx')>('xlsx');
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([['sku', 'precio'], ['A', '1'], [], ['B', '2']]),
      'Visible',
    );
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['secreto']]), 'Oculta');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(wide), 'Ancha');
    wb.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: 1 }, { Hidden: 0 }] };
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;

    const warnings: TabularExtractWarning[] = [];
    const chunks = await collect(
      new XlsxWorkerExtractor().extract(input(buffer), {
        ...ctx,
        onWarning: (w) => warnings.push(w),
      }),
    );
    expect(chunks.map((c) => [c.table_key, c.hidden])).toEqual([['s1', undefined], ['s2', true], ['s3', undefined]]);
    expect(rowsOf(chunks, 's1')).toEqual([['sku', 'precio'], ['A', '1'], [], ['B', '2']]);
    expect(rowsOf(chunks, 's3')[0]).toHaveLength(200);
    expect(warnings.map((w) => w.code)).toEqual(['columns_truncated']);
  });

  /** A workbook whose sheets named «Oculta…» are hidden. */
  const withHidden = (sheets: Record<string, unknown[][]>, tune?: (sheet: XLSX.WorkSheet, name: string) => void) => {
    const wb = XLSX.utils.book_new();
    for (const [name, rows] of Object.entries(sheets)) {
      const sheet = XLSX.utils.aoa_to_sheet(rows);
      tune?.(sheet, name);
      XLSX.utils.book_append_sheet(wb, sheet, name);
    }
    wb.Workbook = { Sheets: Object.keys(sheets).map((name) => ({ Hidden: name.startsWith('Oculta') ? 1 : 0 })) };
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  };

  it('counts apart the rows with a value of each sheet, only in its last chunk; an #N/A alone has none (u6-21a)', async () => {
    const buffer = withHidden(
      {
        // Header, 1.200 rows, a blank one inside and a formula that failed.
        Datos: [['sku', 'precio'], ...Array.from({ length: 1_200 }, (_, i) => (i === 5 ? [] : [`A${i}`, i])), ['x', 'y']],
        Oculta: [['a'], ['b'], [], ['c']],
      },
      (sheet, name) => {
        if (name !== 'Datos') return;
        delete sheet.B1202;
        sheet.A1202 = { t: 'e', v: 42, w: '#N/A' };
      },
    );
    const chunks = await collect(new XlsxWorkerExtractor().extract(input(buffer), ctx));
    expect(chunks.map((c) => [c.table_key, c.done, c.value_rows])).toEqual([
      ['s1', false, undefined],
      ['s1', true, 1_200],
      ['s2', true, 3],
    ]);
    expect(rowsOf(chunks, 's1').at(-1)).toEqual([]);
  });

  it.each(['xlsx', 'biff8'] as const)('QUI-1471 · an error of the sheet next to other values comes as it says it (%s)', async (bookType) => {
    const wb = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([['sku', 'costo', 'cantidad'], ['A', 0, 10], ['B', 3000, 0], [0, 0, 0]]);
    const failed = (v: number, w: string) => ({ t: 'e' as const, v, w });
    Object.assign(sheet, { B2: failed(42, '#N/A'), C3: failed(7, '#DIV/0!'), A4: failed(42, '#N/A'), B4: failed(42, '#N/A'), C4: failed(42, '#N/A') });
    XLSX.utils.book_append_sheet(wb, sheet, 'Datos');
    const chunks = await collect(new XlsxWorkerExtractor().extract(input(XLSX.write(wb, { type: 'buffer', bookType }) as Buffer), ctx));
    expect(rowsOf(chunks).slice(0, 3)).toEqual([['sku', 'costo', 'cantidad'], ['A', '#N/A', '10'], ['B', '3000', '#DIV/0!']]);
    // A formula dragged past the data is no row.
    expect(rowsOf(chunks)[3] ?? []).toEqual([]);
    expect(chunks.at(-1)!.value_rows).toBe(3);
  });

  it('a hidden sheet does not count for the row cap, and it can be left out (u6-21a)', async () => {
    const small = withHidden({ Datos: [['sku'], ['A'], ['B']], Oculta: Array.from({ length: 30 }, (_, i) => [`x${i}`]) });
    const chunks = await collect(new XlsxWorkerExtractor().extract(input(small), { ...ctx, maxRows: 2 }));
    expect(rowsOf(chunks, 's2')).toHaveLength(30);
    const visible = await collect(new XlsxWorkerExtractor().extract(input(small), { ...ctx, maxRows: 2, skipHidden: true }));
    expect(visible.map((c) => c.table_key)).toEqual(['s1']);
  });

  it('a sheet that declares less than it has is read and counted whole (u6-21a)', async () => {
    const zip = new AdmZip(withHidden({ Datos: [['sku', 'precio'], ['A', 1], ['B', 2], ['C', 3]] }));
    const part = 'xl/worksheets/sheet1.xml';
    zip.updateFile(part, Buffer.from(zip.readAsText(part).replace(/<dimension[^>]*>/, '<dimension ref="A1:A2"/>')));
    const chunks = await collect(new XlsxWorkerExtractor().extract(input(zip.toBuffer()), ctx));
    expect(rowsOf(chunks)).toEqual([['sku', 'precio'], ['A', '1'], ['B', '2'], ['C', '3']]);
    expect(chunks.at(-1)!.value_rows).toBe(4);
  });

  describe('a visible sheet that goes on past the read window after a blank row (u6-21)', () => {
    const WINDOW = 10;
    /** `rows` of one visible sheet; a `null` row is there with its format and no value. */
    const bookOf = (rows: ((string | number)[] | null)[]) => {
      const sheet = XLSX.utils.aoa_to_sheet(rows.map((r) => r ?? []));
      rows.forEach((r, i) => {
        if (!r) sheet[`A${i + 1}`] = { t: 'z', s: { numFmt: '0.00' } } as never;
      });
      sheet['!ref'] = `A1:B${rows.length}`;
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, sheet, 'Datos');
      return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', cellStyles: true, sheetStubs: true } as never) as Buffer;
    };
    const job = (bytes: Buffer) => ({ bytes, semaphore: new ImportParseSemaphore(1), options: { sheetRows: WINDOW, maxRows: 100 } });
    const read = (bytes: Buffer) => collect(runTabularWorker({ mode: 'xlsx_extract', ...job(bytes) }));
    const count = async (bytes: Buffer) => (await runTabularWorkerToEnd({ mode: 'xlsx_count', ...job(bytes) })).payload;
    const data = (n: number) => Array.from({ length: n }, (_, i) => [`A${i}`, i]);
    // Row 10, the last of the window, is blank; row 11 has a value.
    const CUT = [['sku', 'precio'], ...data(8), null, ['tarde', 1]];
    const BLANK = [['sku', 'precio'], ...data(8), ...Array.from({ length: 30 }, () => null)];

    it.each([
      ['right after', CUT],
      ['far below, with several blank rows on the edge', [['sku', 'precio'], ...data(5), ...Array.from({ length: 40 }, () => null), ['tarde', 1]]],
    ])('has data %s: row cap, reading it and counting it', async (_where, rows) => {
      const bytes = bookOf(rows);
      const error = await read(bytes).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ImportRowLimitError);
      expect((error as ImportRowLimitError).atLeast).toBe(true);
      expect(await count(bytes)).toMatchObject({ truncated: true });
    });

    it('with a declared size that is not true it is found too', async () => {
      const zip = new AdmZip(bookOf(CUT));
      const part = 'xl/worksheets/sheet1.xml';
      zip.updateFile(part, Buffer.from(zip.readAsText(part).replace(/<dimension[^>]*>/, '<dimension ref="A1:B2"/>')));
      await expect(read(zip.toBuffer())).rejects.toBeInstanceOf(ImportRowLimitError);
    });

    it('with page breaks after the rows and a declared size that is not true it is found too', async () => {
      // The blank rows are not written: only the number of the last row tells it goes on.
      const zip = new AdmZip(bookOf([['sku', 'precio'], ...data(5), ...Array.from({ length: 40 }, () => []), ['tarde', 1]]));
      const part = 'xl/worksheets/sheet1.xml';
      const xml = zip.readAsText(part).replace(/<dimension[^>]*>/, '<dimension ref="A1:B2"/>');
      zip.updateFile(part, Buffer.from(xml.replace('</sheetData>', '</sheetData><rowBreaks count="1" manualBreakCount="1"><brk id="4" max="16383" man="1"/></rowBreaks>')));
      await expect(read(zip.toBuffer())).rejects.toBeInstanceOf(ImportRowLimitError);
    });

    it('next to a long hidden sheet: the short visible ones are read whole, and a cut one is found', async () => {
      const short = [['sku', 'precio'], ...data(3)];
      const book = (last: (string | number)[][]) =>
        buildXlsx({ Costos: [['c'], ...data(40)], Uno: short, Dos: short, Tres: last } as never);
      const hide = (bytes: Buffer) => {
        const wb = XLSX.read(bytes);
        wb.Workbook = { Sheets: wb.SheetNames.map((_, i) => ({ Hidden: i === 0 ? 1 : 0 })) } as never;
        return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
      };
      const chunks = await read(hide(book(short)));
      const visible = chunks.filter((c) => !c.hidden).map((c) => [c.locator, c.rows.length]);
      expect(visible).toEqual([['Uno', 4], ['Dos', 4], ['Tres', 4]]);
      const cut = [['sku', 'precio'], ...data(5), ...Array.from({ length: 20 }, () => []), ['tarde', 1]];
      const error = await read(hide(book(cut))).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ImportRowLimitError);
      expect(await count(hide(book(cut)))).toMatchObject({ truncated: true });
    });

    it('has only blank rows with format: it is read', async () => {
      const bytes = bookOf(BLANK);
      expect(rowsOf(await read(bytes)).filter((r) => r.some(Boolean))).toHaveLength(9);
      expect(await count(bytes)).toMatchObject({ truncated: false, rows: 8 });
    });
  });

  describe('a hidden sheet longer than the read window (u6-21a)', () => {
    // Header, 25 rows (three blank ones) and a value far below: rows 1–26 and 40.
    const LONG = [
      ['', 'Código', 'Costo'],
      ...Array.from({ length: 25 }, (_, i) => ([9, 10, 11].includes(i) ? [] : ['', `C${i}`, i])),
      ...Array.from({ length: 13 }, () => []),
      ['', 'último', 7],
    ];
    const read = (bytes: Buffer, options: Record<string, unknown> = {}) =>
      collect(
        runTabularWorker({
          mode: 'xlsx_extract',
          bytes,
          semaphore: new ImportParseSemaphore(1),
          options: { sheetRows: 10, maxRows: 100, ...options },
        }),
      );
    const book = (bookType: 'xlsx' | 'xlml' = 'xlsx') => {
      const wb = XLSX.read(withHidden({ Datos: [['sku'], ['A'], ['B']], Oculta: LONG, Final: [['nit'], ['1']] }, (sheet, name) => {
        if (name === 'Oculta') sheet['!merges'] = [XLSX.utils.decode_range('B25:B26')];
      }));
      return XLSX.write(wb, { type: 'buffer', bookType }) as Buffer;
    };
    /** The same book with the XML of its hidden sheet written another way. */
    const rewritten = (change: (xml: string) => string) => {
      const zip = new AdmZip(book());
      const part = 'xl/worksheets/sheet2.xml';
      zip.updateFile(part, Buffer.from(change(zip.readAsText(part))));
      return zip.toBuffer();
    };

    it.each([
      ['xlsx', () => book()],
      ['with rows that do not say their number', () => rewritten((xml) => xml.replace(/<row r="(\d+)"/g, (all, n) => (Number(n) <= 26 && n !== '14' ? '<row' : all)))],
      ['with a declared size that is not true', () => rewritten((xml) => xml.replace(/<dimension[^>]*>/, '<dimension ref="A1:B2"/>'))],
      ['with a prefix in its XML', () => rewritten((xml) => xml.replace(/<(\/?)(sheetData|row|c|v|is|t)\b/g, '<$1x:$2'))],
      ['Excel 2003 XML', () => book('xlml')],
    ])('%s: it comes last and whole, with its numbers and its count; the visible ones are read', async (_name, make) => {
      const bytes = make();
      const chunks = await read(bytes);
      expect([...new Set(chunks.map((c) => c.table_key))]).toEqual(['s1', 's3', 's2']);
      expect(rowsOf(chunks, 's1')).toEqual([['sku'], ['A'], ['B']]);
      const hidden = chunks.filter((c) => c.table_key === 's2');
      expect(hidden.every((c) => c.hidden)).toBe(true);
      expect(hidden.map((c) => c.done)).toEqual([...hidden.slice(1).map(() => false), true]);
      // Header + 22 rows + the last one.
      expect(hidden.at(-1)!.value_rows).toBe(24);
      const rows = rowsOf(chunks, 's2').map((r) => r.map(String));
      expect(rows).toHaveLength(40);
      expect(rows.flatMap((r, i) => (r.length ? [] : [i + 1]))).toEqual([11, 12, 13, ...Array.from({ length: 13 }, (_, i) => i + 27)]);
      expect(rows[0]).toEqual(['', 'Código', 'Costo']);
      expect(rows[25]).toEqual(['', expect.any(String), '24']);
      expect(rows[39]).toEqual(['', 'último', '7']);
      let next = 1;
      for (const chunk of hidden) {
        expect(chunk.first_row_number).toBe(next);
        next += chunk.rows.length;
      }
      // Left out when it was already counted.
      expect((await read(bytes, { skipHidden: true })).map((c) => c.table_key)).toEqual(['s1', 's3']);
    });

    it('1.048.576 rows with text in three columns fit in the heap of the thread', async () => {
      const N = 1_048_576;
      const small = XLSX.read(withHidden({ Datos: [['sku'], ['A']], Oculta: [['Código', 'Costo', 'Nota'], ['x', 'y', 'z']] }));
      const zip = new AdmZip(XLSX.write(small, { type: 'buffer', bookType: 'xlsx', bookSST: true }) as Buffer);
      const part = 'xl/worksheets/sheet2.xml';
      const cells = Array.from({ length: N }, (_, i) => {
        const r = i + 1;
        return `<row r="${r}"><c r="A${r}" t="s"><v>0</v></c><c r="B${r}" t="s"><v>1</v></c><c r="C${r}" t="s"><v>1</v></c></row>`;
      }).join('');
      zip.updateFile(part, Buffer.from(zip.readAsText(part).replace(/<sheetData>.*<\/sheetData>/s, `<sheetData>${cells}</sheetData>`)));
      let rows = 0;
      let counted: number | undefined;
      let outcome: TabularWorkerOutcome | null = null;
      const extractor = new XlsxWorkerExtractor({}, { semaphore: new ImportParseSemaphore(1), onOutcome: (o) => (outcome = o) });
      for await (const chunk of extractor.extract(input(zip.toBuffer()), ctx)) {
        if (!chunk.hidden) continue;
        rows += chunk.rows.length;
        counted = chunk.value_rows;
      }
      expect([rows, counted]).toEqual([N, N]);
      expect(outcome!.peak_heap_bytes).toBeLessThan(IMPORT_LIMITS.xlsxWorkerHeapMb * 1024 * 1024 * 0.75);
    });
  });

  it.each(['xlsx', 'xls'] as const)('%s: long numbers keep every digit, and the formats of a cell stay as they are seen', async (type) => {
    const buffer = buildXlsx(
      {
        Hoja1: [
          ['barras', 'sku', 'valor', 'ceros', 'peso', 'fecha', 'cientifico', 'corto'],
          [7701234567890, 12345678901234, 123456789.12, 42, 0.125, 46085, 7701234567891, 0.1 + 0.2],
          [-770123456789, 'SKU-7.70123E+12', 0.00000012, 7, 1.25, 46360, 1500, 12.5],
        ],
      },
      type,
      { formats: { D2: '00000', D3: '00000', E2: '0.000', E3: '0.000', F2: 'm/d/yy', F3: 'm/d/yy', G2: '0.00E+00', G3: '0.00E+00' } },
    );
    const chunks = await collect(new XlsxWorkerExtractor().extract(input(buffer, `lista.${type}`), ctx));
    expect(rowsOf(chunks).slice(1)).toEqual([
      ['7701234567890', '12345678901234', '123456789.12', '00042', '0.125', '2026-03-04', '7701234567891', '0.3'],
      ['-770123456789', 'SKU-7.70123E+12', '0.00000012', '00007', '1.250', '2026-12-04', '1500', '12.5'],
    ]);
    expect(chunks[0].native_decimals).toEqual([4]);
  });

  it.each(['xlsx', 'xls'] as const)('QUI-1471 · %s: una fecha real sale año-mes-día aunque otras de su columna sean texto', async (type) => {
    // 45355 = 4 de marzo de 2024.
    const buffer = buildXlsx(
      { Hoja1: [['Fecha de ingreso', 'Con hora', 'Mes'], [45355, 45355.5, 45355], ['25/04/2024', '', ''], ['03/04/2024', '', '']] },
      type,
      { formats: { A2: 'm/d/yy', B2: 'dd/mm/yyyy hh:mm', C2: 'mmm-yy' } },
    );
    const chunks = await collect(new XlsxWorkerExtractor().extract(input(buffer, `empleados.${type}`), ctx));
    const rows = rowsOf(chunks).slice(1);
    expect(rows.map((row) => row[0])).toEqual(['2024-03-04', '25/04/2024', '03/04/2024']);
    expect(rows[0].slice(1)).toEqual(['2024-03-04 12:00', 'Mar-24']);
    const dates = rows.map((row) => String(row[0]));
    const { order } = inferDateOrder(dates, 'es-CO');
    expect(dates.map((date) => parseDateCell(date, order))).toEqual(['2024-03-04', '2024-04-25', '2024-04-03']);
  });

  it('says which «d.ddd» figures are numbers of the workbook (u6-24)', async () => {
    const buffer = buildXlsx(
      { Hoja1: [['Peso', 'Precio', 'Mixta', 'Pintada'], [1.25, '5.000', 1.25, 1250], [2.5, '45.900', '5.000', 2500]] },
      'xlsx',
      { formats: { A2: '0.000', A3: '0.000', C2: '0.000', D2: '0"."000', D3: '0"."000' } },
    );
    const chunks = await collect(new XlsxWorkerExtractor().extract(input(buffer), ctx));
    // A typed «5.000», alone or mixed, and a dot painted by the format stay in doubt.
    expect(chunks[0].native_decimals).toEqual([0]);
  });

  it('hands the merged ranges of each sheet in its first chunk only (u6-24)', async () => {
    const wb = XLSX.utils.book_new();
    const long = [['Categoría', 'Producto'], ...Array.from({ length: 1_500 }, (_, i) => [i ? '' : 'Granos', `P${i}`])];
    const merged = XLSX.utils.aoa_to_sheet(long);
    merged['!merges'] = [XLSX.utils.decode_range('A2:A4'), XLSX.utils.decode_range('B10:B1501')];
    XLSX.utils.book_append_sheet(wb, merged, 'Hoja1');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['A', 'B'], ['1', '2']]), 'Hoja2');
    const shifted = XLSX.utils.aoa_to_sheet([['Marca', 'Ref'], ['Acme', 'R1'], ['', 'R2']], { origin: 'C3' } as never);
    shifted['!merges'] = [XLSX.utils.decode_range('C4:C5')];
    XLSX.utils.book_append_sheet(wb, shifted, 'Hoja3');
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;

    const chunks = await collect(new XlsxWorkerExtractor().extract(input(buffer), ctx));
    expect(chunks.map((c) => [c.table_key, c.first_row_number, c.merges])).toEqual([
      [
        's1',
        1,
        [
          { first_row: 2, last_row: 4, first_col: 0, last_col: 0 },
          { first_row: 10, last_row: 1_501, first_col: 1, last_col: 1 },
        ],
      ],
      ['s1', 1_001, undefined],
      ['s2', 1, undefined],
      ['s3', 1, [{ first_row: 4, last_row: 5, first_col: 2, last_col: 2 }]],
    ]);
  });

  it('reads xls (BIFF) and ods exports the same way (D19)', async () => {
    const aoa = [['NIT', 'Razón social'], ['900123456', 'Cliente Uno']];
    for (const [bookType, name] of [
      ['biff8', 'siigo.xls'],
      ['ods', 'alegra.ods'],
    ] as const) {
      const chunks = await collect(
        new XlsxWorkerExtractor().extract(input(buildXlsx({ Hoja1: aoa }, bookType), name), ctx),
      );
      expect(rowsOf(chunks)).toEqual(aoa);
    }
  });

  it('raises ImportRowLimitError above the run cap with the full count', async () => {
    const { buffer } = buildWideXlsx(150, 3);
    const error = await collect(
      new XlsxWorkerExtractor().extract(input(buffer), { ...ctx, maxRows: 100 }),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImportRowLimitError);
    expect((error as ImportRowLimitError).rows).toBe(150);
  });

  it('a damaged workbook is a readable error, not a crash', async () => {
    const broken = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.from('basura que no es un zip'),
    ]);
    const error = await collect(
      new XlsxWorkerExtractor().extract(input(broken), ctx),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImportExtractError);
    expect((error as ImportExtractError).code).toBe('file_unreadable');
  });
});
