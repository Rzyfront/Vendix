/* eslint-disable @typescript-eslint/no-explicit-any */
// The real module pulls the email stack; the writer only needs `capture`.
jest.mock('../../../../common/platform-alerts/platform-alert.service', () => ({
  PlatformAlertService: class PlatformAlertService {},
}));

import { gunzipSync, gzipSync } from 'node:zlib';
import * as XLSX from 'xlsx';
import { detectImportFile } from '@common/ai-ingest/ingest-file.detector';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../test/imports/two-store.harness';
import type { ImportApplyJobData } from '../apply/import-apply.types';
import { importSourceArchiveKey } from '../cleanup/import-archive-key';
import { importCancelKey } from '../contracts/imports-contract';
import { ImportExtractError } from '../extract/tabular/tabular-limits';
import { buildDocx, buildHandZip } from '../extract/tabular/tabular.fixtures-spec';
import { TabularExtractorRegistry } from '../extract/tabular/tabular-extractors';
import { rowLedgerOf } from '../normalize/row-ledger';
import { TableNormalizer } from '../normalize/table-normalizer';
import { PrismaImportRevertStore } from '../revert/import-revert.service';
import {
  JOB,
  RequestContextService,
  continueRun,
  makeEnv,
  runRow,
  setupRun,
  skus,
  widgetHandler,
  type HandlerOptions,
} from '../runs/import-run.pg-fixtures-spec';
import { ImportStagingService } from '../staging/import-staging.service';
import { importArchiveSecret, importDocumentHmac, importNameHmacs } from './import-archive-index';
import { ImportArchiveWriterService, importArchiveChunkKey } from './import-archive-writer.service';
import { IMPORT_ARCHIVE_MAX_UNREADABLE, IMPORT_ARCHIVE_NOT_FULLY_READ, ImportArchiveRepository } from './import-archive.repository';
import { ownTransaction, sha, versionedS3 } from './import-archive.world-spec';
import { importRowsArchiveKey } from './import-rows-archive';

/**
 * u6-02 · escritura del archivo histórico (odd/tasks/importador-universal.md
 * §18.2; D21, S25), contra Postgres real y dos tiendas.
 *
 * Como dueño de una tienda que cargó el libro de su sistema anterior, quiero
 * que cada hoja quede guardada completa con lo que pasó con cada fila, para
 * consultarla después aunque Vendix no tenga dónde poner un dato.
 *
 * Pasos en pantalla: Importar → subir el libro → «Importar» → Completada; el
 * archivo se escribe detrás. Si «Deshacer», sus filas dicen «Carga deshecha».
 *
 * Real: the readers, the normalizer that numbers the rows, the writer, its
 * repository, the runner. Doubles: the bucket.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_e2e npx jest … <this spec>
 */

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
type RunRef = { id: number; public_id: string; store_id: number; organization_id: number };
type Outcome = { outcome: string; failure_code?: string; entity?: string; entity_id?: number };

function bookOf(sheets: Record<string, unknown[][]>, hidden: string[] = []): Buffer {
  const book = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(sheets)) XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), name);
  book.Workbook = { Sheets: Object.keys(sheets).map((name) => ({ name, Hidden: hidden.includes(name) ? 1 : 0 })) } as any;
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx', compression: true }) as Buffer;
}

