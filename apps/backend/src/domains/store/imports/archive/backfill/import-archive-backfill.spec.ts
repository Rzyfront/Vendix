/* eslint-disable @typescript-eslint/no-explicit-any */
// The real module pulls the email stack; the services only need `capture`.
jest.mock('../../../../../common/platform-alerts/platform-alert.service', () => ({
  PlatformAlertService: class PlatformAlertService {},
}));

import { gzipSync } from 'node:zlib';
import * as request from 'supertest';
import { RequestContextService } from '@common/context/request-context.service';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../../test/imports/two-store.harness';
import { importSourceArchiveKey } from '../../cleanup/import-archive-key';
import { SALES, SALES_TABLE, archiveQueryWorld, type KeptSheet } from '../import-archive-query.world-spec';
import { sha } from '../import-archive.world-spec';
import { importRowsArchiveKey } from '../import-rows-archive';
import { ImportArchiveBackfillRepository } from './import-archive-backfill.repository';
import { IMPORT_ARCHIVE_BACKFILL_OPEN, ImportArchiveBackfillService } from './import-archive-backfill.service';

/**
 * u6-16 · completar el archivo histórico de las importaciones anteriores
 * (odd/tasks/importador-universal.md §18.2; D21, S25), contra Postgres real.
 *
 * Como dueño que en enero importó el libro de su otro sistema, quiero
 * encontrar sus ventas en «Datos del sistema anterior» con todas sus filas y
 * por qué no se cargaron, sin volver a subir nada.
 *
 * Pasos en pantalla: Configuración → Importación inteligente → «Datos del
 * sistema anterior» → «Ventas» → las filas de enero, «Solo consulta».
 *
 * Real: the job, its repository, the writer, the routes that read. Doubles:
 * the bucket and the queue (its jobs are handed to the writer).
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_e2e npx jest … <this spec>
 */
type World = Awaited<ReturnType<typeof world>>;

const JANUARY = { archive_status: null, completed_at: new Date('2026-01-15T15:00:00Z') };
const salesOf = (n: number, prefix = 'FV'): KeptSheet => ({
  table: SALES_TABLE,
  result: () => ({ outcome: 'out_of_scope', failure_code: 'historical_sales' }),
  lines: [SALES, ...Array.from({ length: n }, (_, i) => [`${prefix}-${i + 1}`, '2025-03-01', '52123456', 'Laura Gómez', String(1000 + i), 'Ana'])],
});

async function world(h: TwoStoreHarness) {
  const w = await archiveQueryWorld(h);
  const jobs: { id: number; store_id: number }[] = [];
  const contexts: any[] = [];
  const queue = {
    enqueue: async (run: any) => {
      contexts.push(RequestContextService.asyncLocalStorage.getStore());
      jobs.push({ id: run.id, store_id: run.store_id });
      return true;
    },
  };
  const repo = new ImportArchiveBackfillRepository(w.prisma);
  const backfill = new ImportArchiveBackfillService(repo, queue as any);
  const warn = jest.fn();
  (backfill as any).logger = { log: jest.fn(), warn, error: jest.fn() };
  /** The worker takes what was asked for. */
  const work = async () => {
    const done: string[] = [];
    for (const job of jobs.splice(0)) done.push(await w.writer.execute(job));
    return done;
  };
  /** Everything the archive of a store has. */
  const kept = async (store: HarnessStore) =>
    (await h.tx.import_archives.findMany({ where: { store_id: store.store_id }, include: { entries: { orderBy: { row_number: 'asc' } } }, orderBy: { id: 'asc' } })) as any[];
  const statusOf = async (run: { id: number; store_id: number }) =>
    (await h.tx.import_runs.findFirstOrThrow({ where: { id: run.id, store_id: run.store_id } })).archive_status;
  return { ...w, jobs, contexts, queue, repo, backfill, warn, work: work, kept, statusOf };
}

