import { Readable } from 'node:stream';
import * as XLSX from 'xlsx';
import { IMPORT_ARCHIVE_MAX_BYTES, IMPORT_ARCHIVE_MAX_WORKBOOK_BYTES, IMPORT_LIMITS } from '../../contracts/import-decisions';
import { assertWholeRows, isLargeImportFile, isReadByParts, openLargeSource, type LargeSourceStorage } from './large-source';
import { ImportParseSemaphore } from './parse-semaphore';
import { importWholeMaxBytes } from './tabular-limits';
import { runTabularWorker, runTabularWorkerToEnd, wholeFileOptions, wholeFileTimeoutMs, type TabularWorkerJob } from './tabular-worker';

/**
 * u6-12 · un archivo grande se lee por partes (§18.2).
 *
 * Como dueño de una tienda con años de datos, quiero subir un archivo mucho
 * más grande que una importación sin que las demás tiendas esperen por él.
 */
const MIB = 1024 * 1024;

const book = (rows: number): Buffer => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Código', 'Valor'], ...Array.from({ length: rows }, (_, i) => [`S-${i}`, i])]), 'Datos');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
};

/** A bucket that says what was asked of it. */
function storage(body: Buffer, said: { size?: number } = {}) {
  const asked: string[] = [];
  const s3: LargeSourceStorage = {
    downloadHead: async (_key, length) => {
      asked.push('head');
      return { body: body.subarray(0, length), size: said.size ?? body.length };
    },
    downloadStream: async () => {
      asked.push('stream');
      return { body: Readable.from([body.subarray(0, 100), body.subarray(100)]), size: body.length };
    },
  };
  return { s3, asked };
}

describe('archivos grandes (u6-12, §18.2)', () => {
  it('un CSV se abre con sus primeros bytes: nadie lo trae entero', async () => {
    const { s3, asked } = storage(Buffer.from('Fecha;Total\n2024-01-01;100\n'), { size: 400 * MIB });
    const opened = await openLargeSource(s3, 'k', { file_name: 'ventas.csv' });
    expect(opened).toMatchObject({ size_bytes: 400 * MIB, input: { s3_key: 'k' }, detected: { sheetFormat: 'csv' } });
    expect(asked).toEqual(['head']);
  });

  it('un Excel llega una sola vez, a la memoria que lee su hilo', async () => {
    const bytes = book(50);
    const { s3, asked } = storage(bytes);
    const opened = await openLargeSource(s3, 'k', { file_name: 'libro.xlsx' });
    expect(asked).toEqual(['head', 'stream']);
    expect(opened?.input.buffer?.equals(bytes)).toBe(true);
    expect(opened?.input.buffer?.buffer).toBeInstanceOf(SharedArrayBuffer);
  });

  it('lo que llega incompleto no se da por leído', async () => {
    const bytes = book(50);
    const { s3 } = storage(bytes, { size: bytes.length + 1 });
    await expect(openLargeSource(s3, 'k', { file_name: 'libro.xlsx' })).rejects.toThrow('incompleto');
  });

  it.each([
    ['ventas.csv', IMPORT_ARCHIVE_MAX_BYTES],
    ['libro.xlsx', IMPORT_ARCHIVE_MAX_WORKBOOK_BYTES],
    ['viejo.xls', IMPORT_LIMITS.maxBytesByFormat.sheet],
  ])('%s: por encima de su tope se rechaza antes de leerlo', async (file_name, max) => {
    expect(importWholeMaxBytes(file_name)).toBe(max);
    const { s3, asked } = storage(Buffer.from('x'), { size: max + 1 });
    await expect(openLargeSource(s3, 'k', { file_name })).rejects.toMatchObject({ reason: 'file_too_large' });
    expect(asked).toEqual(['head']);
  });

  it('un Excel disfrazado de CSV conserva el tope de Excel', async () => {
    const { s3 } = storage(book(5));
    expect((await openLargeSource(s3, 'k', { file_name: 'libro.csv' }))?.detected.sheetFormat).toBe('xlsx');
  });

  it('filas y tamaño: justo en el tope pasan', () => {
    expect(() => assertWholeRows(1_000_000, 1_000_000)).not.toThrow();
    expect(() => assertWholeRows(1_000_001, 1_000_000)).toThrow('más de 1.000.000 filas');
    expect(isLargeImportFile(IMPORT_LIMITS.maxBytesByFormat.sheet)).toBe(false);
    expect(isLargeImportFile(IMPORT_LIMITS.maxBytesByFormat.sheet + 1)).toBe(true);
    const large = IMPORT_LIMITS.maxBytesByFormat.sheet + 1;
    expect(['a.csv', 'a.TXT', 'a.xlsx', 'a.xlsm', 'a.zip', 'a.pdf', 'a.docx'].filter((name) => isReadByParts(name, large))).toEqual(['a.csv', 'a.TXT', 'a.xlsx', 'a.xlsm']);
    expect(isReadByParts('a.csv', large - 1)).toBe(false);
    expect(wholeFileTimeoutMs(1)).toBe(IMPORT_LIMITS.xlsxParseTimeoutMs);
    expect(wholeFileTimeoutMs(80 * MIB)).toBe(10 * IMPORT_LIMITS.xlsxParseTimeoutMs);
  });
});