async function world(h: TwoStoreHarness, options: HandlerOptions = {}) {
  const env = await makeEnv(h, [widgetHandler('products', options)]);
  const client: any = new Proxy(h.tx as any, {
    get: (target, prop) => (prop === '$transaction' ? (fn: (tx: any) => Promise<unknown>) => ownTransaction(h.tx, fn) : target[prop]),
  });
  const prisma: any = new Proxy(client, { get: (target, prop) => (prop === 'withoutScope' ? () => client : target[prop]) });
  const { s3, bucket, hooks } = versionedS3();
  const alerts = { capture: jest.fn() };
  const repo = new ImportArchiveRepository(prisma);
  /** Another worker: it only shares the database and S3. */
  const writer = () => {
    const service = new ImportArchiveWriterService(repo, s3, alerts as any);
    (service as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    return service;
  };
  const write = (run: RunRef, stop?: () => boolean, deaths?: number) => writer().execute({ id: run.id, store_id: run.store_id }, stop, deaths);

  /** The original of the run in `imports-archive/`, as «Importar» leaves it. */
  async function keep(run: RunRef, source: number, file_name: string, body: Buffer, mime = XLSX_MIME): Promise<string> {
    const archive_key = importSourceArchiveKey(run, source);
    bucket.seed(archive_key, body, mime);
    await h.tx.import_sources.updateMany({
      where: { id: source, store_id: run.store_id },
      data: { archive_key, archived_at: new Date(), file_name, mime, sha256: sha(body), size_bytes: BigInt(body.length), storage_status: 'deleted' },
    });
    return archive_key;
  }

  /** The tables the analysis registers for a file, with the caps it has, and the result of each row. */
  async function analyze(run: RunRef, source: number, file_name: string, body: Buffer, result: (key: string, row: number) => Outcome, mime = XLSX_MIME) {
    const detected = detectImportFile({ buffer: body, originalName: file_name, mimeType: mime })!;
    const meta = { source_id: source, file_name, mime: detected.mime, format: detected.format, size_bytes: body.length };
    const normalizer = new TableNormalizer();
    const sessions = new Map<string, any>();
    const own = { run_id: run.id, store_id: run.store_id, organization_id: run.organization_id };
    const ids: Record<string, number> = {};
    for await (const chunk of new TabularExtractorRegistry().pick(meta)!.extract({ ...meta, buffer: body }, { store_id: run.store_id, locale: 'es-CO' })) {
      let open = sessions.get(chunk.table_key);
      if (!open) {
        open = { rows: new Map(), session: normalizer.session({ table_key: chunk.table_key, locator: chunk.locator, merges: chunk.merges } as any) };
        sessions.set(chunk.table_key, open);
      }
      const take = (batches: any[]) => {
        for (const batch of batches) for (const row of batch.rows) {
          const seen = open.rows.get(batch.table_key) ?? { count: 0, first: row.row_number, last: 0 };
          open.rows.set(batch.table_key, { count: seen.count + 1, first: seen.first, last: row.row_number });
        }
      };
      take(open.session.push(chunk.rows, chunk.first_row_number, chunk.headers));
      if (!chunk.done) continue;
      const end = open.session.finish();
      take(end.batches);
      for (const table of end.tables) {
        const row_ledger = rowLedgerOf(table, open.rows.get(table.table_key) ?? { count: 0, first: 0, last: 0 });
        if (!row_ledger.received) continue;
        const table_key = table.table_key.replace(/\./g, '-');
        const { id } = await h.tx.import_tables.create({
          data: {
            ...own, source_id: source, table_key, locator: table.locator, status: 'ready', target_key: chunk.hidden ? null : 'products',
            unsupported_kind: chunk.hidden ? 'hidden_sheet' : null, column_map: [], row_ledger: row_ledger as any,
          },
        });
        ids[table_key] = Number(id);
        const rows = Array.from({ length: row_ledger.received }, (_, i) => (row_ledger.first_row as number) + i);
        for (let at = 0; at < rows.length; at += 2_000) {
          await h.tx.import_row_outcomes.createMany({
            data: rows.slice(at, at + 2_000).map((row_number) => ({ ...own, source_id: source, table_key, row_number, ...result(table_key, row_number) })),
          });
        }
      }
    }
    return ids;
  }

  /** A finished load of one file whose archive is due. */
  async function loaded(store: HarnessStore, file_name: string, body: Buffer, result: (key: string, row: number) => Outcome = () => ({ outcome: 'created' }), mime = XLSX_MIME) {
    const run = await h.createRun(store, { archive_status: 'pending' });
    await h.tx.import_tables.deleteMany({ where: { run_id: run.id, store_id: run.store_id } });
    const { id: source } = await h.tx.import_sources.findFirstOrThrow({ where: { run_id: run.id, store_id: run.store_id } });
    await keep(run, source, file_name, body, mime);
    await analyze(run, source, file_name, body, result, mime);
    return { run: run as RunRef, source };
  }

  /** A real load of `n` products by the runner, from a CSV without a header row. */
  async function products(store: HarnessStore, n: number) {
    const spec = await setupRun(h, store, skus('W', n));
    await h.tx.import_tables.updateMany({
      where: { id: spec.table, store_id: store.store_id },
      data: { row_ledger: { received: n, first_row: 1, last_row: n, discarded: [] } },
    });
    const lines = skus('W', n).map((r) => `${r.sku};${r.price}`);
    await keep(spec.run, spec.source, 'productos.csv', Buffer.from(lines.join('\n')), 'text/csv');
    return { ...spec, run: spec.run as RunRef };
  }

  const status = async (run: RunRef) => (await h.tx.import_runs.findFirstOrThrow({ where: { id: run.id, store_id: run.store_id } })).archive_status;
  const archives = (run: RunRef) =>
    h.tx.import_archives.findMany({ where: { run_id: run.id, store_id: run.store_id }, orderBy: { id: 'asc' } });
  const entries = (archive_id: number) => h.tx.import_archive_entries.findMany({ where: { archive_id }, orderBy: { row_number: 'asc' } });
  /** What S3 has of one table: its columns, what was above it and its rows in order. */
  function stored(run: RunRef, source: number, table_key: string) {
    const out = { columns: [] as string[], head: [] as any[], rows: [] as { n: number; c: string[]; p?: number; r?: Record<string, string> }[], chunks: 0 };
    for (let chunk = 0; ; chunk += 1) {
      const key = importArchiveChunkKey(run, source, table_key, chunk);
      if (!bucket.liveKeys().includes(key)) return out;
      const [first, ...rows] = gunzipSync(bucket.versionsOf(key).at(-1)!.body!).toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
      out.columns = first.columns;
      out.head.push(...(first.head ?? []));
      out.rows.push(...rows);
      out.chunks += 1;
    }
  }
  const states = async (run: RunRef) => {
    const out: Record<string, number> = {};
    for (const a of await archives(run)) for (const e of await entries(a.id)) out[e.state] = (out[e.state] ?? 0) + 1;
    return out;
  };
  const as = <T>(store: HarnessStore, fn: () => Promise<T>) =>
    RequestContextService.runIsolated(
      { is_super_admin: false, is_owner: true, roles: ['owner'], permissions: ['store:imports:use'], request_id: 'u602', store_id: store.store_id, organization_id: store.organization_id, user_id: store.user_id } as any,
      fn,
    );
  return { env, s3, bucket, hooks, alerts, repo, writer, write, keep, loaded, products, status, archives, entries, stored, states, as };
}

describeTwoStores('Archivo histórico · escritura · Postgres (u6-02)', () => {
  jest.setTimeout(180_000);
  afterAll(() => closeTwoStoreHarness());

  it('una hoja de 20.000 filas y 35 columnas, 6 sin campo en Vendix: 20.000 filas y 35 columnas, cada una con su resultado', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const headers = [...Array.from({ length: 29 }, (_, c) => `Campo ${c + 1}`), 'U_Zona', 'U_Ruta', 'U_Lote', 'U_Talla', 'U_Marca', 'U_Nota'];
      const lines = [headers, ...Array.from({ length: 20_000 }, (_, r) => headers.map((_h, c) => `v${r + 1}-${c + 1}`))];
      const body = bookOf({ Productos: lines });
      const result = (_k: string, n: number): Outcome =>
        n % 100 === 0 ? { outcome: 'error', failure_code: 'price_invalid' } : n % 7 === 0 ? { outcome: 'excluded' } : { outcome: 'created', entity: 'product', entity_id: n };
      const { run, source } = await w.loaded(h.a, 'productos.xlsx', body, result);
      const { id: table_id } = await h.tx.import_tables.findFirstOrThrow({ where: { run_id: run.id, store_id: run.store_id } });
      // What a real load leaves of each record: its state is read there too.
      await h.tx.$executeRawUnsafe(
        `INSERT INTO import_run_items (run_id, store_id, organization_id, table_id, entity, entity_id, action)
         SELECT run_id, store_id, organization_id, $2::bigint, entity, entity_id, 'created' FROM import_row_outcomes WHERE run_id = $1 AND outcome = 'created'`,
        run.id, table_id,
      );

      expect(await w.write(run)).toBe('complete');

      const [archive] = await w.archives(run);
      expect(archive).toMatchObject({ table_key: 's1', kind: 'products', row_count: 20_000, status: 'complete' });
      expect((archive.columns as any[]).map((c) => c.name)).toEqual(headers);
      const kept = w.stored(run, source, 's1');
      expect(kept.columns).toEqual(headers);
      expect(kept.rows.map((r) => r.c)).toEqual(lines.slice(1));
      expect(kept.chunks).toBe(40);

      const rows = await w.entries(archive.id);
      expect(rows.map((r) => r.row_number)).toEqual(kept.rows.map((r) => r.n));
      const wrong = rows.filter((e) => {
        const want = result('s1', e.row_number);
        const state = want.outcome === 'created' ? 'loaded' : 'archive_only';
        const reason = want.outcome === 'created' ? null : (want.failure_code ?? want.outcome);
        return e.state !== state || e.reason !== reason || e.entity_id !== (want.entity_id ?? null);
      });
      expect(wrong).toEqual([]);
      expect(await w.status(run)).toBe('complete');
    });
  });

  it('el worker muere entre trozos: otro termina sin perder, duplicar ni volver a subir filas', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const body = Buffer.from(['sku;nombre', ...Array.from({ length: 2_300 }, (_, i) => `A-${i + 1};Producto ${i + 1}`)].join('\n'));
      const { run, source } = await w.loaded(h.a, 'productos.csv', body, undefined, 'text/csv');

      // Dies while it uploads the third chunk: nobody writes that it failed.
      let puts = 0;
      const died = new Promise<void>((resolve) => {
        w.hooks.before = (name) => {
          if (name !== 'PutObjectCommand' || ++puts < 3) return undefined;
          resolve();
          return new Promise<void>(() => undefined);
        };
      });
      void w.write(run);
      await died;
      expect(await w.status(run)).toBe('writing');
      const [half] = await w.archives(run);
      expect(half.status).toBe('writing');
      expect(await w.entries(half.id)).toHaveLength(1_000);

      const uploads: string[] = [];
      w.hooks.before = (name, input) => {
        if (name === 'PutObjectCommand') uploads.push(input.Key);
      };
      expect(await w.write(run)).toBe('complete');
      expect(uploads).toEqual([2, 3, 4].map((n) => importArchiveChunkKey(run, source, 's1', n)));
      expect(w.stored(run, source, 's1').rows.map((r) => r.n)).toEqual(Array.from({ length: 2_300 }, (_, i) => i + 2));
      expect((await w.entries(half.id)).map((e) => e.row_number)).toEqual(Array.from({ length: 2_300 }, (_, i) => i + 2));
      expect((await w.archives(run)).map((a) => [a.id, a.row_count, a.status])).toEqual([[half.id, 2_300, 'complete']]);
    });
  });

  it('un despliegue la detiene entre trozos y el mismo trabajo sigue después', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const body = Buffer.from(['sku', ...Array.from({ length: 1_200 }, (_, i) => `A-${i + 1}`)].join('\n'));
      const { run } = await w.loaded(h.a, 'productos.csv', body, undefined, 'text/csv');
      let asked = 0;
      expect(await w.write(run, () => ++asked > 1)).toBe('chained');
      expect(await w.status(run)).toBe('writing');
      expect(await w.write(run)).toBe('complete');
      expect(await w.states(run)).toEqual({ loaded: 1_200 });
      expect(w.alerts.capture).not.toHaveBeenCalled();
    });
  });

  it('un libro con títulos, dos tablas en una hoja, totales y una hoja oculta: filas recibidas = filas archivadas, por tabla', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const body = bookOf(
        {
          Productos: [
            ['Comercial Andina'],
            ['Listado de productos'],
            ['Código', 'Nombre', 'Precio'],
            ...Array.from({ length: 12 }, (_, i) => [`P-${i + 1}`, `Producto ${i + 1}`, i === 4 ? 'mil quinientos' : 1000 + i]),
            ['Total', null, 14_000],
          ],
          Costos: [['Código', 'Costo'], ...Array.from({ length: 8 }, (_, i) => [`P-${i + 1}`, 500 + i])],
          Vacía: [],
        },
        ['Costos'],
      );
      const { run, source } = await w.loaded(h.a, 'libro.xlsx', body, (key, n) =>
        key.startsWith('s2') ? { outcome: 'out_of_scope' } : n === 16 ? { outcome: 'discarded', failure_code: 'total' } : { outcome: 'created' });

      expect(await w.write(run)).toBe('complete');

      const tables = await h.tx.import_tables.findMany({ where: { run_id: run.id, store_id: run.store_id }, orderBy: { id: 'asc' } });
      const kept = await w.archives(run);
      expect(kept.map((a) => [a.table_key, a.row_count])).toEqual(tables.map((t) => [t.table_key, (t.row_ledger as any).received]));
      expect(kept.map((a) => a.table_key)).toEqual(['s1', 's2']);
      expect(kept[1]).toMatchObject({ kind: 'hidden_sheet', row_count: 8 });
      const products = w.stored(run, source, 's1');
      expect(products.columns).toEqual(['Código', 'Nombre', 'Precio']);
      expect(products.head.map((r) => r.c)).toEqual([['Comercial Andina'], ['Listado de productos'], ['Código', 'Nombre', 'Precio']]);
      // The price the normalizer refuses, as it came.
      expect(products.rows[4]).toEqual({ n: 8, c: ['P-5', 'Producto 5', 'mil quinientos'] });
      expect(products.rows.at(-1)!.c[0]).toBe('Total');
      expect((await w.entries(kept[0].id)).at(-1)).toMatchObject({ row_number: 16, state: 'archive_only', reason: 'total' });
      expect(w.stored(run, source, 's2').rows).toHaveLength(8);
    });
  });

  it('un archivo de 210 columnas recortado en el análisis queda aquí con todas', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const headers = Array.from({ length: 210 }, (_, c) => `Campo ${c + 1}`);
      const body = Buffer.from([headers, ...[1, 2, 3].map((r) => headers.map((_h, c) => `v${r}-${c + 1}`))].map((l) => l.join(';')).join('\n'));
      const { run, source } = await w.loaded(h.a, 'b1.csv', body, undefined, 'text/csv');
      expect(await w.write(run)).toBe('complete');
      expect(w.stored(run, source, 's1').columns).toEqual(headers);
      expect((await w.archives(run))[0].columns).toHaveLength(210);
    });
  });

  it('una hoja que el análisis no registró también queda', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const body = bookOf({ Productos: [['sku', 'nombre'], ['A-1', 'Café']], Otra: [['x', 'y'], ['1', '2'], ['3', '4']] });
      const { run, source } = await w.loaded(h.a, 'libro.xlsx', body);
      const other = { run_id: run.id, store_id: run.store_id, table_key: 's2' };
      await h.tx.import_row_outcomes.deleteMany({ where: other });
      await h.tx.import_tables.deleteMany({ where: other });
      expect(await w.write(run)).toBe('complete');
      expect((await w.archives(run)).map((a) => [a.table_key, a.kind, a.row_count])).toEqual([['s1', 'products', 1], ['s2', 'unknown', 2]]);
      expect(w.stored(run, source, 's2').rows.map((r) => r.c)).toEqual([['1', '2'], ['3', '4']]);
      expect(await w.states(run)).toEqual({ loaded: 1, archive_only: 2 });
    });
  });

  it('ninguna columna de Postgres tiene en claro el documento del tercero; se encuentra por su HMAC y solo en su tienda', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const rows = [
        ['Fecha', 'Factura', 'NIT', 'Cliente', 'Total'],
        ['31/01/2024', 'FV-120', '900123456', 'Acme', '1190'],
        ['01/02/2024', '900123456', '900.123.456-7', 'Acme', '2000'],
        ['02/02/2024', 'FV-122', '10203040', 'Ana', '3000'],
      ];
      const body = bookOf({ 'Ventas 900123456': rows });
      const mine = await w.loaded(h.a, 'ventas-900123456.xlsx', body);
      const theirs = await w.loaded(h.b, 'ventas-900123456.xlsx', body);
      expect(await w.write(mine.run)).toBe('complete');
      expect(await w.write(theirs.run)).toBe('complete');

      const text = async (table: string) =>
        (await h.tx.$queryRawUnsafe<{ row: string }[]>(`SELECT t::text AS row FROM ${table} t`)).map((r) => r.row).join('\n');
      for (const table of ['import_archives', 'import_archive_entries']) {
        const all = await text(table);
        for (const document of ['900123456', '900.123.456', '10203040']) expect(all).not.toContain(document);
      }
      const hmac = importDocumentHmac(importArchiveSecret()!, h.a.store_id, '900.123.456-7')!;
      const found = await h.tx.import_archive_entries.findMany({ where: { document_hmac: hmac }, orderBy: { row_number: 'asc' } });
      expect(found.map((e) => [e.store_id, e.row_number, e.document_number, e.entry_date?.toISOString().slice(0, 10), Number(e.total)])).toEqual([
        [h.a.store_id, 2, 'FV-120', '2024-01-31', 1190],
        [h.a.store_id, 3, null, '2024-02-01', 2000],
      ]);
      expect(new Set((await w.archives(theirs.run)).map((a) => [a.store_id, a.organization_id].join()))).toEqual(new Set([`${h.b.store_id},${h.b.organization_id}`]));
      // The run of one store with the id of the other: nothing.
      expect(await w.writer().execute({ id: mine.run.id, store_id: h.b.store_id })).toBe('skipped');
    });
  });

  it('«Documento» al lado de otras personas y empresas: ninguno queda en claro, tampoco en los nombres de hojas y columnas', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sheets: Record<string, string[][]> = {
        'Corte 12051998': [['NIT', 'Razón social', 'Documento representante legal'], ['900123456', 'Acme', '52123456']],
        Alumnos: [['Cédula', 'Nombre', 'Documento acudiente'], ['10203040', 'Ana', '52123456']],
        Nómina: [['Documento', 'Nombre', 'NIT empresa'], ['52123456', 'Ana', '900123456']],
        Empleados: [['Número de documento', 'Nombre', 'NIT empleador'], ['52123456', 'Ana', '900123456']],
        Terceros: [['Tipo documento', 'Documento', 'NIT', 'Nombre'], ['CC', '52123456', '900123456', 'Ana']],
        Viajes: [['Documento', 'NIT empresa', 'Pasajero'], ['AB1234567', '900123456', 'Ana']],
        Ventas: [['Factura', 'Cliente', 'Total'], ['FV-1 NIT 900123456', 'Acme', '100']],
      };
      const { run } = await w.loaded(h.a, 'libro.xlsx', bookOf(sheets));
      expect(await w.write(run)).toBe('complete');
      const archives = await w.archives(run);
      expect(archives).toHaveLength(7);
      const entries = (await Promise.all(archives.map((a) => w.entries(a.id)))).flat();
      expect(entries).toHaveLength(7);
      const text = JSON.stringify([archives, entries], (_k, v) => (typeof v === 'bigint' ? String(v) : v));
      for (const document of ['900123456', '52123456', '10203040', 'AB1234567', '12051998']) expect(text).not.toContain(document);
      expect(entries.map((e) => e.document_number)).toEqual(Array(7).fill(null));
      // The name of the sheet is whole in S3.
      const first = gunzipSync(w.bucket.versionsOf(importArchiveChunkKey(run, archives[0].source_id, 's1', 0)).at(-1)!.body!).toString('utf8').split('\n')[0];
      expect(JSON.parse(first).name).toContain('Corte 12051998');
    });
  });

  it('lo que nadie leyó deja su original a la vista: una nota, un PDF dentro de un ZIP, la prosa de un Word y una foto', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const csv = Buffer.from('sku;nombre\nA-1;Café\n');
      const note = Buffer.from('Buenas tardes, por favor enviar dos cajas de cafe para el lunes');
      const original = ['original', 'document', 1, 'complete'];
      const table = ['products', 1, 'complete'];
      const cases: [string, Buffer, string, boolean, unknown[][]][] = [
        ['pedido.txt', note, 'text/plain', false, [original]],
        ['foto.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]), 'image/jpeg', false, [original]],
        ['todo.zip', buildHandZip([{ name: 'lista.csv', data: csv }, { name: 'factura.pdf', data: Buffer.from('%PDF-1.4') }]), 'application/zip', true, [['z1-s1', ...table], original]],
        ['lista.docx', buildDocx({ tables: [[['sku', 'nombre'], ['A-1', 'Café']]], paragraphs: ['Precios del mes'] }), DOCX_MIME, true, [['t1', ...table], original]],
        ['lista.csv', csv, 'text/csv', true, [['s1', ...table]]],
      ];
      for (const [name, body, mime, analyzed, expected] of cases) {
        const { run, source } = await w.loaded(h.a, analyzed ? name : 'x.csv', analyzed ? body : csv, undefined, analyzed ? mime : 'text/csv');
        if (!analyzed) {
          // The document lane read nothing of it.
          await h.tx.import_row_outcomes.deleteMany({ where: { run_id: run.id, store_id: run.store_id } });
          await h.tx.import_tables.deleteMany({ where: { run_id: run.id, store_id: run.store_id } });
          await w.keep(run, source, name, body, mime);
        }
        expect([name, await w.write(run)]).toEqual([name, 'complete']);
        const kept = await w.archives(run);
        expect([name, kept.map((a) => [a.table_key, a.kind, a.row_count, a.status])]).toEqual([name, expected]);
        const last = (await w.entries(kept.at(-1)!.id)).at(-1)!;
        expect(last.reason).toBe(name === 'lista.csv' ? null : 'not_fully_read');
      }
    });
  });

  it('S3 falla al archivar: la carga sigue completada, se avisa, y el reintento la termina', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const { run, job } = await w.products(h.a, 30);
      expect(await w.env.runner.execute(job, JOB)).toBe('completed');
      expect(await w.status(run)).toBe('pending');
      w.hooks.before = (name) => {
        if (name === 'PutObjectCommand') throw new Error('S3 down');
      };
      expect(await w.write(run)).toBe('failed');
      expect((await runRow(h, run.id)).status).toBe('completed');
      expect(await w.status(run)).toBe('failed');
      expect((await w.archives(run)).map((a) => a.status)).toEqual(['failed']);
      expect(w.alerts.capture.mock.calls.map(([a]) => [a.errorType, a.severity, a.storeId])).toEqual([['IMPORT_ARCHIVE_FAILED', 'critical', h.a.store_id]]);

      w.hooks.before = undefined;
      expect(await w.write(run)).toBe('complete');
      expect(await w.states(run)).toEqual({ loaded: 30 });
      expect(await w.write(run)).toBe('skipped');
    });
  });

  it('un archivo sin encabezado no deja ninguna celda como nombre de columna; uno con encabezado conserva los suyos (u6-12)', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const lines = [['FV-1', 'Laura Gómez', '100'], ['FV-2', 'Pedro Ruiz', '250'], ['FV-3', 'Ana Díaz', '90']];
      const csv = (rows: string[][]) => Buffer.from(rows.map((r) => r.join(';')).join('\n'));
      const skipped = async (rows: string[][]) => {
        const run = (await h.createRun(h.a, { archive_status: 'pending' })) as RunRef;
        await h.tx.import_tables.deleteMany({ where: { run_id: run.id, store_id: run.store_id } });
        const { id } = await h.tx.import_sources.findFirstOrThrow({ where: { run_id: run.id, store_id: run.store_id } });
        await w.keep(run, id, 'ventas.csv', csv(rows), 'text/csv');
        expect(await w.write(run)).toBe('complete');
        const [archive] = await w.archives(run);
        return { archive, kept: w.stored(run, id, 's1') };
      };

      const bare = await skipped(lines);
      expect((bare.archive.columns as any[]).map((c) => c.name)).toEqual(['Columna 1', 'Columna 2', 'Columna 3']);
      expect(JSON.stringify(bare.archive)).not.toMatch(/laura|g[oó]mez/i);
      // The row is not lost: whoever may see the file finds it whole in its object.
      expect(JSON.stringify(bare.kept)).toContain('Laura Gómez');

      const named = await skipped([['Factura', 'Cliente', 'Total'], ...lines]);
      expect((named.archive.columns as any[]).map((c) => c.name)).toEqual(['Factura', 'Cliente', 'Total']);
    });
  });

  it('sin el secreto del HMAC no se archiva nada y la alerta lo dice', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const { run } = await w.loaded(h.a, 'libro.csv', Buffer.from('sku\nA-1\n'), undefined, 'text/csv');
      const { NODE_ENV } = process.env;
      try {
        process.env.NODE_ENV = 'production';
        expect(await w.write(run)).toBe('failed');
      } finally {
        process.env.NODE_ENV = NODE_ENV;
      }
      expect(w.alerts.capture.mock.calls[0][0].errorType).toBe('IMPORT_ARCHIVE_SECRET_MISSING');
      expect(await w.archives(run)).toEqual([]);
      expect(await w.write(run)).toBe('complete');
    });
  });

  it('una carga parcial y continuada: lo pendiente pasa a cargado, sin volver a leer ni a escribir el archivo', async () => {
    await withTwoStores(async (h) => {
      const options: HandlerOptions = {};
      const w = await world(h, options);
      const { run, job } = await w.products(h.a, 250);
      let page = 0;
      options.onPage = async () => {
        if (++page === 1) await w.env.redis.set(importCancelKey(run.public_id), '1', 'EX', 600);
      };
      expect(await w.env.runner.execute(job, JOB)).toBe('partial');
      expect(await w.write(run)).toBe('complete');
      expect(await w.states(run)).toEqual({ loaded: 100, archive_only: 150 });

      await w.env.redis.del(importCancelKey(run.public_id));
      await continueRun(h, run.id, 'j2');
      expect(await w.env.runner.execute({ ...job, kind: 'continue' } as ImportApplyJobData, 'j2')).toBe('completed');
      expect(await w.status(run)).toBe('pending');
      const commands: string[] = [];
      w.hooks.before = (name) => void commands.push(name);
      expect(await w.write(run)).toBe('complete');
      expect(commands).toEqual([]);
      expect(await w.states(run)).toEqual({ loaded: 250 });
    });
  });

  it('deshacer la carga marca sus filas «Carga deshecha»; la otra tienda y el contenido no cambian', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const mine = await w.products(h.a, 120);
      const theirs = await w.products(h.b, 20);
      for (const s of [mine, theirs]) {
        expect(await w.env.runner.execute(s.job, JOB)).toBe('completed');
        expect(await w.write(s.run)).toBe('complete');
      }
      const before = w.stored(mine.run, mine.source, 's1');

      // The end of an undo: its items, and the run through the real move.
      const store = new PrismaImportRevertStore();
      const own = { run_id: mine.run.id, store_id: h.a.store_id };
      await h.tx.import_run_items.updateMany({ where: own, data: { revert_status: 'reverted' } });
      await h.tx.import_runs.updateMany({ where: { id: mine.run.id, store_id: h.a.store_id }, data: { status: 'reverting', apply_job_id: 'r1' } });
      const row = await h.tx.import_runs.findFirstOrThrow({ where: { id: mine.run.id, store_id: h.a.store_id } });
      expect(await store.moveRun(h.tx as any, row as any, { status: 'reverting', job_id: 'r1' }, { status: 'reverted' }, new Date())).not.toBeNull();
      expect(await w.status(mine.run)).toBe('pending');
      expect(await w.write(mine.run)).toBe('complete');

      expect(await w.states(mine.run)).toEqual({ reverted: 120 });
      expect(await w.states(theirs.run)).toEqual({ loaded: 20 });
      expect(w.stored(mine.run, mine.source, 's1')).toEqual(before);
    });
  });

  it('una fila suprimida (u6-14) sigue suprimida aunque cambie el resultado de la carga', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const { run, job } = await w.products(h.a, 5);
      await w.env.runner.execute(job, JOB);
      await w.write(run);
      const [archive] = await w.archives(run);
      await h.tx.import_archive_entries.updateMany({ where: { archive_id: archive.id, row_number: 3 }, data: { state: 'erased' } });
      await h.tx.import_runs.updateMany({ where: { id: run.id, store_id: run.store_id }, data: { archive_status: 'pending' } });
      expect(await w.write(run)).toBe('complete');
      expect(await w.states(run)).toEqual({ loaded: 4, erased: 1 });
    });
  });

  it('el reintento no crea otro archivo: cambia el estado de esas filas en el de su importación', async () => {
    await withTwoStores(async (h) => {
      const options: HandlerOptions = { failSku: 'W-2' };
      const w = await world(h, options);
      const { run, job } = await w.products(h.a, 5);
      expect(await w.env.runner.execute(job, JOB)).toBe('completed');
      expect(await w.write(run)).toBe('complete');
      const [archive] = await w.archives(run);
      expect((await w.entries(archive.id)).map((e) => e.state)).toEqual(['loaded', 'archive_only', 'loaded', 'loaded', 'loaded']);

      const { public_id } = await w.as(h.a, () => w.env.control.retryErrors(run.public_id));
      const child = await h.tx.import_runs.findFirstOrThrow({ where: { public_id, store_id: h.a.store_id } });
      options.failSku = undefined;
      await h.tx.$executeRawUnsafe(`UPDATE import_staging_rows SET status = 'valid', errors = '[]'::jsonb, action = 'create' WHERE run_id = $1`, child.id);
      await h.tx.$executeRawUnsafe(`UPDATE import_runs SET status = 'queued', apply_job_id = 'j3' WHERE id = $1`, child.id);
      expect(await w.env.runner.execute({ ...job, run_id: child.id, public_id }, 'j3')).toBe('completed');
      expect(await w.write(child as any)).toBe('complete');

      expect(await w.archives(child as any)).toEqual([]);
      const after = await w.entries(archive.id);
      expect(after.map((e) => e.state)).toEqual(['loaded', 'loaded', 'loaded', 'loaded', 'loaded']);
      const outcome = await h.tx.import_row_outcomes.findFirstOrThrow({ where: { run_id: child.id, store_id: h.a.store_id, row_number: 2 } });
      expect(after[1]).toMatchObject({ reason: null, entity: outcome.entity, entity_id: outcome.entity_id });
    });
  });

  it('un archivo corregido: se archiva el corregido, no el que reemplazó', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const { run, source } = await w.loaded(h.a, 'v1.csv', Buffer.from('sku\nVIEJO-1\n'), undefined, 'text/csv');
      await h.tx.import_row_outcomes.deleteMany({ where: { run_id: run.id, store_id: run.store_id } });
      await h.tx.import_tables.updateMany({ where: { run_id: run.id, store_id: run.store_id }, data: { status: 'skipped', decided_by: { replaced_by: source + 1 } } });
      expect(await w.write(run)).toBe('complete');
      expect(await w.archives(run)).toEqual([]);
    });
  });

  it('dividida en 2: cada parte archiva sus filas y entre las dos está cada una una sola vez', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const body = Buffer.from(['sku;nombre', ...Array.from({ length: 10 }, (_, i) => `A-${i + 1};Producto ${i + 1}`)].join('\n'));
      const split_group_id = '00000000-0000-4000-8000-000000000602';
      const parts: { run: RunRef; source: number }[] = [];
      for (const [i, other_part] of [[{ from: 8, to: 11 }], [{ from: 2, to: 7 }]].entries()) {
        const part = await w.loaded(h.a, 'productos.csv', body, undefined, 'text/csv');
        const own = { run_id: part.run.id, store_id: h.a.store_id };
        await h.tx.import_runs.updateMany({ where: { id: part.run.id, store_id: h.a.store_id }, data: { split_group_id, split_part: i + 1 } });
        await h.tx.import_tables.updateMany({
          where: own,
          data: { row_ledger: { received: i === 0 ? 6 : 4, first_row: 2, last_row: 11, discarded: [], other_part } },
        });
        await h.tx.import_row_outcomes.deleteMany({ where: { ...own, row_number: { gte: other_part[0].from, lte: other_part[0].to } } });
        parts.push(part);
      }
      for (const { run } of parts) expect(await w.write(run)).toBe('complete');
      expect(parts.map(({ run, source }) => w.stored(run, source, 's1').rows.map((r) => r.n))).toEqual([[2, 3, 4, 5, 6, 7], [8, 9, 10, 11]]);
      expect(await Promise.all(parts.map(({ run }) => w.states(run)))).toEqual([{ loaded: 6 }, { loaded: 4 }]);
      for (const { run, source } of parts) expect(w.stored(run, source, 's1').columns).toEqual(['sku', 'nombre']);
    });
  });

  it('dividida en 2 por tablas: la fila que sobra debajo de la última la guarda la parte que tiene esa tabla', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const far = [...Array.from({ length: 204 }, () => ''), 'nota al margen'];
      const lines = [['sku', 'nombre'], ['A-1', 'Uno'], ['A-2', 'Dos'], [], ['código', 'costo'], ['A-1', '10'], ['A-2', '20'], far];
      const body = Buffer.from(lines.map((l) => l.join(';')).join('\n'));
      const split_group_id = '00000000-0000-4000-8000-000000000603';
      const parts: { run: RunRef; source: number }[] = [];
      for (const [i, [table_key, first_row]] of ([['s1', 2], ['s1-t2', 6]] as const).entries()) {
        const part = await w.loaded(h.a, 'x.csv', Buffer.from('x\n1\n'), undefined, 'text/csv');
        const own = { run_id: part.run.id, store_id: h.a.store_id };
        await w.keep(part.run, part.source, 'productos.csv', body, 'text/csv');
        await h.tx.import_runs.updateMany({ where: { id: part.run.id, store_id: h.a.store_id }, data: { split_group_id, split_part: i + 1 } });
        await h.tx.import_tables.updateMany({ where: own, data: { table_key, row_ledger: { received: 2, first_row, last_row: first_row + 1, discarded: [] } } });
        await h.tx.import_row_outcomes.deleteMany({ where: own });
        parts.push(part);
      }
      for (const { run } of parts) expect(await w.write(run)).toBe('complete');
      const [one, two] = parts;
      expect(w.stored(one.run, one.source, 's1').rows.map((r) => r.n)).toEqual([2, 3]);
      const last = w.stored(two.run, two.source, 's1-t2').rows;
      expect(last.map((r) => r.n)).toEqual([6, 7, 8]);
      expect(last[2].c[204]).toBe('nota al margen');
    });
  });

  it('el dueño elimina el original mientras se archiva: lo que quedó a medias no dice «escribiendo» ni se alerta', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const body = Buffer.from(['sku', ...Array.from({ length: 1_200 }, (_, i) => `A-${i + 1}`)].join('\n'));
      const { run, source } = await w.loaded(h.a, 'productos.csv', body, undefined, 'text/csv');
      let puts = 0;
      w.hooks.before = async (name) => {
        if (name !== 'PutObjectCommand' || ++puts < 2) return;
        await h.tx.import_sources.updateMany({ where: { id: source, store_id: h.a.store_id }, data: { archive_deleted_at: new Date() } });
        throw new Error('NoSuchKey');
      };
      expect(await w.write(run)).toBe('complete');
      expect((await w.archives(run)).map((a) => a.status)).toEqual(['failed']);
      expect(w.alerts.capture).not.toHaveBeenCalled();
    });
  });

  it('varios registros de una fila, y los que ya no estaban al deshacer', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const { run } = await w.loaded(h.a, 'productos.csv', Buffer.from('sku\nA\nB\nC\nD\n'), (_k, n) => ({
        outcome: n === 5 ? 'unchanged' : 'created', entity: 'product', entity_id: n,
      }), 'text/csv');
      const { id: table_id } = await h.tx.import_tables.findFirstOrThrow({ where: { run_id: run.id, store_id: run.store_id } });
      const items: [number, string][] = [[2, 'reverted'], [2, 'blocked'], [3, 'reverted'], [3, 'not_applicable'], [4, 'not_applicable'], [5, 'not_applicable']];
      await h.tx.import_run_items.createMany({
        data: items.map(([entity_id, revert_status], i) => ({
          run_id: run.id, store_id: run.store_id, organization_id: run.organization_id, table_id, entity: 'product', entity_id, action: i % 2 ? 'stock_set' : 'created', revert_status,
        })),
      });
      expect(await w.write(run)).toBe('complete');
      const [archive] = await w.archives(run);
      // Something of the row stays → loaded; nothing does → undone; one that already was there → it still is.
      expect((await w.entries(archive.id)).map((e) => [e.row_number, e.state])).toEqual([[2, 'loaded'], [3, 'reverted'], [4, 'reverted'], [5, 'loaded']]);
    });
  });

  it('la categoría o el proveedor que la primera fila estrenó no son de esa fila; su inventario sí', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const { run, source } = await w.loaded(h.a, 'productos.csv', Buffer.from('sku\nA\nB\nC\n'), (_k, n) => ({ outcome: 'created', entity: 'products', entity_id: n }), 'text/csv');
      const { id: table_id } = await h.tx.import_tables.findFirstOrThrow({ where: { run_id: run.id, store_id: run.store_id } });
      const items: [number, string, number, string][] = [
        [2, 'products', 2, 'reverted'], [2, 'categories', 90, 'blocked'], [2, 'suppliers', 91, 'pending'],
        [3, 'products', 3, 'reverted'], [3, 'inventory_adjustments', 92, 'blocked'],
        [4, 'products', 4, 'reverted'], [4, 'inventory_adjustments', 93, 'reverted'],
      ];
      await h.tx.import_run_items.createMany({
        data: items.map(([row, entity, entity_id, revert_status]) => ({
          run_id: run.id, store_id: run.store_id, organization_id: run.organization_id, table_id, row_ref: `${source}:s1:${row}`, entity, entity_id, action: 'created', revert_status,
        })),
      });
      expect(await w.write(run)).toBe('complete');
      const [archive] = await w.archives(run);
      expect((await w.entries(archive.id)).map((e) => [e.row_number, e.state])).toEqual([[2, 'reverted'], [3, 'loaded'], [4, 'reverted']]);
    });
  });

  it('si el worker muere 3 veces seguidas con el mismo archivo, se avisa y se sigue intentando', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const { run } = await w.loaded(h.a, 'productos.csv', Buffer.from('sku\nA-1\n'), undefined, 'text/csv');
      expect(await w.write(run, undefined, 3)).toBe('complete');
      expect(w.alerts.capture.mock.calls.map(([a]) => [a.errorType, a.storeId])).toEqual([['IMPORT_ARCHIVE_INTERRUPTED', h.a.store_id]]);
      await h.tx.import_runs.updateMany({ where: { id: run.id, store_id: run.store_id }, data: { archive_status: 'pending' } });
      expect(await w.write(run, undefined, 2)).toBe('complete');
      expect(w.alerts.capture).toHaveBeenCalledTimes(1);
    });
  });

  it('el dueño ya eliminó el original: no queda nada por leer ni una falla que se repita', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const { run, source } = await w.loaded(h.a, 'productos.csv', Buffer.from('sku\nA-1\n'), undefined, 'text/csv');
      await h.tx.import_sources.updateMany({ where: { id: source, store_id: h.a.store_id }, data: { archive_deleted_at: new Date() } });
      expect(await w.write(run)).toBe('complete');
      expect(await w.archives(run)).toEqual([]);
      expect(w.alerts.capture).not.toHaveBeenCalled();
    });
  });

  it('si el original trae menos filas de las recibidas, falla y avisa: nunca dice completo', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const { run, source } = await w.loaded(h.a, 'productos.csv', Buffer.from('sku\nA-1\nA-2\nA-3\n'), undefined, 'text/csv');
      await w.keep(run, source, 'productos.csv', Buffer.from('sku\nA-1\n'), 'text/csv');
      expect(await w.write(run)).toBe('failed');
      expect(await w.status(run)).toBe('failed');
      expect(w.alerts.capture.mock.calls[0][0].message).toContain('IMPORT_ARCHIVE_ROW_COUNT');
    });
  });

  it('un PDF con el staging ya purgado: las mismas filas de su copia, con su página, sin leerlo otra vez; si quedó una página sin leer, también el original', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      for (const pages_pending of [[], [3]]) {
        const { run, source } = await w.loaded(h.a, 'productos.csv', Buffer.from('x\n1\n'), undefined, 'text/csv');
        const own = { run_id: run.id, store_id: h.a.store_id, organization_id: h.a.organization_id };
        await w.keep(run, source, 'factura.pdf', Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n'), 'application/pdf');
        await h.tx.import_row_outcomes.deleteMany({ where: { run_id: run.id, store_id: h.a.store_id } });
        await h.tx.import_tables.deleteMany({ where: { run_id: run.id, store_id: h.a.store_id } });
        const lines = Array.from({ length: 620 }, (_, i) => ({
          table_key: 'ai-p1', row_number: i + 1, page: i < 400 ? 1 : 2, headers: ['Código', 'Precio'], cells: [`F-${i + 1}`, String(1000 + i)],
        }));
        const archive_rows_key = importRowsArchiveKey(run, source);
        w.bucket.seed(archive_rows_key, gzipSync(lines.map((l) => `${JSON.stringify(l)}\n`).join('')), 'application/gzip');
        await h.tx.import_sources.updateMany({ where: { id: source, store_id: h.a.store_id }, data: { archive_rows_key, pages_pending, pages_total: 3 } });
        // As the purge leaves it: no headers in the columns and no staging.
        await h.tx.import_tables.create({
          data: { ...own, source_id: source, table_key: 'ai-p1', locator: 'pág. 1', status: 'ready', target_key: 'products', column_map: [], row_ledger: { received: 620, first_row: 1, last_row: 620, discarded: [] } },
        });
        await h.tx.import_row_outcomes.createMany({
          data: lines.map((l) => ({ ...own, source_id: source, table_key: 'ai-p1', row_number: l.row_number, outcome: 'created' })),
        });
        expect(await h.tx.import_staging_rows.count({ where: { run_id: run.id, store_id: h.a.store_id } })).toBe(0);

        expect(await w.write(run)).toBe('complete');
        const kept = w.stored(run, source, 'ai-p1');
        expect(kept.columns).toEqual(['Código', 'Precio']);
        expect(kept.rows).toEqual(lines.map((l) => ({ n: l.row_number, c: l.cells, p: l.page })));
        expect((await w.archives(run)).map((a) => [a.table_key, a.row_count])).toEqual([['ai-p1', 620], ...(pages_pending.length ? [['original', 1]] : [])]);
        expect((await w.states(run)).loaded).toBe(620);
      }
    });
  });

  it.each([
    ['todas leídas', [['saved', [1, 2]]], false],
    ['una dejada por fuera sin leerla', [['saved', [1]], ['excluded', [2]]], true],
    ['una cuyo último lote falló', [['saved', [1]], ['failed', [2]]], true],
    ['una leída y después excluida', [['saved', [1, 2]], ['excluded', [2]]], true],
    ['una excluida y después leída', [['excluded', [2]], ['saved', [1, 2]]], false],
    ['un lote que se dividió y sus mitades leídas', [['excluded', [1, 2], { split: true }], ['saved', [1]], ['saved', [2]]], false],
    ['una cuyo último lote nunca terminó', [['saved', [1]], ['in_flight', [2]]], true],
    ['una releída sin suerte: queda lo que tenía', [['saved', [1, 2]], ['failed', [2], { mode: 'reread' }]], false],
  ] as [string, [string, number[], object?][], boolean][])('un PDF con %s: el original aparte solo si quedó algo sin leer', async (_what, batches, original) => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const { run, source } = await w.loaded(h.a, 'productos.csv', Buffer.from('x\n1\n'), undefined, 'text/csv');
      const own = { run_id: run.id, store_id: h.a.store_id, organization_id: h.a.organization_id };
      await w.keep(run, source, 'factura.pdf', Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n'), 'application/pdf');
      await h.tx.import_row_outcomes.deleteMany({ where: { run_id: run.id, store_id: h.a.store_id } });
      await h.tx.import_tables.deleteMany({ where: { run_id: run.id, store_id: h.a.store_id } });
      const archive_rows_key = importRowsArchiveKey(run, source);
      w.bucket.seed(archive_rows_key, gzipSync(`${JSON.stringify({ table_key: 'ai-p1', row_number: 1, page: 1, headers: ['Código'], cells: ['A-1'] })}\n`), 'application/gzip');
      const ai_batches = batches.map(([status, pages, more], i) => ({ status, pages, mode: 'image', dedup_id: `b${i}`, estimate: 1, tokens_in: 0, tokens_out: 0, calls: 1, ...more }));
      await h.tx.import_sources.updateMany({ where: { id: source, store_id: h.a.store_id }, data: { archive_rows_key, pages_total: 2, ai_batches } });
      await h.tx.import_tables.create({
        data: { ...own, source_id: source, table_key: 'ai-p1', locator: 'pág. 1', status: 'ready', target_key: 'products', column_map: [], row_ledger: { received: 1, first_row: 1, last_row: 1, discarded: [] } },
      });
      await h.tx.import_row_outcomes.create({ data: { ...own, source_id: source, table_key: 'ai-p1', row_number: 1, outcome: 'created' } });
      expect(await w.write(run)).toBe('complete');
      expect((await w.archives(run)).map((x) => [x.table_key, x.status])).toEqual([['ai-p1', 'complete'], ...(original ? [['original', 'complete']] : [])]);
    });
  });

  it('un JSON cuyo NIT, fecha y total aparecen después de la fila 500: esas filas también se encuentran', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const records = Array.from({ length: 1_300 }, (_, i) => ({
        sku: `A-${i + 1}`,
        ...(i >= 1_100 ? { nit: '900.123.456-7', fecha: '2026-11-30', total: 1_500 + i } : {}),
      }));
      const { run } = await w.loaded(h.a, 'ventas.json', Buffer.from(JSON.stringify(records)), undefined, 'application/json');
      expect(await w.write(run)).toBe('complete');
      const [archive] = await w.archives(run);
      const entries = await w.entries(archive.id);
      expect(entries).toHaveLength(1_300);
      const hmac = importDocumentHmac(importArchiveSecret()!, h.a.store_id, '900123456');
      expect(entries.filter((e) => e.document_hmac === hmac)).toHaveLength(200);
      const last = entries.at(-1)!;
      expect([last.entry_date?.toISOString().slice(0, 10), Number(last.total)]).toEqual(['2026-11-30', 2_799]);
      expect(entries[0]).toMatchObject({ document_hmac: null, entry_date: null, total: null });
    });
  });

  it('un archivo que deja de poderse leer a mitad: su tabla no queda «escribiendo», y el original lleva a él', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const { run } = await w.loaded(h.a, 'productos.csv', Buffer.from('sku\nA-1\n'), undefined, 'text/csv');
      await h.tx.import_row_outcomes.deleteMany({ where: { run_id: run.id, store_id: run.store_id } });
      await h.tx.import_tables.deleteMany({ where: { run_id: run.id, store_id: run.store_id } });
      const writer = w.writer();
      const rows = Array.from({ length: 600 }, (_, i) => ({ n: i + 1, c: [`A-${i}`] }));
      jest.spyOn((writer as any).reader, 'original').mockResolvedValue({
        left_out: false,
        free_text: false,
        async *[Symbol.asyncIterator]() {
          yield { raw_key: 's1', locator: 'Hoja 1', headers: null, rendered: false, rows, done: false };
          throw new ImportExtractError('unreadable', 'El archivo está dañado');
        },
      });
      expect(await writer.execute({ id: run.id, store_id: run.store_id })).toBe('complete');
      expect((await w.archives(run)).map((x) => [x.table_key, x.status])).toEqual([['original', 'complete']]);
      expect(w.bucket.liveKeys().filter((key) => key.includes('/tables/'))).toEqual([]);

      // Another change of its results does not read the file again.
      const commands: string[] = [];
      w.hooks.before = (name) => void commands.push(name);
      await h.tx.import_runs.updateMany({ where: { id: run.id, store_id: run.store_id }, data: { archive_status: 'pending' } });
      expect(await w.write(run)).toBe('complete');
      expect(commands).toEqual([]);
    });
  });

  /**
   * u6-36 · como dueño de una tienda, quiero que un archivo que no se puede
   * leer avise unas veces y se detenga, y que lo que sí se puede quede entero,
   * para confiar en lo que dice mi archivo histórico.
   */
  describe('los menores del archivo (u6-36)', () => {
    const again = (h: TwoStoreHarness, run: RunRef) =>
      h.tx.import_runs.updateMany({ where: { id: run.id, store_id: run.store_id }, data: { archive_status: 'pending' } });

    it('las páginas que el código real de «Excluir páginas» deja por fuera llevan al original', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const read = { mode: 'image', dedup_id: 'b0', estimate: 1, tokens_in: 0, tokens_out: 0, calls: 1, pages: [1, 2], status: 'saved' };
        const exclude = (batches: object[], pages: number[]) =>
          (ImportStagingService.prototype as any).excludedBatches('11111111-1111-4111-8111-111111111111', { id: 1, format_class: 'pdf' }, batches, new Set(pages));
        for (const [ai_batches, original] of [
          [[read], false],
          [exclude([read], [2]), true],
          [exclude([{ ...read, pages: [1] }, { ...read, dedup_id: 'b1', pages: [2], status: 'failed' }], [2]), true],
        ] as [object[], boolean][]) {
          const { run, source } = await w.loaded(h.a, 'productos.csv', Buffer.from('x\n1\n'), undefined, 'text/csv');
          await w.keep(run, source, 'factura.pdf', Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n'), 'application/pdf');
          const archive_rows_key = importRowsArchiveKey(run, source);
          w.bucket.seed(archive_rows_key, gzipSync(`${JSON.stringify({ table_key: 'ai-p1', row_number: 1, page: 1, headers: ['Código'], cells: ['A-1'] })}\n`), 'application/gzip');
          await h.tx.import_row_outcomes.deleteMany({ where: { run_id: run.id, store_id: run.store_id } });
          await h.tx.import_tables.updateMany({ where: { run_id: run.id, store_id: run.store_id }, data: { table_key: 'ai-p1', row_ledger: { received: 1, first_row: 1, last_row: 1, discarded: [] } } });
          await h.tx.import_sources.updateMany({ where: { id: source, store_id: run.store_id }, data: { archive_rows_key, pages_total: 2, ai_batches: ai_batches as any } });
          expect(await w.write(run)).toBe('complete');
          expect((await w.archives(run)).map((x) => x.table_key)).toEqual(['ai-p1', ...(original ? ['original'] : [])]);
        }
      });
    });

    it('el carácter nulo en un encabezado, en el nombre de la hoja y en el número: se archiva, y en S3 la celda queda como vino', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const { run, source } = await w.loaded(h.a, 'ventas.csv', Buffer.from('Fac~tura;NIT;Nota \nFV-~120;900123456;a~b\n'), undefined, 'text/csv');
        const writer = w.writer();
        const real = (writer as any).reader.original.bind((writer as any).reader);
        jest.spyOn((writer as any).reader, 'original').mockImplementation(async (...args: any[]) => {
          const parts = await real(...args);
          return {
            left_out: false, free_text: false,
            async *[Symbol.asyncIterator]() {
              // A workbook gives it («_x0000_»); a CSV with one is no text file.
              for await (const part of parts) {
                const rows = part.rows.map((row: any) => ({ ...row, c: row.c.map((cell: string) => cell.replaceAll('~', '\u0000')) }));
                yield { ...part, rows, locator: 'Ven\u0000tas \ud83d' };
              }
            },
          };
        });
        expect(await writer.execute({ id: run.id, store_id: run.store_id })).toBe('complete');
        const [archive] = await w.archives(run);
        expect([archive.name, (archive.columns as any[]).map((c) => c.name)]).toEqual(['Ventas ', ['Factura', 'NIT', 'Nota']]);
        expect((await w.entries(archive.id))[0]).toMatchObject({
          document_number: 'FV-120', document_hmac: importDocumentHmac(importArchiveSecret()!, h.a.store_id, '900123456'),
        });
        expect(w.stored(run, source, 's1').rows[0].c).toEqual(['FV-\u0000120', '900123456', 'a\u0000b']);
      });
    });

    it('un Excel guarda lo que muestra y, aparte, el número que no muestra entero; un trozo de antes se lee igual', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const sheet = XLSX.utils.aoa_to_sheet([['sku', 'Total', 'margen', 'oculto'], ...Array.from({ length: 600 }, (_, i) => [`A-${i}`, 1234.5678, 0.12345, 7 + i])]);
        for (let r = 2; r <= 601; r += 1) {
          sheet[`B${r}`].z = '#,##0';
          sheet[`C${r}`].z = '0%';
          sheet[`D${r}`].z = ';;;';
        }
        const book = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(book, sheet, 'Ventas');
        const body = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
        const { run, source } = await w.loaded(h.a, 'ventas.xlsx', body);
        // The first chunk was written by the version without the field.
        let asked = 0;
        expect(await w.write(run, () => ++asked > 0)).toBe('chained');
        const key = importArchiveChunkKey(run, source, 's1', 0);
        const [first, ...old] = gunzipSync(w.bucket.versionsOf(key).at(-1)!.body!).toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
        expect(old[0]).toEqual({ n: 2, c: ['A-0', '1,235', '12%'], r: { 1: '1234.5678', 2: '0.12345', 3: '7' } });
        w.bucket.seed(key, gzipSync([first, ...old.map(({ r: _r, ...row }) => row)].map((l) => `${JSON.stringify(l)}\n`).join('')), 'application/gzip');

        expect(await w.write(run)).toBe('complete');
        const { rows, columns } = w.stored(run, source, 's1');
        expect(columns).toEqual(['sku', 'Total', 'margen', 'oculto']);
        expect(rows).toHaveLength(600);
        expect(rows[0]).toEqual({ n: 2, c: ['A-0', '1,235', '12%'] });
        expect(rows[599]).toEqual({ n: 601, c: ['A-599', '1,235', '12%'], r: { 1: '1234.5678', 2: '0.12345', 3: '606' } });
        const [archive] = await w.archives(run);
        expect(new Set((await w.entries(archive.id)).map((e) => Number(e.total)))).toEqual(new Set([1235]));
      });
    });

    it('un original que no se puede leer se detiene en el tope con su motivo, no alerta más, y el otro archivo queda entero', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const body = Buffer.from('sku\nA-1\nA-2\nA-3\n');
        const { run, source } = await w.loaded(h.a, 'dañado.csv', body, undefined, 'text/csv');
        await w.keep(run, source, 'dañado 52123456.csv', Buffer.from('sku\nA-1\n'), 'text/csv');
        const other = await h.tx.import_sources.create({
          data: { run_id: run.id, store_id: run.store_id, organization_id: run.organization_id, file_name: 'x', sha256: sha(Buffer.from('x')), size_bytes: 1 },
        });
        await w.keep(run, other.id, 'nota.txt', Buffer.from('Buenas tardes, por favor enviar dos cajas de cafe para el lunes'), 'text/plain');

        for (let time = 1; time <= IMPORT_ARCHIVE_MAX_UNREADABLE + 2; time += 1) {
          expect(await w.write(run)).toBe('failed');
          expect(await w.status(run)).toBe('failed');
          expect(w.alerts.capture).toHaveBeenCalledTimes(Math.min(time, IMPORT_ARCHIVE_MAX_UNREADABLE));
        }
        expect(w.alerts.capture.mock.calls.at(-1)![0].message).toMatch(/no se intenta más .* El original sigue guardado\.$/);
        const mark = (await w.archives(run)).find((a) => a.source_id === source && a.table_key === 'original')!;
        expect([mark.status, mark.row_count, mark.name]).toEqual(['failed', IMPORT_ARCHIVE_MAX_UNREADABLE + 2, 'dañado ••••.csv']);
        expect((await w.entries(mark.id)).map((e) => [e.row_number, e.chunk, e.reason])).toEqual([[1, null, 'row_count']]);
        expect((await w.archives(run)).filter((a) => a.source_id === other.id).map((a) => [a.table_key, a.status])).toEqual([['original', 'complete']]);

        // The import changed: the count starts again.
        await again(h, run);
        expect(await w.write(run)).toBe('failed');
        expect((await w.archives(run)).find((a) => a.source_id === source && a.table_key === 'original')!.row_count).toBe(1);
        expect(w.alerts.capture).toHaveBeenCalledTimes(IMPORT_ARCHIVE_MAX_UNREADABLE + 1);

        // And once it can be read, nothing says that it could not.
        await w.keep(run, source, 'productos.csv', body, 'text/csv');
        expect(await w.write(run)).toBe('complete');
        expect((await w.archives(run)).filter((a) => a.source_id === source).map((a) => [a.table_key, a.status, a.row_count])).toEqual([['s1', 'complete', 3]]);
      });
    });

    it('S3 caído después de un original ilegible: la marca queda en duda, sin perder la cuenta, y vuelve con el intento que llega al final (u6-37)', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const body = Buffer.from('sku\nA-1\nA-2\n');
        const { run, source } = await w.loaded(h.a, 'productos.csv', body, undefined, 'text/csv');
        await w.keep(run, source, 'productos.csv', Buffer.from('sku\nA-1\n'), 'text/csv');
        const mark = async () => (await w.archives(run)).filter((a) => a.table_key === 'original').map((a) => [a.status, a.row_count]);
        for (let time = 0; time < 2; time += 1) await w.write(run);
        expect(await mark()).toEqual([['failed', 2]]);
        w.hooks.before = () => {
          throw new Error('S3 down');
        };
        expect(await w.write(run)).toBe('failed');
        expect(await mark()).toEqual([['pending', 2]]);
        w.hooks.before = undefined;
        expect(await w.write(run)).toBe('failed');
        expect(await mark()).toEqual([['failed', 3]]);
        // In doubt too, it goes away once the original is read.
        w.hooks.before = () => {
          throw new Error('S3 down');
        };
        await w.write(run);
        w.hooks.before = undefined;
        await w.keep(run, source, 'productos.csv', body, 'text/csv');
        expect(await w.write(run)).toBe('complete');
        expect(await mark()).toEqual([]);
      });
    });

    it('la base falla con un documento a medio registrar: no queda como uno que nadie puede leer (u6-37)', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const { run } = await w.loaded(h.a, 'productos.csv', Buffer.from('sku\nA-1\n'), undefined, 'text/csv');
        const other = await h.tx.import_sources.create({
          data: { run_id: run.id, store_id: run.store_id, organization_id: run.organization_id, file_name: 'x', sha256: sha(Buffer.from('x')), size_bytes: 1 },
        });
        await w.keep(run, other.id, 'nota.txt', Buffer.from('Buenas tardes, por favor enviar dos cajas de cafe para el lunes'), 'text/plain');
        const half = async () => (await w.archives(run)).filter((a) => a.table_key === 'original').map((a) => [a.status, a.row_count]);
        const insert = w.repo.insertEntries.bind(w.repo);
        const broken = jest.spyOn(w.repo, 'insertEntries').mockImplementation(async (...args) => {
          if (args[2][0]?.reason === IMPORT_ARCHIVE_NOT_FULLY_READ) throw new Error('database down');
          return insert(...args);
        });
        expect(await w.write(run)).toBe('failed');
        expect(await half()).toEqual([['pending', 0]]);
        broken.mockRestore();
        // The worker died there, and S3 cuts the next one.
        await h.tx.import_archives.updateMany({ where: { run_id: run.id, store_id: run.store_id, table_key: 'original' }, data: { status: 'writing' } });
        await h.tx.import_archives.updateMany({ where: { run_id: run.id, store_id: run.store_id, table_key: 's1' }, data: { status: 'writing' } });
        w.hooks.before = () => {
          throw new Error('S3 down');
        };
        expect(await w.write(run)).toBe('failed');
        expect(await half()).toEqual([['pending', 0]]);
        w.hooks.before = undefined;
        expect(await w.write(run)).toBe('complete');
        expect(await half()).toEqual([['complete', 1]]);
      });
    });

    it('con un archivo ilegible, los estados también ceden el turno y la falla se anota una sola vez por pasada (u6-12)', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const { run, source } = await w.loaded(h.a, 'productos.csv', Buffer.from(['sku', ...Array.from({ length: 12_000 }, (_, i) => `A-${i + 1}`)].join('\n')), undefined, 'text/csv');
        // Another file of the same import, whose original is not there.
        const lost = await h.tx.import_sources.create({
          data: { run_id: run.id, store_id: run.store_id, organization_id: run.organization_id, file_name: 'perdido.csv', sha256: sha(Buffer.from('y')), size_bytes: 1 },
        });
        await w.keep(run, lost.id, 'perdido.csv', Buffer.from('sku\nB-1\n'), 'text/csv');
        await h.tx.import_sources.updateMany({ where: { id: lost.id, store_id: run.store_id }, data: { archive_key: `${importSourceArchiveKey(run, lost.id)}-perdido` } });
        expect(await w.write(run)).toBe('failed');
        const failures = async () => (await w.archives(run)).filter((a) => a.source_id === lost.id).map((a) => [a.status, a.row_count]);
        expect(await failures()).toEqual([['failed', 1]]);

        await h.tx.import_row_outcomes.updateMany({ where: { run_id: run.id, store_id: run.store_id }, data: { outcome: 'excluded' } });
        await h.tx.import_runs.updateMany({ where: { id: run.id, store_id: run.store_id }, data: { archive_status: 'pending' } });
        const writer = w.writer();
        const turn = () => writer.execute({ id: run.id, store_id: run.store_id }, () => true);
        const seen: string[] = [];
        for (let i = 0; i < 6 && seen.at(-1) !== 'failed'; i += 1) seen.push(await turn());
        expect(seen).toEqual(['chained', 'chained', 'failed']);
        // The import changed, so the count starts again: three turns, one note.
        expect(await failures()).toEqual([['failed', 1]]);
        // With the entry that says why the other file could not be read.
        expect(await w.states(run)).toMatchObject({ archive_only: 12_001 });
        expect(await w.archives(run)).toContainEqual(expect.objectContaining({ source_id: source, status: 'complete', row_count: 12_000 }));
      });
    });

    // Each one leaves its own tables as they are: what an earlier test left does not count.
    it.each<[string, (load: (rows: number) => Promise<unknown>, tx: any) => Promise<unknown>]>([
      ['nada', async () => undefined],
      // The pages of the load stay, with rows nobody sees: the statistics say 0 of a table that is not empty.
      ['los restos de una carga que se deshizo', async (load, tx) => {
        await tx.$executeRawUnsafe('SAVEPOINT leftovers');
        await load(50_000);
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT leftovers');
      }],
      ['otras 20 importaciones', async (load) => {
        for (let i = 0; i < 20; i++) await load(5_000);
      }],
    ])('50.000 filas cargadas después de las últimas estadísticas, que solo conocen %s: cada tramo escribe sus estados en menos de 15 segundos (u6-37)', async (before, prepare) => {
      await withTwoStores(async (h) => {
        const ROWS = 50_000;
        const w = await world(h);
        const load = async (rows: number) => {
          const { run, source } = await w.loaded(
            h.a, 'productos.csv', Buffer.from(`sku\n${Array.from({ length: rows }, (_, i) => `A-${i}`).join('\n')}\n`),
            (_k, n) => (n % 10 === 0 ? { outcome: 'error', failure_code: 'price_invalid' } : { outcome: 'created', entity: 'products', entity_id: n }), 'text/csv',
          );
          const { id: table_id } = await h.tx.import_tables.findFirstOrThrow({ where: { run_id: run.id, store_id: run.store_id } });
          await h.tx.$executeRawUnsafe(
            `INSERT INTO import_staging_rows (run_id, store_id, organization_id, table_id, row_ref, row_number, action, status, updated_at)
             SELECT run_id, store_id, organization_id, $2::bigint, $3::int || ':s1:' || row_number, row_number, 'create', 'valid', now() FROM import_row_outcomes WHERE run_id = $1`,
            run.id, table_id, source,
          );
          await h.tx.$executeRawUnsafe(
            `INSERT INTO import_run_items (run_id, store_id, organization_id, table_id, row_ref, entity, entity_id, action, revert_status)
             SELECT run_id, store_id, organization_id, $2::bigint, $3::int || ':s1:' || row_number, entity, entity_id, 'created', CASE WHEN row_number % 7 = 0 THEN 'reverted' ELSE 'pending' END
             FROM import_row_outcomes WHERE run_id = $1 AND outcome = 'created'`,
            run.id, table_id, source,
          );
          return run;
        };
        await prepare(load, h.tx);
        // The statistics know nothing of what is loaded next; in this transaction no autovacuum brings them up to date.
        for (const table of ['import_archives', 'import_archive_entries', 'import_row_outcomes', 'import_staging_rows', 'import_run_items']) await h.tx.$executeRawUnsafe(`ANALYZE ${table}`);
        const run = await load(ROWS);
        const took: number[] = [];
        const stretch = (w.repo as any).syncStretch.bind(w.repo);
        jest.spyOn(w.repo as any, 'syncStretch').mockImplementation(async (...args: unknown[]) => {
          const start = performance.now();
          await stretch(...args);
          took.push(Math.round(performance.now() - start));
        });
        // A plan that compares every row with every row is cut, not waited for.
        await h.tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '15s'`);
        expect(await w.write(run)).toBe('complete');
        process.stdout.write(`[u6-37] 50.000 filas sin estadísticas (${before}), ms por tramo: ${JSON.stringify(took)}\n`);
        expect(took).toHaveLength(10);
        expect(Math.max(...took)).toBeLessThan(15_000);

        const [archive] = await w.archives(run);
        const wrong = (await w.entries(archive.id)).filter(({ row_number: n, state, reason }) =>
          n % 10 === 0 ? state !== 'archive_only' || reason !== 'price_invalid' : state !== (n % 7 === 0 ? 'reverted' : 'loaded') || reason !== null,
        );
        expect(wrong).toEqual([]);
      });
    }, 600_000);

    it('el nombre del tercero queda como una huella por palabra, y el vendedor no (u6-37)', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const { run } = await w.loaded(h.a, 'ventas.csv', Buffer.from('Factura;Cliente;Vendedor\nFV-1;Laura Gómez;Ana Ruiz\nFV-2;;Ana Ruiz\n'), undefined, 'text/csv');
        expect(await w.write(run)).toBe('complete');
        const [archive] = await w.archives(run);
        const entries = await w.entries(archive.id);
        expect(entries[0].name_hmacs).toEqual(importNameHmacs(importArchiveSecret()!, h.a.store_id, ['laura', 'gomez']));
        expect(entries[1].name_hmacs).toEqual([]);
        expect(JSON.stringify(entries, (_, v) => (typeof v === 'bigint' ? String(v) : v))).not.toMatch(/laura|g[oó]mez|ruiz/i);
      });
    });

    it('si lo que falta es el original, la alerta del tope no dice que sigue guardado', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const { run, source } = await w.loaded(h.a, 'productos.csv', Buffer.from('sku\nA-1\n'), undefined, 'text/csv');
        // Nobody left a copy there.
        await h.tx.import_sources.updateMany({ where: { id: source, store_id: run.store_id }, data: { archive_key: `${importSourceArchiveKey(run, source)}-perdido` } });
        for (let time = 0; time < IMPORT_ARCHIVE_MAX_UNREADABLE; time += 1) expect(await w.write(run)).toBe('failed');
        const { message } = w.alerts.capture.mock.calls.at(-1)![0];
        expect(message).toContain('no se intenta más');
        expect(message).toContain('no está en su lugar');
        expect(message).not.toContain('sigue guardado');
      });
    });

    it('si el dueño elimina un original que no se podía leer, el archivo se cierra y nada dice que falló', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const remove = (source: number) =>
          h.tx.import_sources.updateMany({ where: { id: source, store_id: h.a.store_id }, data: { archive_deleted_at: new Date() } });
        // Before the cap, at the cap, and while it is being read.
        for (const [times, meanwhile] of [[2, false], [IMPORT_ARCHIVE_MAX_UNREADABLE, false], [2, true]] as const) {
          const { run, source } = await w.loaded(h.a, 'productos.csv', Buffer.from('sku\nA-1\nA-2\n'), undefined, 'text/csv');
          await w.keep(run, source, 'productos.csv', Buffer.from('sku\nA-1\n'), 'text/csv');
          for (let time = 0; time < times; time += 1) expect(await w.write(run)).toBe('failed');
          expect((await w.archives(run)).map((a) => [a.table_key, a.status, a.row_count])).toContainEqual(['original', 'failed', times]);
          if (meanwhile) {
            w.hooks.before = async (name) => {
              if (name === 'GetObjectCommand') await remove(source);
            };
          } else await remove(source);
          expect(await w.write(run)).toBe('complete');
          w.hooks.before = undefined;
          expect((await w.archives(run)).filter((a) => a.table_key === 'original')).toEqual([]);
          expect(await w.status(run)).toBe('complete');
        }
      });
    });

    it('S3 caído más veces que el tope no cuenta: se sigue intentando y termina', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const { run } = await w.loaded(h.a, 'productos.csv', Buffer.from('sku\nA-1\n'), undefined, 'text/csv');
        w.hooks.before = () => {
          throw new Error('S3 down');
        };
        for (let time = 0; time < IMPORT_ARCHIVE_MAX_UNREADABLE + 3; time += 1) expect(await w.write(run)).toBe('failed');
        expect((await w.archives(run)).filter((a) => a.table_key === 'original')).toEqual([]);
        w.hooks.before = undefined;
        expect(await w.write(run)).toBe('complete');
        expect(await w.states(run)).toEqual({ loaded: 1 });
      });
    });

    it('al escribir los estados también se detiene entre tramos, y el siguiente turno los termina', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const body = Buffer.from(['sku', ...Array.from({ length: 12_000 }, (_, i) => `A-${i + 1}`)].join('\n'));
        const { run } = await w.loaded(h.a, 'productos.csv', body, undefined, 'text/csv');
        expect(await w.write(run)).toBe('complete');
        await h.tx.import_row_outcomes.updateMany({ where: { run_id: run.id, store_id: run.store_id }, data: { outcome: 'excluded' } });
        await again(h, run);
        const writer = w.writer();
        const turn = () => writer.execute({ id: run.id, store_id: run.store_id }, () => true);
        expect(await turn()).toBe('chained');
        expect(await w.status(run)).toBe('writing');
        expect(await w.states(run)).toEqual({ archive_only: 5_000, loaded: 7_000 });
        // Even if every turn only has time for one, it ends.
        expect(await turn()).toBe('chained');
        expect(await w.states(run)).toEqual({ archive_only: 10_000, loaded: 2_000 });
        expect(await turn()).toBe('complete');
        expect(await w.states(run)).toEqual({ archive_only: 12_000 });

        // Its results change between two turns: what was already written is written again.
        const all = (outcome: string) => h.tx.import_row_outcomes.updateMany({ where: { run_id: run.id, store_id: run.store_id }, data: { outcome } });
        await all('created');
        await again(h, run);
        expect(await turn()).toBe('chained');
        await all('excluded');
        await again(h, run);
        expect([await turn(), await turn(), await turn()]).toEqual(['chained', 'chained', 'complete']);
        expect(await w.states(run)).toEqual({ archive_only: 12_000 });
        // A worker that never saw it starts over and leaves the same.
        await all('created');
        await again(h, run);
        expect(await turn()).toBe('chained');
        expect(await w.write(run)).toBe('complete');
        expect(await w.states(run)).toEqual({ loaded: 12_000 });
      });
    });

    it('ningún documento de una persona queda en claro en las dos tablas; los números de factura siguen saliendo', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const sheets: Record<string, string[][]> = {
          'Ventas 52_123_456': [['Factura', 'Total'], ['FV-1 - 52123456', '1'], ['PPT 5212345', '1'], ['PEP 912345678901234', '1'], ['PA AB123456', '1'], ['PPT N° 5212345', '1'], ['Cliente 52123456', '1'], ['FV-1 - 52-123-456', '1'], ['FV-120', '1']],
          'PPT 5212345': [['Documento externo', 'Total'], ['52123456', '1'], ['52123456 Ana', '1'], ['OC 45', '1']],
          'CC–52–123–456': [['Factura', 'CardCode'], ['52123456', '52123456']],
          Clientes: [['Factura', 'Código cliente'], ['52123456', '52123456'], ['SETP 990000001', '52123456']],
          Ids: [['Factura', 'Id Cliente'], ['FV-121', '52123456']],
        };
        const { run } = await w.loaded(h.a, 'libro 52_123_456.xlsx', bookOf(sheets));
        expect(await w.write(run)).toBe('complete');
        const text = async (table: string) => (await h.tx.$queryRawUnsafe<{ row: string }[]>(`SELECT t::text AS row FROM ${table} t`)).map((r) => r.row).join('\n');
        const all = `${await text('import_archives')}\n${await text('import_archive_entries')}`;
        for (const document of ['52123456', '52_123_456', '52-123-456', '52–123–456', '5212345', '912345678901234', 'AB123456']) expect(all).not.toContain(document);
        const entries = (await Promise.all((await w.archives(run)).map((a) => w.entries(a.id)))).flat();
        expect(entries.map((e) => e.document_number).filter(Boolean)).toEqual(['FV-120', 'OC 45', 'SETP 990000001', 'FV-121']);
        expect(entries.at(-1)!.document_hmac).toBe(importDocumentHmac(importArchiveSecret()!, h.a.store_id, '52123456'));
      });
    });
  });
});
