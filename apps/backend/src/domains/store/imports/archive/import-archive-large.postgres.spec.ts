/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('../apply/import-apply.fakes-spec').bullmqDouble());

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import * as ExcelJS from 'exceljs';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { IMPORT_ARCHIVE_JOB_NAME } from '../apply/import-archive-job';
import { FULL_IMPORT_SCOPE, useImportScope } from '../contracts/testing/import-scope.testing';
import { ImportsController } from '../imports.controller';
import { ImportStagingRepository } from '../staging/import-staging.repository';
import { LEDGER_HEADERS, LargeFilesWorld, ledger, ledgerCsv, lineCells, sumsByYear, type LargeRun, type LargeStore } from '../runs/import-large-files.pg-fixtures-spec';

/**
 * u6-12 · archivos grandes que solo se guardan para consulta (§18.2; D6, D21).
 *
 * Como dueño de una tienda que viene de otro sistema, quiero subir de una vez
 * mis ventas de varios años aunque Vendix no las cargue, para poder buscarlas
 * después.
 *
 * Pasos en pantalla: Importar → subir el archivo → «Guardar todo para
 * consulta» (o nada, si ninguna tabla se carga) → «Guardar archivo» → Archivo
 * histórico.
 *
 * Run it like `runs/import-year-split.service.spec.ts`. With
 * `IMPORTS_LARGE_MEASURE=<file>` it also runs the real sizes and adds a line
 * per measurement to that file.
 */
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const measured = process.env.IMPORTS_LARGE_MEASURE ?? '';
const only = (process.env.IMPORTS_LARGE_CASES ?? '').split(',').filter(Boolean);
const measure = (id: string) => (measured && (!only.length || only.includes(id)) ? it : it.skip);
const note = (caso: string, data: object): void => {
  const line = JSON.stringify({ unidad: 'u6-12', caso, a_las: new Date().toISOString(), ...data });
  if (measured) fs.appendFileSync(measured, `${line}\n`);
  process.stdout.write(`${line}\n`);
};
const mib = (bytes: number): number => Math.round(bytes / 1048576);

/** Peak of the process while `work` runs. */
async function peak<T>(work: () => Promise<T>): Promise<{ value: T; ms: number; rss: { inicio: number; pico: number } }> {
  global.gc?.();
  const inicio = mib(process.memoryUsage.rss());
  let pico = inicio;
  const timer = setInterval(() => (pico = Math.max(pico, mib(process.memoryUsage.rss()))), 100);
  const start = performance.now();
  try {
    const value = await work();
    return { value, ms: Math.round(performance.now() - start), rss: { inicio, pico: Math.max(pico, mib(process.memoryUsage.rss())) } };
  } finally {
    clearInterval(timer);
  }
}

async function workbook(sheets: { name: string; rows: Iterable<(string | number)[]> }[]): Promise<Buffer> {
  const file = path.join(os.tmpdir(), `u612-${process.pid}-${Date.now()}.xlsx`);
  const book = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: file, useSharedStrings: false, useStyles: false });
  for (const { name, rows } of sheets) {
    const sheet = book.addWorksheet(name);
    for (const row of rows) sheet.addRow(row).commit();
    sheet.commit();
  }
  await book.commit();
  const body = fs.readFileSync(file);
  fs.rmSync(file);
  return body;
}

const SALES = ['Fecha', 'Factura', 'Cliente', 'Documento', 'Producto', 'Cantidad', 'Total venta'];
function* sales(rows: number): Generator<(string | number)[]> {
  for (let i = 1; i <= rows; i += 1) {
    const day = new Date(Date.UTC(2021, 0, 1) + (i % 1_460) * 86_400_000).toISOString().slice(0, 10);
    yield [day, `FV-${i}`, `Cliente ${i % 5_000}`, 1_000_000 + (i % 5_000), `Producto ${i % 300}`, 1 + (i % 4), 10_000 + (i % 997)];
  }
}
const csv = (rows: Iterable<(string | number)[]>): Buffer => {
  const parts: Buffer[] = [];
  let text = '';
  for (const row of rows) {
    text += `${row.join(';')}\n`;
    if (text.length > 1_000_000) {
      parts.push(Buffer.from(text));
      text = '';
    }
  }
  return Buffer.concat([...parts, Buffer.from(text)]);
};
function* all(first: (string | number)[], rest: Iterable<(string | number)[]>): Generator<(string | number)[]> {
  yield first;
  yield* rest;
}