describe('el turno de lectura mientras se escribe un archivo grande (u6-12)', () => {
  jest.setTimeout(120_000);
  const job = (semaphore: ImportParseSemaphore, rows: number, extra: Partial<TabularWorkerJob> = {}): TabularWorkerJob => ({
    mode: 'xlsx_extract', bytes: book(rows), semaphore, options: { sheetRows: 100_120, maxRows: 100_000, chunkRows: 100, windowBytes: 1, ...wholeFileOptions({ whole: true }) }, ...extra,
  });
  const cells = async (reading: AsyncGenerator<{ rows: unknown[] }>, between?: () => Promise<void>): Promise<unknown[]> => {
    const rows: unknown[] = [];
    for await (const chunk of reading) {
      rows.push(...chunk.rows);
      await between?.();
    }
    return rows;
  };

  it('otra tienda lee su Excel entre dos tramos del grande, y al grande no le falta ni le sobra una fila', async () => {
    const alone = await cells(runTabularWorker(job(new ImportParseSemaphore(1), 900)));
    const turns = new ImportParseSemaphore(1);
    let other = 0;
    const rows = await cells(runTabularWorker(job(turns, 900, { sharesTurn: true })), async () => {
      if (other) return;
      // Written while the big one waits here: without the turn this would never end.
      await runTabularWorkerToEnd(job(turns, 5));
      other += 1;
    });
    expect(other).toBe(1);
    expect(rows).toEqual(alone);
    expect(turns.stats()).toEqual({ active: 0, waiting: 0 });
  });

  it('un análisis normal no lo presta: la segunda lectura espera a que termine', async () => {
    const turns = new ImportParseSemaphore(1);
    let ended = false;
    let second: Promise<unknown> | null = null;
    let early = false;
    await cells(runTabularWorker(job(turns, 400)), async () => {
      second ??= runTabularWorkerToEnd(job(turns, 5)).then(() => (ended = true));
      await new Promise((done) => setTimeout(done, 150));
      early ||= ended;
    });
    expect(early).toBe(false);
    await second;
    expect(ended).toBe(true);
  });

  it('cancelar mientras espera el turno lo devuelve', async () => {
    const turns = new ImportParseSemaphore(1);
    const stop = new AbortController();
    const reading = cells(runTabularWorker(job(turns, 900, { sharesTurn: true, signal: stop.signal })), async () => stop.abort());
    await expect(reading).rejects.toMatchObject({ reason: 'cancelled' });
    for (let i = 0; i < 100 && turns.stats().active; i += 1) await new Promise((done) => setTimeout(done, 20));
    expect(turns.stats()).toEqual({ active: 0, waiting: 0 });
  });
});