async function within(fn: (w: World, h: TwoStoreHarness) => Promise<void>): Promise<void> {
  await withTwoStores(async (h) => {
    const w = await world(h);
    try {
      await fn(w, h);
    } finally {
      await w.app.close();
    }
  });
}

describeTwoStores('Archivo histórico · importaciones anteriores · Postgres (u6-16)', () => {
  jest.setTimeout(180_000);
  afterAll(() => closeTwoStoreHarness());

  it('las Ventas de enero salen en «Datos del sistema anterior» con todas sus filas y su motivo; repetir el trabajo no duplica nada', async () => {
    await within(async (w, h) => {
      const { run } = await w.load(h.a, [salesOf(1_200)], JANUARY);
      const http = () => request(w.app.getHttpServer());
      expect((await http().get('/api/store/imports/archive').expect(200)).body.data).toEqual([]);

      expect(await w.backfill.pass()).toEqual({ stores: 1, asked: 1, deleted_originals: 0 });
      expect(await w.work()).toEqual(['complete']);

      const [set, ...others] = (await http().get('/api/store/imports/archive').expect(200)).body.data;
      expect(others).toEqual([]);
      expect(set).toMatchObject({ label: 'Ventas históricas', row_count: 1_200, status: 'complete', columns: SALES, import: { public_id: run.public_id } });
      const found = (await http().post(`/api/store/imports/archive/${set.id}/entries`).send({ number: 'FV-1200' }).expect(200)).body;
      expect(found.meta.total).toBe(1);
      expect(found.data[0]).toMatchObject({ row_number: 1_201, state: 'archive_only' });
      const [archive] = await w.kept(h.a);
      expect(archive.entries).toHaveLength(1_200);
      expect(new Set(archive.entries.map((e: any) => `${e.state}:${e.reason}`))).toEqual(new Set(['archive_only:historical_sales']));

      const before = JSON.stringify(await w.kept(h.a), (_k, v) => (typeof v === 'bigint' ? String(v) : v));
      expect(await w.backfill.pass()).toEqual({ stores: 0, asked: 0, deleted_originals: 0 });
      expect(w.jobs).toEqual([]);
      // The same job delivered twice.
      expect(await w.writer.execute({ id: run.id, store_id: run.store_id })).toBe('skipped');
      expect(JSON.stringify(await w.kept(h.a), (_k, v) => (typeof v === 'bigint' ? String(v) : v))).toBe(before);
    });
  });

  it('dos trabajos a la vez piden cada importación una sola vez', async () => {
    await within(async (w, h) => {
      const { run } = await w.load(h.a, [salesOf(2)], JANUARY);
      const [seen] = await w.repo.due(h.a, 5);
      expect(seen.id).toBe(run.id);
      expect(await w.repo.ask(seen)).toBe(true);
      expect(await w.repo.ask(seen)).toBe(false);
    });
  });

  it('una foto y un PDF salen de la copia de sus filas, sin una sola llamada a la IA', async () => {
    await within(async (w, h) => {
      const photo = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]);
      const copies: string[] = [];
      const cases: [string, string, Buffer][] = [['foto.jpg', 'image/jpeg', photo], ['factura.pdf', 'application/pdf', Buffer.from('%PDF-1.4\n%%EOF\n')]];
      for (const [file_name, mime, body] of cases) {
        const { run, sources: [source] } = await w.load(h.a, [{ lines: [['x'], ['1']], table: { table_key: 'ai-p1', target_key: 'products' }, result: () => null }], JANUARY);
        const lines = Array.from({ length: 3 }, (_, i) => ({ table_key: 'ai-p1', row_number: i + 1, page: 1, headers: ['Código', 'Precio'], cells: [`F-${i + 1}`, '900'] }));
        const archive_key = importSourceArchiveKey(run, source);
        const archive_rows_key = importRowsArchiveKey(run, source);
        copies.push(archive_rows_key);
        w.bucket.seed(archive_key, body, mime);
        w.bucket.seed(archive_rows_key, gzipSync(lines.map((l) => `${JSON.stringify(l)}\n`).join('')), 'application/gzip');
        await h.tx.import_sources.updateMany({ where: { id: source, store_id: run.store_id }, data: { file_name, mime, sha256: sha(body), size_bytes: BigInt(body.length), archive_rows_key, pages_total: 1 } });
        await h.tx.import_tables.updateMany({ where: { run_id: run.id, store_id: run.store_id }, data: { column_map: [], row_ledger: { received: 3, first_row: 1, last_row: 3, discarded: [] } } });
        await h.tx.import_row_outcomes.createMany({
          data: lines.map((l) => ({ run_id: run.id, store_id: run.store_id, organization_id: run.organization_id, source_id: source, table_key: 'ai-p1', row_number: l.row_number, outcome: 'created' })),
        });
      }
      const read: string[] = [];
      w.hooks.before = (name, input) => {
        if (name === 'GetObjectCommand') read.push(input.Key);
      };
      // Every way out of the process: the job has no AI service, and nothing calls one.
      const fetched = jest.spyOn(globalThis, 'fetch');
      try {
        await w.backfill.pass();
        expect(await w.work()).toEqual(['complete', 'complete']);
        expect(fetched).not.toHaveBeenCalled();
      } finally {
        fetched.mockRestore();
      }
      // The original is only opened to know its format: it has no rows to give, they all come from the copy.
      expect(copies).toHaveLength(cases.length);
      expect(copies.every((key) => read.includes(key))).toBe(true);
      expect((await w.kept(h.a)).map((a) => [a.table_key, a.row_count, a.entries.map((e: any) => e.state)])).toEqual(
        cases.map(() => ['ai-p1', 3, ['loaded', 'loaded', 'loaded']]),
      );
    });
  });

  it('se corta a la mitad: otro proceso sigue con lo que falta, sin repetir ni perder filas', async () => {
    await within(async (w, h) => {
      const runs: { id: number }[] = [];
      for (let i = 0; i < IMPORT_ARCHIVE_BACKFILL_OPEN + 2; i += 1) runs.push((await w.load(h.a, [salesOf(i === 0 ? 1_200 : 2, `R${i}`)], JANUARY)).run);
      expect(await w.backfill.pass()).toMatchObject({ asked: IMPORT_ARCHIVE_BACKFILL_OPEN });
      // Its share is taken: nothing more until the worker frees it.
      expect(await w.backfill.pass()).toMatchObject({ stores: 1, asked: 0 });

      // The worker dies in the second chunk of the first one.
      let puts = 0;
      w.hooks.before = (name) => {
        if (name === 'PutObjectCommand' && (puts += 1) === 2) throw new Error('killed');
      };
      const [first] = w.jobs;
      expect(await w.writer.execute(first)).toBe('failed');
      w.hooks.before = undefined;

      // Another process: it only shares the database, the bucket and the queue.
      const another = new ImportArchiveBackfillService(new ImportArchiveBackfillRepository(w.prisma), w.queue as any);
      expect(await w.work()).toEqual(Array(IMPORT_ARCHIVE_BACKFILL_OPEN).fill('complete'));
      expect(await another.pass()).toMatchObject({ asked: 2 });
      expect(await w.work()).toEqual(['complete', 'complete']);
      expect(await another.pass()).toMatchObject({ stores: 0, asked: 0 });

      const kept = await w.kept(h.a);
      expect(kept.map((a) => [a.run_id, a.row_count, a.entries.length])).toEqual(
        expect.arrayContaining(runs.map((run, i) => [run.id, i === 0 ? 1_200 : 2, i === 0 ? 1_200 : 2])),
      );
      expect(kept).toHaveLength(runs.length);
      const big = kept.find((a) => a.run_id === runs[0].id);
      expect(big.entries.map((e: any) => e.row_number)).toEqual(Array.from({ length: 1_200 }, (_, i) => i + 2));
    });
  });

  it('un original que el dueño eliminó se salta y lo dice; el otro archivo de la misma importación queda completo', async () => {
    await within(async (w, h) => {
      const { run, sources } = await w.load(h.a, [salesOf(3), salesOf(2, 'OK')], JANUARY);
      const key = importSourceArchiveKey(run, sources[0]);
      await h.tx.import_sources.updateMany({ where: { id: sources[0], store_id: run.store_id }, data: { archive_deleted_at: new Date() } });
      const read: string[] = [];
      w.hooks.before = (name, input) => {
        if (name === 'GetObjectCommand') read.push(input.Key);
      };
      expect(await w.backfill.pass()).toEqual({ stores: 1, asked: 1, deleted_originals: 1 });
      expect(await w.work()).toEqual(['complete']);
      expect(read).not.toContain(key);

      const http = () => request(w.app.getHttpServer());
      const sets = (await http().get('/api/store/imports/archive').expect(200)).body.data;
      const gone = sets.find((s: any) => s.original.source_id === sources[0]);
      expect(gone).toMatchObject({ row_count: 1, status: 'complete', can_import: false, original: { available: false } });
      const [entry, ...more] = (await http().post(`/api/store/imports/archive/${gone.id}/entries`).send({}).expect(200)).body.data;
      expect(more).toEqual([]);
      expect(entry.detail).toBe('El archivo original se eliminó antes de guardar sus filas, así que aquí no hay datos para consultar.');
      expect(sets.find((s: any) => s.original.source_id === sources[1])).toMatchObject({ row_count: 2, status: 'complete' });
      expect(await w.backfill.pass()).toMatchObject({ stores: 0 });
      expect(await w.kept(h.a)).toHaveLength(2);
    });
  });

  it('dos tiendas: cada una con su contexto y sus filas; si una falla, la otra sigue', async () => {
    await within(async (w, h) => {
      const own = await w.load(h.a, [salesOf(2, 'A')], JANUARY);
      const other = await w.load(h.b, [salesOf(3, 'B')], JANUARY);
      const ask = w.repo.ask.bind(w.repo);
      const broken = jest.spyOn(w.repo, 'due').mockImplementationOnce(async () => {
        throw new Error('down');
      });
      expect(await w.backfill.pass()).toMatchObject({ stores: 2, asked: 1 });
      expect(w.warn).toHaveBeenCalledTimes(1);
      broken.mockRestore();
      expect(await w.backfill.pass()).toMatchObject({ stores: 1, asked: 1 });
      expect(w.contexts.map((c) => [c.store_id, c.organization_id, c.is_super_admin]).sort()).toEqual(
        [h.a, h.b].map((s) => [s.store_id, s.organization_id, false]).sort(),
      );
      expect(await w.work()).toEqual(['complete', 'complete']);
      expect((await w.kept(h.a)).map((a) => [a.run_id, a.row_count])).toEqual([[own.run.id, 2]]);
      expect((await w.kept(h.b)).map((a) => [a.run_id, a.row_count])).toEqual([[other.run.id, 3]]);
      // The id of a run of another store asks for nothing.
      const { run } = await w.load(h.b, [salesOf(1, 'C')], JANUARY);
      expect(await ask({ ...run, store_id: h.a.store_id } as any)).toBe(false);
      expect(await w.statusOf(run)).toBeNull();
    });
  });

  it('no toca lo que no terminó, lo descartado, lo que nunca guardó su original ni lo que ya tiene su archivo', async () => {
    await within(async (w, h) => {
      await w.load(h.a, [salesOf(1)], { ...JANUARY, status: 'applying' });
      await w.load(h.a, [salesOf(1)], { ...JANUARY, status: 'cancelled' });
      await w.load(h.a, [salesOf(1)], { ...JANUARY, archive_status: 'complete' });
      const { run } = await w.load(h.a, [salesOf(1)], JANUARY);
      await h.tx.import_sources.updateMany({ where: { run_id: run.id, store_id: run.store_id }, data: { archived_at: null, archive_key: null } });
      expect(await w.backfill.pass()).toEqual({ stores: 0, asked: 0, deleted_originals: 0 });
      expect(w.jobs).toEqual([]);
    });
  });
});