describeDestructiveE2E('u6-12 · archivos grandes al archivo histórico (Postgres)', () => {
  jest.setTimeout(7_200_000);
  useImportScope({ ...FULL_IMPORT_SCOPE, large_files: true });
  let world: LargeFilesWorld;

  beforeAll(async () => {
    assertDisposableDatabase();
    world = await LargeFilesWorld.open();
  });
  beforeEach(() => {
    world.jobs.length = 0;
    world.before = null;
    world.startedOver = 0;
  });
  afterAll(() => world?.close());

  const archives = (run: LargeRun): Promise<any[]> => world.db().import_archives.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } });
  const entries = (run: LargeRun): Promise<number> => world.db().import_archive_entries.count({ where: { archive: { run_id: run.id } } });
  /** Kept to the end, with nothing for the modules. */
  async function kept(store: LargeStore, run: LargeRun): Promise<any[]> {
    const view = (await world.view(store, run)) as any;
    expect(view).toMatchObject({ status: 'ready', confirm_mode: 'save_only', can_confirm: true });
    await world.confirm(store, run);
    expect(await world.row(run)).toMatchObject({ status: 'completed', archive_status: 'complete' });
    return archives(run);
  }

  it('un libro de 25 hojas elegido para consulta: quedan las 25, con todas sus filas', async () => {
    const store = await world.store();
    const sheets = Array.from({ length: 25 }, (_, s) => ({ name: `Ventas ${s + 1}`, rows: all(SALES, sales(40)) }));
    const run = await world.upload(store, 'ventas.xlsx', await workbook(sheets), XLSX);
    await world.choose(store, run, 'archive');
    const found = await kept(store, run);
    expect(found).toHaveLength(25);
    expect(found.map((a) => [a.status, a.row_count])).toEqual(Array(25).fill(['complete', 40]));
    expect(await entries(run)).toBe(1_000);
  });

  it('un libro de 210 columnas elegido para consulta: quedan las 210', async () => {
    const store = await world.store();
    const headers = Array.from({ length: 210 }, (_, i) => `Campo ${i + 1}`);
    const rows = Array.from({ length: 60 }, (_, r) => headers.map((_h, c) => `v${r}-${c}`));
    const run = await world.upload(store, 'ancho.xlsx', await workbook([{ name: 'Datos', rows: all(headers, rows) }]), XLSX);
    await world.choose(store, run, 'archive');
    const [archive, ...rest] = await kept(store, run);
    expect(rest).toEqual([]);
    expect(archive).toMatchObject({ status: 'complete', row_count: 60 });
    expect(archive.columns).toHaveLength(210);
  });

  it('60.000 ventas, que ningún módulo carga: quedan en el archivo sin preguntar ni pasar por la vista previa', async () => {
    const store = await world.store();
    const run = await world.upload(store, 'ventas.csv', csv(all(SALES, sales(60_000))));
    await world.analyze(store, run);
    const [archive] = await kept(store, run);
    expect(archive).toMatchObject({ status: 'complete', row_count: 60_000 });
    expect(await entries(run)).toBe(60_000);
    expect(await world.db().import_staging_rows.count({ where: { run_id: run.id } })).toBe(0);
  });

  it('60.000 productos: no se cargan ni quedan a medias; dice por qué y ofrece guardarlos o quitar el archivo', async () => {
    const store = await world.store();
    const rows = Array.from({ length: 60_000 }, (_, i) => [`Producto ${i}`, `SKU-${i}`, 9_000, 4_000]);
    const run = await world.upload(store, 'productos.csv', csv(all(['Nombre', 'SKU', 'Precio de venta', 'Costo'], rows)));
    await world.analyze(store, run);
    const view = (await world.view(store, run)) as any;
    expect(view).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions', can_confirm: false });
    expect(view.sources[0].row_limit).toMatchObject({ rows: 60_000, large_options: ['archive'] });
    expect(view.sources[0].row_limit.reason).toBeTruthy();
    expect(await world.db().import_staging_rows.count({ where: { run_id: run.id } })).toBe(0);
    await expect(world.confirm(store, run)).rejects.toBeDefined();
    // The way out: kept to be looked up, without reading a product into the store.
    await world.choose(store, run, 'archive');
    const [archive] = await kept(store, run);
    expect(archive).toMatchObject({ status: 'complete', row_count: 60_000 });
    expect(await world.db().products.count({ where: { store_id: store.store_id } })).toBe(0);
  });

  it('60.000 líneas de asientos: se ofrecen las dos salidas', async () => {
    const store = await world.store();
    const run = await world.upload(store, 'libro.csv', ledgerCsv(ledger(60_000)));
    await world.analyze(store, run);
    expect(((await world.view(store, run)) as any).sources[0].row_limit).toMatchObject({ large_options: ['archive', 'periods'] });
  });

  // ─── Real sizes ──────────────────────────────────────────────────────────

  async function migrate(caso: string, name: string, body: Buffer, mime: string, rows: number): Promise<void> {
    const store = await world.store();
    const run = await world.upload(store, name, body, mime);
    const read = await peak(() => world.analyze(store, run));
    expect(((await world.view(store, run)) as any).sources[0].row_limit).toMatchObject({ large_options: ['archive', 'periods'] });
    const divide = await peak(() => world.choose(store, run, 'periods'));
    const cards = await world.answer(store, run, { movement: 'journal_entry', period: 'create' });
    const load = await peak(() => world.confirm(store, run));
    const parts = await world.parts(run);
    const [sum] = await world.db().$queryRawUnsafe(
      `SELECT count(*)::int AS n, sum(l.debit_amount)::text AS debit, sum(l.credit_amount)::text AS credit
       FROM accounting_entry_lines l JOIN accounting_entries e ON e.id = l.entry_id WHERE e.accounting_entity_id = $1 AND e.source_type = 'import_journal'`, store.entity);
    const years = await world.db().$queryRawUnsafe(
      `SELECT to_char(e.entry_date, 'YYYY') AS year, count(*)::int AS n, sum(l.debit_amount)::text AS debit, sum(l.credit_amount)::text AS credit
       FROM accounting_entry_lines l JOIN accounting_entries e ON e.id = l.entry_id WHERE e.accounting_entity_id = $1 AND e.source_type = 'import_journal' GROUP BY 1 ORDER BY 1`, store.entity);
    note(caso, {
      lineas: rows, mb: +(body.length / 1048576).toFixed(1), tarjetas: cards,
      leer_s: read.ms / 1000, repartir_y_analizar_parte_1_s: divide.ms / 1000, cargar_todas_s: load.ms / 1000,
      rss_mib: { leer: read.rss, repartir: divide.rss, cargar: load.rss },
      partes: parts.map((p) => [p.split_part, p.status]), sumas: sum, por_anio: years,
    });
    expect(parts.every((p) => p.status === 'completed')).toBe(true);
    const wanted = [...sumsByYear(ledger(rows))].map(([year, s]) => [year, s.rows, Number(s.debit), Number(s.credit)]);
    expect((years as any[]).map((y) => [y.year, y.n, Number(y.debit), Number(y.credit)])).toEqual(wanted);
  }

  measure('asientos-csv')('300.000 líneas de asientos de 4 años en CSV', async () => {
    await migrate('asientos-csv', 'libro.csv', ledgerCsv(ledger(300_000)), 'text/csv', 300_000);
  });

  measure('asientos-xlsx')('300.000 líneas de asientos de 4 años en Excel', async () => {
    function* rows(): Generator<(string | number)[]> {
      yield LEDGER_HEADERS;
      for (const line of ledger(300_000)) {
        const [date, voucher, account, text] = lineCells(line);
        yield [date, voucher, account, text, line.debit || '', line.credit || ''];
      }
    }
    await migrate('asientos-xlsx', 'libro.xlsx', await workbook([{ name: 'Libro diario', rows: rows() }]), XLSX, 300_000);
  });

  measure('ventas-csv')('900.000 ventas en CSV quedan en el archivo histórico', async () => {
    const store = await world.store();
    const body = csv(all(SALES, sales(900_000)));
    const run = await world.upload(store, 'ventas.csv', body);
    const read = await peak(() => world.analyze(store, run));
    const save = await peak(() => world.confirm(store, run));
    const [archive] = await archives(run);
    note('ventas-csv', { filas: 900_000, mb: +(body.length / 1048576).toFixed(1), leer_s: read.ms / 1000, archivar_s: save.ms / 1000, estados_desde_cero: world.startedOver, rss_mib: { leer: read.rss, archivar: save.rss }, archivo: [archive.status, archive.row_count] });
    expect(archive).toMatchObject({ status: 'complete', row_count: 900_000 });
    expect(await entries(run)).toBe(900_000);
  });

  /** The caps themselves: a million rows, and the most bytes of each format. The file is served from the disk, as S3 would: this process never holds it. */
  async function atTheCap(caso: string, name: string, write: (file: string) => Promise<void>, mime: string): Promise<void> {
    const rows = 1_000_000;
    const file = path.join(os.tmpdir(), `u612-${process.pid}-${name}`);
    const { bucket } = world;
    const send = bucket.send.bind(bucket);
    try {
      await write(file);
      const size = fs.statSync(file).size;
      const marker = Buffer.from(`disk:${file}`);
      const digest = createHash('sha256');
      await pipeline(fs.createReadStream(file), digest);
      bucket.send = async (command: unknown) => {
        const { Key, Range } = (command as { input: { Key?: string; Range?: string } }).input;
        const stored = Key ? bucket.versionsOf(Key).at(-1)?.body : null;
        if (!stored?.equals(marker)) return send(command);
        if (command instanceof HeadObjectCommand) return { ...((await send(command)) as object), ContentLength: size };
        if (!(command instanceof GetObjectCommand)) return send(command);
        const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(Range ?? '') ?? [];
        const end = Math.min(size - 1, to ? Number(to) : size - 1);
        const start = Number(from ?? 0);
        const body = fs.createReadStream(file, { start, end });
        return {
          Body: Object.assign(body, { transformToByteArray: async () => new Uint8Array(Buffer.concat(await body.toArray())) }),
          ContentLength: end - start + 1,
          ...(from ? { ContentRange: `bytes ${start}-${end}/${size}` } : {}),
        };
      };
      const store = await world.store();
      const run = await world.upload(store, name, marker, mime);
      await world.db().import_sources.updateMany({ where: { run_id: run.id }, data: { size_bytes: BigInt(size), sha256: digest.digest('hex') } });
      const read = await peak(() => world.analyze(store, run));
      const save = await peak(() => world.confirm(store, run));
      const [archive] = await archives(run);
      note(caso, { filas: rows, mb: +(size / 1048576).toFixed(1), leer_s: read.ms / 1000, archivar_s: save.ms / 1000, estados_desde_cero: world.startedOver, rss_mib: { leer: read.rss, archivar: save.rss }, archivo: [archive?.status, archive?.row_count] });
      expect(archive).toMatchObject({ status: 'complete', row_count: rows });
      expect(await entries(run)).toBe(rows);
    } finally {
      bucket.send = send;
      fs.rmSync(file, { force: true });
    }
  }
  /** Sales with `extra` columns whose texts hardly compress. */
  function* wide(extra: number, chars: number): Generator<(string | number)[]> {
    yield [...SALES, ...Array.from({ length: extra }, (_, i) => `Dato ${i + 1}`)];
    let seed = 7;
    const word = (): string => {
      let text = '';
      while (text.length < chars) {
        seed = (seed * 48_271) % 2_147_483_647;
        text += seed.toString(36);
      }
      return text.slice(0, chars);
    };
    for (const row of sales(1_000_000)) yield [...row, ...Array.from({ length: extra }, word)];
  }

  measure('tope-csv')('1.000.000 de filas y cerca de 500 MB en CSV quedan en el archivo histórico', async () => {
    const lines = function* (): Generator<string> {
      for (const row of wide(28, 14)) yield `${row.join(';')}\n`;
    };
    await atTheCap('tope-csv', 'ventas.csv', (file) => pipeline(Readable.from(lines()), fs.createWriteStream(file)), 'text/csv');
  });

  measure('tope-xlsx')('1.000.000 de filas y cerca de 200 MB en Excel quedan en el archivo histórico', async () => {
    // By hand: ExcelJS keeps in memory what it has not zipped yet.
    const NS = 'http://schemas.openxmlformats.org';
    const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
    const cells = function* (): Generator<string> {
      yield `${HEAD}<worksheet xmlns="${NS}/spreadsheetml/2006/main"><sheetData>`;
      let r = 0;
      for (const row of wide(11, 12)) {
        r += 1;
        yield `<row r="${r}">${row.map((v, i) => (typeof v === 'number' ? `<c r="${String.fromCharCode(65 + i)}${r}"><v>${v}</v></c>` : `<c r="${String.fromCharCode(65 + i)}${r}" t="inlineStr"><is><t>${v}</t></is></c>`)).join('')}</row>`;
      }
      yield '</sheetData></worksheet>';
    };
    const zipped = async (file: string): Promise<void> => {
      const archive = (jest.requireActual('archiver') as (format: string) => NodeJS.ReadableStream & { append(body: unknown, entry: { name: string }): void; finalize(): Promise<void> })('zip');
      const written = pipeline(archive, fs.createWriteStream(file));
      archive.append(`${HEAD}<Types xmlns="${NS}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${XLSX}.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`, { name: '[Content_Types].xml' });
      archive.append(`${HEAD}<Relationships xmlns="${NS}/package/2006/relationships"><Relationship Id="rId1" Type="${NS}/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`, { name: '_rels/.rels' });
      archive.append(`${HEAD}<workbook xmlns="${NS}/spreadsheetml/2006/main" xmlns:r="${NS}/officeDocument/2006/relationships"><sheets><sheet name="Ventas" sheetId="1" r:id="rId1"/></sheets></workbook>`, { name: 'xl/workbook.xml' });
      archive.append(`${HEAD}<Relationships xmlns="${NS}/package/2006/relationships"><Relationship Id="rId1" Type="${NS}/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`, { name: 'xl/_rels/workbook.xml.rels' });
      archive.append(Readable.from(cells()), { name: 'xl/worksheets/sheet1.xml' });
      await archive.finalize();
      await written;
    };
    await atTheCap('tope-xlsx', 'ventas.xlsx', zipped, XLSX);
  });

  measure('espera')('otra tienda analiza un Excel mientras se archiva uno grande', async () => {
    const [big, other] = [await world.store(), await world.store()];
    const run = await world.upload(big, 'ventas.xlsx', await workbook([{ name: 'Ventas', rows: all(SALES, sales(300_000)) }]), XLSX);
    await world.analyze(big, run);
    const { revision } = await world.row(run);
    const small = await workbook([{ name: 'Productos', rows: all(['Nombre', 'SKU', 'Precio de venta'], Array.from({ length: 2_000 }, (_, i) => [`P ${i}`, `S-${i}`, 9_000])) }]);
    const alone = await world.upload(other, 'solo.xlsx', small, XLSX);
    const free = await peak(() => world.analyze(other, alone));
    // The archive runs by itself while the other store comes and goes.
    await world.as(big, () => world.get(ImportsController).confirm(run.public_id, { revision }));
    const start = performance.now();
    let ended = 0;
    const archive = world.pump().then(() => (ended = performance.now()));
    const waits: number[] = [];
    while (!ended) {
      const file = await world.upload(other, `a-la-vez-${waits.length}.xlsx`, await workbook([{ name: 'Productos', rows: all(['Nombre', 'SKU', 'Precio de venta'], Array.from({ length: 2_000 }, (_, i) => [`P ${waits.length}-${i}`, `S-${waits.length}-${i}`, 9_000])) }]), XLSX);
      const from = performance.now();
      const { revision: at } = await world.row(file);
      const taken = world.jobs.length;
      await world.as(other, () => world.get(ImportsController).analyze(file.public_id, { revision: at }));
      const [job] = world.jobs.splice(taken, 1);
      if (job) await world.work(job);
      if (!ended) waits.push(Math.round(performance.now() - from));
      await new Promise((done) => setTimeout(done, 2_000));
    }
    await archive;
    note('espera', { filas_del_grande: 300_000, archivar_s: Math.round((ended - start) / 1000), estados_desde_cero: world.startedOver, analizar_solo_ms: free.ms, analizar_a_la_vez_ms: waits });
    expect(waits.length).toBeGreaterThan(0);
    expect(Math.max(...waits)).toBeLessThan(60_000);
  });

  measure('estadisticas')('20.000 filas y 35 columnas cargadas: lo que tarda no depende de las estadísticas', async () => {
    const headers = [...SALES, ...Array.from({ length: 28 }, (_, i) => `Dato ${i + 1}`)];
    const rows = [...sales(20_000)].map((row) => [...row, ...Array.from({ length: 28 }, (_, i) => `x${i}`)]);
    const body = csv(all(headers, rows));
    const tables = ['import_run_effects', 'import_run_items', 'import_row_outcomes', 'import_staging_rows', 'import_archive_entries'];
    const sql = (text: string, ...values: unknown[]) => world.db().$executeRawUnsafe(text, ...values);
    const took: Record<string, number> = {};
    const seen: Record<string, unknown> = {};
    // In this order: nothing of the first one helps the second.
    for (const kind of ['casi_vacias', 'recientes']) {
      const store = await world.store();
      // The statistics are taken now, with almost nothing in the tables.
      for (const table of tables) await sql(`DELETE FROM ${table}`);
      for (const table of tables) await sql(`VACUUM ANALYZE ${table}`);
      const run = await world.upload(store, 'ventas.csv', body);
      await world.choose(store, run, 'archive');
      const start: number[] = [];
      world.before = async (job) => {
        if (job.name !== IMPORT_ARCHIVE_JOB_NAME || start.length) return;
        // As a load leaves them: each stretch in its own transaction.
        const table = await world.db().import_tables.findFirstOrThrow({ where: { run_id: run.id } });
        await sql('DELETE FROM import_row_outcomes WHERE run_id = $1', run.id);
        for (let from = 1; from <= 20_000; from += 5_000) {
          const range = [run.id, store.store_id, store.organization_id, table.id, table.source_id, from + 1, from + 5_000] as const;
          await sql(
            `INSERT INTO import_row_outcomes (run_id, store_id, organization_id, source_id, table_key, row_number, outcome, entity, entity_id)
             SELECT $1, $2, $3, $5, '${table.table_key}', n, 'created', 'products', n FROM generate_series($6::int, $7::int) n WHERE $4::bigint > 0`, ...range);
          await sql(
            `INSERT INTO import_staging_rows (run_id, store_id, organization_id, table_id, row_ref, row_number, action, status, updated_at)
             SELECT $1, $2, $3, $4::bigint, $5::int || ':${table.table_key}:' || n, n, 'create', 'valid', now() FROM generate_series($6::int, $7::int) n`, ...range);
          await sql(
            `INSERT INTO import_run_items (run_id, store_id, organization_id, table_id, row_ref, entity, entity_id, action, revert_status)
             SELECT $1, $2, $3, $4::bigint, $5::int || ':${table.table_key}:' || n, 'products', n, 'created', 'pending' FROM generate_series($6::int, $7::int) n`, ...range);
        }
        if (kind === 'recientes') for (const name of tables) await sql(`ANALYZE ${name}`);
        start.push(performance.now());
      };
      await world.confirm(store, run);
      took[kind] = Math.round(performance.now() - start[0]);
      seen[kind] = await world.db().$queryRawUnsafe(
        `SELECT relname, n_live_tup::int AS filas, last_autoanalyze IS NOT NULL AS autoanalyze FROM pg_stat_user_tables WHERE relname = ANY($1) ORDER BY 1`, tables);
      const states = await world.db().$queryRawUnsafe(
        `SELECT e.state, count(*)::int AS n FROM import_archive_entries e JOIN import_archives a ON a.id = e.archive_id WHERE a.run_id = $1 GROUP BY 1`, run.id);
      expect(states).toEqual([{ state: 'loaded', n: 20_000 }]);
    }
    note('estadisticas', { filas: 20_000, columnas: 35, archivar_ms: took, estados_desde_cero: world.startedOver, tablas: seen });
    const [a, b] = Object.values(took);
    expect(Math.max(a, b) / Math.min(a, b)).toBeLessThan(2);
  });

  measure('columnas')('guardar la revisión de 50.000 filas de 60 columnas, por páginas de 500', async () => {
    const took: Record<string, object> = {};
    for (const columns of [8, 60]) {
      const store = await world.store();
      const tenant = { store_id: store.store_id, organization_id: store.organization_id };
      const run = await world.upload(store, `ancho-${columns}.csv`, Buffer.from('a\n1\n'));
      const source = await world.db().import_sources.findFirstOrThrow({ where: { run_id: run.id } });
      const table = await world.db().import_tables.create({ data: { ...tenant, run_id: run.id, source_id: source.id, table_key: 's1', row_count: 50_000, status: 'ready' } });
      await world.db().$executeRawUnsafe(
        `INSERT INTO import_staging_rows (run_id, store_id, organization_id, table_id, row_ref, row_number, action, status, raw, data, updated_at)
         SELECT $1, $2, $3, $4, 'r' || n, n, 'create', 'valid', c.cells, c.cells, now()
         FROM generate_series(1, 50000) n, LATERAL (SELECT jsonb_object_agg('columna_' || k, 'valor ' || n || '-' || k) AS cells FROM generate_series(1, $5::int) k) c`,
        run.id, store.store_id, store.organization_id, table.id, columns);
      const rows = await world.db().import_staging_rows.findMany({ where: { run_id: run.id }, select: { id: true, data: true }, orderBy: { id: 'asc' } });
      const repository = world.get(ImportStagingRepository);
      const pages: number[] = [];
      for (let from = 0; from < rows.length; from += 500) {
        const updates = rows.slice(from, from + 500).map((row: any) => ({ id: row.id, data: { ...row.data, columna_1: 'otro' }, status: 'warning' }));
        const start = performance.now();
        expect(await world.as(store, () => repository.updateRows(tenant, run.id, updates as any))).toBe(500);
        pages.push(performance.now() - start);
      }
      pages.sort((a, b) => a - b);
      took[`columnas_${columns}`] = { total_ms: Math.round(pages.reduce((sum, ms) => sum + ms, 0)), mediana_ms: Math.round(pages[50]), mayor_ms: Math.round(pages[99]) };
    }
    note('update-rows', { filas: 50_000, por_pagina: 500, ...took });
  });
});
