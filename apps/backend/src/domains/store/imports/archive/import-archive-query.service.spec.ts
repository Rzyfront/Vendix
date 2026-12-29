/* eslint-disable @typescript-eslint/no-explicit-any */
// The real module pulls the email stack; the service only needs `capture`.
jest.mock('../../../../common/platform-alerts/platform-alert.service', () => ({
  PlatformAlertService: class PlatformAlertService {},
}));

import { gzipSync } from 'node:zlib';
import { MODULE_METADATA } from '@nestjs/common/constants';
import * as request from 'supertest';
import { RequestContextService } from '@common/context/request-context.service';
import { closeTwoStoreHarness, describeTwoStores, withTwoStores, type TwoStoreHarness } from '../../../../../test/imports/two-store.harness';
import { SKIP_SUBSCRIPTION_GATE } from '../../subscriptions/decorators/skip-subscription-gate.decorator';
import { AGENT_IMPORT_GUARD_KEY } from '../vex/agent-import.guard';
import { ImportArchiveController } from './import-archive.controller';
import { SETTLED_PAYROLL } from '../classify/cascade/signatures';
import { importArchiveSecret, importDocumentHmac } from './import-archive-index';
import { OWNER, PAYROLL, READ, SALES, SALES_TABLE, archiveQueryWorld, type KeptSheet } from './import-archive-query.world-spec';
import { importArchiveChunkKey } from './import-archive-writer.service';

/**
 * u6-04 · consultar el archivo histórico (odd/tasks/importador-universal.md
 * §18.2, §18.5; D21, S25, S20), contra Postgres real y con tres tiendas.
 *
 * Como dueño de un negocio que se cambió a Vendix, quiero buscar una factura
 * de mi sistema anterior por su número, su fecha, el documento del cliente o su
 * total y ver todas sus columnas, para responderle a un cliente o a mi contador
 * sin volver a pagar el otro programa.
 *
 * Pasos en pantalla: Configuración → Importación inteligente → «Datos del
 * sistema anterior» → «Ventas» → escribo FV-1032 → abro la fila y veo todas sus
 * columnas. El cajero no entra; la nómina pide el permiso de Nómina.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_e2e npx jest … <this spec>
 */
type World = Awaited<ReturnType<typeof archiveQueryWorld>>;

const BASE = '/api/store/imports/archive';

async function within(fn: (w: World, h: TwoStoreHarness) => Promise<void>): Promise<void> {
  await withTwoStores(async (h) => {
    const w = await archiveQueryWorld(h);
    try {
      await fn(w, h);
    } finally {
      await w.app.close();
    }
  });
}

const get = (w: World, path: string, query: Record<string, unknown> = {}) => request(w.app.getHttpServer()).get(`${BASE}${path}`).query(query);
/** The search goes in the body: no document of a third party in an address. */
const search = (w: World, path: string, filter: Record<string, unknown> = {}) => request(w.app.getHttpServer()).post(`${BASE}${path}`).send(filter);
const rowsOf = (res: request.Response): number[] => res.body.data.map((e: any) => e.row_number);

/** Four sales; the last one is a refund of another customer. */
const FOUR: KeptSheet = {
  table: SALES_TABLE,
  result: () => ({ outcome: 'out_of_scope', failure_code: 'historical_sales' }),
  lines: [
    SALES,
    ['FV-1031', '2025-03-01', '900.123.456-7', 'Ferretería Sol', '186000', 'Ana'],
    ['FV-1032', '2025-04-15', '52123456', 'Laura Gómez', '74500', 'Ana'],
    ['FV-1033', '2025-04-16', '900123456', 'Ferretería Sol', '312000', 'Luis'],
    ['FV-1034', '2026-01-20', '52123456', 'Laura Gómez', '-59900', 'Luis'],
  ],
};

it('«archive» no se toma como el id de una importación: su ruta va antes, y el Excel solo se pide desde la pantalla', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ImportsModule } = require('../imports.module');
  const names = Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, ImportsModule).map((c: { name: string }) => c.name);
  expect(names.indexOf('ImportArchiveController')).toBeGreaterThanOrEqual(0);
  expect(names.indexOf('ImportArchiveController')).toBeLessThan(names.indexOf('ImportsController'));
  expect(Reflect.getMetadata(AGENT_IMPORT_GUARD_KEY, ImportArchiveController.prototype.export)).toMatchObject({ mark: 'importer_only' });
  // Searching is a POST that only reads: it stays open with the subscription of the store suspended.
  expect(Reflect.getMetadata(SKIP_SUBSCRIPTION_GATE, ImportArchiveController.prototype.entries)).toBe(true);
  expect(Reflect.getMetadata(SKIP_SUBSCRIPTION_GATE, ImportArchiveController.prototype.export)).toBeUndefined();
});

describeTwoStores('Archivo histórico · consulta · Postgres (u6-04)', () => {
  jest.setTimeout(180_000);
  afterAll(() => closeTwoStoreHarness());

  /**
   * The state of a store that imports where others already did: the statistics
   * of Postgres know the earlier imports and nothing of this one (autoanalyze
   * waits for 10 % of the table), and every row has its result and its record.
   */
  it('la factura FV-1032 entre 300.000 filas con su resultado: menos de 1 segundo aunque la base no tenga estadísticas de esa importación', async () => {
    await within(async (w, h) => {
      const ROWS = 300_000;
      const BIG = ['import_archive_entries', 'import_row_outcomes', 'import_run_items'];
      const sheet: KeptSheet = { ...FOUR, result: () => ({ outcome: 'unchanged', entity: 'products', entity_id: 1 }) };
      const grow = async (store: TwoStoreHarness['a'], rows: number) => {
        const { run, sources, sets } = await w.keep(store, [sheet]);
        const { id: table_id } = await h.tx.import_tables.findFirstOrThrow({ where: { run_id: run.id, store_id: run.store_id } });
        await h.tx.$executeRawUnsafe(`DELETE FROM import_archive_entries WHERE archive_id = $1`, sets[0]);
        await h.tx.$executeRawUnsafe(`DELETE FROM import_row_outcomes WHERE run_id = $1`, run.id);
        await h.tx.$executeRawUnsafe(
          `INSERT INTO import_archive_entries (archive_id, store_id, organization_id, row_number, chunk, entry_date, document_number, document_hmac, total, state, entity, entity_id)
           SELECT $1::int, $2::int, $3::int, n + 1, (n - 1) / 500, DATE '2020-01-01' + (n % 2000), 'FV-' || ($4::int + 1 - n), md5((n % 20000)::text) || md5('x'), n, 'loaded', 'products', n
           FROM generate_series(1, $4::int) AS n`,
          sets[0], store.store_id, store.organization_id, rows,
        );
        await h.tx.$executeRawUnsafe(
          `INSERT INTO import_row_outcomes (run_id, store_id, organization_id, source_id, table_key, row_number, outcome, entity, entity_id)
           SELECT $1::int, $2::int, $3::int, $4::int, 's1', n + 1, 'unchanged', 'products', n FROM generate_series(1, $5::int) AS n`,
          run.id, store.store_id, store.organization_id, sources[0], rows,
        );
        await h.tx.$executeRawUnsafe(
          `INSERT INTO import_run_items (run_id, store_id, organization_id, table_id, entity, entity_id, action)
           SELECT $1::int, $2::int, $3::int, $4::bigint, 'products', n, 'created' FROM generate_series(1, $5::int) AS n`,
          run.id, store.store_id, store.organization_id, table_id, rows,
        );
        return { run, sources, sets };
      };
      for (let i = 0; i < 6; i += 1) await grow(h.b, 20_000);
      for (const table of BIG) await h.tx.$executeRawUnsafe(`ANALYZE ${table}`);
      const { run, sources, sets } = await grow(h.a, ROWS);
      // A plan that compares every row with every row is cut, not waited for.
      await h.tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '20s'`);

      const at = ROWS + 1 - 1032 + 1;
      const chunk = Math.floor((at - 2) / 500);
      const lines = [{ columns: SALES }, ...Array.from({ length: 500 }, (_, i) => ({ n: chunk * 500 + 2 + i, c: [`FV-${ROWS + 2 - (chunk * 500 + 2 + i)}`, '2025-04-15', '52123456', 'Laura Gómez', '74500', 'Ana'] }))];
      w.bucket.seed(importArchiveChunkKey(run, sources[0], 's1', chunk), gzipSync(lines.map((l) => `${JSON.stringify(l)}\n`).join('')));

      const took: Record<string, number> = {};
      const timed = async <T>(name: string, call: () => PromiseLike<T>): Promise<T> => {
        const start = performance.now();
        const res = await call();
        took[name] = Math.round(performance.now() - start);
        return res;
      };
      const path = `/${sets[0]}/entries`;
      for (const stats of ['sin estadísticas', 'con estadísticas']) {
        if (stats === 'con estadísticas') for (const table of BIG) await h.tx.$executeRawUnsafe(`ANALYZE ${table}`);
        const found = await timed(`${stats}: número`, () => search(w, path, { number: 'FV-1032' }).expect(200));
        expect(rowsOf(found)).toEqual([at]);
        expect(found.body.data[0]).toMatchObject({ state: 'loaded', result: { outcome: 'unchanged', with_other_rows: true } });
        expect(found.body.meta).toEqual({ next_cursor: null, total: 1 });
        const row = await timed(`${stats}: fila completa`, () => get(w, `${path}/${at}`).expect(200));
        expect(row.body.data.columns).toEqual(
          SALES.map((name, i) => ({ name, value: ['FV-1032', '2025-04-15', '52123456', 'Laura Gómez', '74500', 'Ana'][i] })),
        );
        const first = await timed(`${stats}: 50 filas`, () => search(w, path).expect(200));
        expect(first.body.data.map((e: any) => e.result?.with_other_rows)).toEqual(Array(50).fill(true));
        await timed(`${stats}: un mes`, () => search(w, path, { date_from: '2024-01-01', date_to: '2024-01-31' }).expect(200));
        await timed(`${stats}: total`, () => search(w, path, { total_min: 299_990 }).expect(200));
        await timed(`${stats}: conjuntos`, () => get(w, '').expect(200));
        // What the Excel reads at once, at the end of the file.
        const context = { ...h.a, permissions: OWNER, roles: [], is_super_admin: false, is_owner: false, request_id: 'u604' } as any;
        await RequestContextService.runIsolated(context, async () => {
          const set = (await w.query.find(sets[0]))!;
          const views = await timed(`${stats}: 1.000 filas del Excel`, async () => w.query.views(set, await w.query.page(set, {}, ROWS - 2_000, 1_000), 'settled'));
          expect(views.filter((v) => v.result?.with_other_rows)).toHaveLength(1_000);
        });
      }
      process.stdout.write(`[u6-04] 300.000 filas, ms: ${JSON.stringify(took)}\n`);
      for (const [name, ms] of Object.entries(took)) expect({ name, ok: ms < 1_000 }).toEqual({ name, ok: true });
    });
  }, 600_000);

  it('cada filtro: fecha, número, documento escrito de varias formas, total, motivo y estado', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [FOUR]);
      const find = async (query: Record<string, unknown>) => rowsOf(await search(w, `/${sets[0]}/entries`, query).expect(200));
      expect(await find({})).toEqual([2, 3, 4, 5]);
      expect(await find({ date_from: '2025-04-15', date_to: '2025-04-16' })).toEqual([3, 4]);
      expect(await find({ date_from: '2025-04-16' })).toEqual([4, 5]);
      expect(await find({ number: 'FV-1032' })).toEqual([3]);
      expect(await find({ number: ' fv-1032 ' })).toEqual([3]);
      expect(await find({ number: 'FV-10' })).toEqual([]);
      await h.tx.import_archive_entries.updateMany({ where: { archive_id: sets[0], store_id: h.a.store_id, row_number: 2 }, data: { document_number: 'Fact-1031' } });
      for (const number of ['fact-1031', 'FACT-1031', 'Fact-1031']) expect(await find({ number })).toEqual([2]);
      await h.tx.import_archive_entries.updateMany({ where: { archive_id: sets[0], store_id: h.a.store_id, row_number: 2 }, data: { document_number: 'FV-1031' } });
      for (const document of ['900123456', '900.123.456-7', 'NIT 900 123 456']) expect(await find({ document })).toEqual([2, 4]);
      expect(await find({ document: '52123456', date_from: '2026-01-01' })).toEqual([5]);
      expect(await find({ document: '99999999' })).toEqual([]);
      expect(await find({ total_min: 74500, total_max: 186000 })).toEqual([2, 3]);
      expect(await find({ total_max: 0 })).toEqual([5]);
      // An empty box filters nothing: neither the refund nor a row without total is lost.
      for (const empty of ['', ' ', null]) expect(await find({ total_min: empty, total_max: empty })).toEqual([2, 3, 4, 5]);
      expect(await find({ total_min: '74500', total_max: '186000' })).toEqual([2, 3]);
      expect(await find({ reason: 'historical_sales' })).toEqual([2, 3, 4, 5]);
      expect(await find({ reason: 'blank' })).toEqual([]);
      expect(await find({ state: 'loaded' })).toEqual([]);

      const [first] = (await search(w, `/${sets[0]}/entries`).expect(200)).body.data;
      expect(first).toEqual({
        row_number: 2, entry_date: '2025-03-01', document_number: 'FV-1031', total: '186000', state: 'archive_only', provisional: false, state_text: 'Solo consulta',
        reason: 'historical_sales', detail: 'Ventas históricas: todavía no se carga aquí.', result: { outcome: 'out_of_scope', with_other_rows: false },
        entity: null, entity_id: null,
      });
    });
  });

  it('un filtro que no es válido se dice y no busca nada', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [FOUR]);
      const { sets: other } = await w.keep(h.a, [FOUR]);
      const cursor = (await search(w, `/${other[0]}/entries`, { limit: 1 }).expect(200)).body.meta.next_cursor;
      for (const query of [
        { date_from: '2025-02-31' }, { date_from: '15/04/2025' }, { date_from: '2025-05-01', date_to: '2025-04-01' }, { document: 'Laura' },
        { total_min: 'mil' }, { total_min: 10, total_max: 5 }, { state: 'otra' }, { reason: "x'; --" }, { limit: 101 },
        { cursor: 'no-es' }, { cursor }, { store_id: h.b.store_id },
      ]) {
        const res = await search(w, `/${sets[0]}/entries`, query);
        // 400 what is malformed, 422 what cannot be.
        expect({ query, refused: [400, 422].includes(res.status) }).toEqual({ query, refused: true });
      }
    });
  });

  it('el cursor recorre todas las filas una sola vez, aunque entre páginas se archiven otras y cambien de estado', async () => {
    await within(async (w, h) => {
      const lines = [SALES, ...Array.from({ length: 120 }, (_, i) => [`FV-${i + 1}`, '2025-01-01', '52123456', 'Laura', '100', 'Ana'])];
      const { sets } = await w.keep(h.a, [{ ...FOUR, lines }]);
      const seen: number[] = [];
      const totals: unknown[] = [];
      let cursor: string | undefined;
      do {
        const res = await search(w, `/${sets[0]}/entries`, { limit: 50, ...(cursor ? { cursor } : {}) }).expect(200);
        seen.push(...rowsOf(res));
        totals.push(res.body.meta.total);
        cursor = res.body.meta.next_cursor ?? undefined;
        await h.tx.$executeRawUnsafe(`UPDATE import_archive_entries SET state = 'reverted', updated_at = now() WHERE archive_id = $1 AND row_number < 60`, sets[0]);
        await w.keep(h.a, [FOUR]);
      } while (cursor);
      expect(seen).toEqual(Array.from({ length: 120 }, (_, i) => i + 2));
      // Counted once, with the first page.
      expect(totals).toEqual([120, undefined, undefined]);
    });
  });

  it('otra tienda no ve nada, tampoco de la misma organización ni buscando el mismo documento', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [FOUR]);
      const { sets: mine } = await w.keep(h.b, [{ ...FOUR, lines: FOUR.lines.slice(0, 3) }]);
      const list = async () => (await get(w, '').expect(200)).body.data.map((s: any) => s.id);
      expect(await list()).toEqual(sets);
      for (const store of [h.b, h.c]) {
        w.as(store);
        expect(await list()).toEqual(store === h.b ? mine : []);
        await search(w, `/${sets[0]}/entries`, { document: '52123456' }).expect(404);
        await get(w, `/${sets[0]}/entries/3`).expect(404);
      }
      w.as(h.b);
      expect(rowsOf(await search(w, `/${mine[0]}/entries`, { document: '52123456' }).expect(200))).toEqual([3]);
      expect(await w.audits('import.archive_row_viewed')).toEqual([]);
    });
  });

  it('el cajero no entra, y sin permiso para ver las importaciones de otros solo están las propias', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [FOUR]);
      w.as(h.a, ['store:pos:access', 'store:imports:use', 'store:imports:read']);
      for (const path of ['', `/${sets[0]}/entries/3`]) await get(w, path).expect(403);
      await search(w, `/${sets[0]}/entries`, { document: '52123456' }).expect(403);

      w.as(h.a, [READ]);
      expect((await get(w, '').expect(200)).body.data.map((s: any) => s.id)).toEqual(sets);
      const colleague = (await h.insert('users', { organization_id: h.a.organization_id, username: 'otra', email: 'otra@harness.test', first_name: 'Otra', last_name: 'P', password: 'x' })) as number;
      w.as(h.a, [READ], colleague);
      expect((await get(w, '').expect(200)).body.data).toEqual([]);
      await search(w, `/${sets[0]}/entries`).expect(404);
      w.as(h.a, [READ, 'store:imports:read'], colleague);
      await search(w, `/${sets[0]}/entries`).expect(200);
    });
  });

  it('nómina y empleados piden su permiso, también en una hoja oculta y después de la purga; los productos del mismo libro, no', async () => {
    await within(async (w, h) => {
      const quiet = () => ({ outcome: 'out_of_scope' });
      const { run, sets } = await w.keep(h.a, [
        { lines: [['SKU', 'Nombre'], ['A-1', 'Café']], table: { target_key: 'products' } },
        { lines: [['Periodo', 'Cédula', 'Neto pagado'], ['2025-01', '52123456', '1300000']], table: { unsupported_kind: SETTLED_PAYROLL.kind }, result: quiet },
        { lines: [['Nombre', 'Salario'], ['Ana', '2000000']], table: { unsupported_kind: 'hidden_sheet', is_payroll: true }, result: quiet },
        { lines: [['Nombre', 'Correo'], ['Ana', 'ana@x.co']], table: { target_key: 'employees' }, result: quiet },
        { lines: [['Código', 'Salario'], ['7', '2000000']], table: { unsupported_kind: 'other' }, result: quiet },
      ]);
      // The daily purge takes the headers the analysis read.
      await h.tx.import_tables.updateMany({ where: { run_id: run.id, store_id: run.store_id }, data: { column_map: [] } });
      const [products, ...people] = sets;

      w.as(h.a, OWNER.filter((p) => !PAYROLL.includes(p)));
      const locked = (await get(w, '').expect(200)).body.data;
      for (const set of locked) {
        const free = set.id === products;
        expect({ id: set.id, locked: set.missing_permissions.length > 0, columns: 'columns' in set }).toEqual({ id: set.id, locked: !free, columns: free });
      }
      await get(w, `/${products}/entries/2`).expect(200);
      for (const id of people) {
        const res = await search(w, `/${id}/entries`).expect(403);
        expect(JSON.stringify(res.body)).toContain('Nómina');
        await get(w, `/${id}/entries/2`).expect(403);
      }
      expect(await w.audits('import.archive_row_viewed')).toHaveLength(1);

      w.as(h.a);
      expect((await get(w, '').expect(200)).body.data.flatMap((s: any) => s.missing_permissions)).toEqual([]);
      for (const id of people) await get(w, `/${id}/entries/2`).expect(200);
    });
  });

  it('una fila que ya estaba igual, otra creada y las líneas de una factura se distinguen; sin su resultado guardado, lo dice', async () => {
    await within(async (w, h) => {
      const lines = [['SKU', 'Nombre'], ...['A', 'B', 'C', 'D', 'E', 'F'].map((sku) => [sku, `Producto ${sku}`])];
      const did: Record<number, any> = {
        2: { outcome: 'created', entity: 'products', entity_id: 11 },
        3: { outcome: 'unchanged', entity: 'products', entity_id: 12 },
        4: { outcome: 'unchanged', entity: 'products', entity_id: 11 },
        5: { outcome: 'error', failure_code: 'price_invalid' },
        6: { outcome: 'created', failure_code: 'stock_not_loaded', entity: 'products', entity_id: 13 },
        // Left out by the person inside a document: `unchanged` with no record.
        7: { outcome: 'unchanged' },
      };
      const { run, sources, sets } = await w.keep(h.a, [{ lines, table: { target_key: 'products' }, result: (n) => did[n] }]);
      const { id: table_id } = await h.tx.import_tables.findFirstOrThrow({ where: { run_id: run.id, store_id: run.store_id } });
      for (const entity_id of [11, 13]) {
        await h.tx.import_run_items.create({ data: { run_id: run.id, store_id: run.store_id, organization_id: run.organization_id, table_id, entity: 'products', entity_id, action: 'created' } });
      }
      const seen = async () => (await search(w, `/${sets[0]}/entries`).expect(200)).body.data.map((e: any) => [e.state, e.result?.outcome ?? null, e.result?.with_other_rows ?? null, e.detail]);
      expect(await seen()).toEqual([
        ['loaded', 'created', false, 'Se creó.'],
        ['loaded', 'unchanged', false, 'Ya estaba igual: no se cambió nada.'],
        ['loaded', 'unchanged', true, 'Quedó en un mismo registro con otras filas del archivo.'],
        ['archive_only', 'error', false, 'El precio no es un número válido.'],
        ['loaded', 'created', false, 'Se creó. Se guardó el producto, pero no su inventario.'],
        ['loaded', 'unchanged', false, 'No cambió nada en Vendix: ya estaba igual o se dejó por fuera.'],
      ]);

      await h.tx.import_row_outcomes.deleteMany({ where: { run_id: run.id, store_id: run.store_id, source_id: sources[0] } });
      const gone = 'Ya no tenemos el detalle de lo que pasó con esta fila.';
      expect(await seen()).toEqual([
        ['loaded', null, null, gone], ['loaded', null, null, gone], ['loaded', null, null, gone],
        // Why it stayed out is kept with the row.
        ['archive_only', null, null, 'El precio no es un número válido.'],
        ['loaded', null, null, gone], ['loaded', null, null, gone],
      ]);
    });
  });

  it('mientras la importación no termina de guardarse ninguna fila da su estado por cierto, y buscar por estado o motivo avisa', async () => {
    await within(async (w, h) => {
      const sheet: KeptSheet = { lines: [['SKU'], ['A'], ['B'], ['C']], table: { target_key: 'products' }, result: (n) => (n === 2 ? { outcome: 'created', entity: 'products', entity_id: 1 } : { outcome: 'error', failure_code: 'price_invalid' }) };
      // Two files, and the second one cannot be read: the first set is whole and its states were never written.
      const { run, sources, sets } = await w.keep(h.a, [sheet, sheet]);
      await h.tx.import_archive_entries.updateMany({ where: { archive_id: sets[0], store_id: h.a.store_id }, data: { state: 'archive_only', reason: null, entity: null, entity_id: null } });
      await h.tx.import_archive_entries.deleteMany({ where: { archive_id: sets[1], store_id: h.a.store_id } });
      await h.tx.import_archives.deleteMany({ where: { id: sets[1], store_id: h.a.store_id } });
      await h.tx.import_archive_entries.updateMany({ where: { archive_id: sets[0], store_id: h.a.store_id, row_number: 4 }, data: { state: 'erased' } });
      const { archive_key } = await h.tx.import_sources.findFirstOrThrow({ where: { id: sources[1], store_id: run.store_id } });
      const move = (archive_status: string) => h.tx.import_runs.updateMany({ where: { id: run.id, store_id: run.store_id }, data: { archive_status } });
      const seen = async (filter = {}) => (await search(w, `/${sets[0]}/entries`, filter).expect(200)).body;
      const texts = (body: any) => body.data.map((e: any) => [e.provisional, e.state_text, e.detail, e.result]);
      const erased = [false, 'Dato eliminado a solicitud', 'Dato eliminado a solicitud', null];

      await move('pending');
      w.hooks.before = (name, input) => {
        if (name === 'GetObjectCommand' && input.Key === archive_key) throw new Error('S3 down');
      };
      expect(await w.writer.execute({ id: run.id, store_id: run.store_id })).toBe('failed');
      expect(await h.tx.import_archives.findFirst({ where: { id: sets[0], store_id: h.a.store_id }, select: { status: true } })).toEqual({ status: 'complete' });
      const late = [true, 'Aún no está listo', 'Lo que pasó con esta fila aún no está listo.', null];
      expect(texts(await seen())).toEqual([late, late, erased]);
      expect((await get(w, `/${sets[0]}/entries/2`).expect(200)).body.data).toMatchObject({ provisional: true, detail: late[2], columns: [{ name: 'SKU', value: 'A' }] });

      const updating = [true, 'Actualizando', 'Estamos actualizando lo que pasó con esta fila.', null];
      for (const status of ['writing', 'pending']) {
        await move(status);
        const all = await seen();
        expect(texts(all)).toEqual([updating, updating, erased]);
        expect(all.meta.notice).toBeUndefined();
        for (const filter of [{ state: 'loaded' }, { reason: 'price_invalid' }]) expect((await seen(filter)).meta.notice).toMatch(/^Estamos actualizando el estado/);
        // What was typed is found as always.
        expect((await seen({ number: 'X' })).meta.notice).toBeUndefined();
      }

      w.hooks.before = undefined;
      expect(await w.writer.execute({ id: run.id, store_id: run.store_id })).toBe('complete');
      const done = await seen({ state: 'loaded' });
      expect(done.meta).toEqual({ next_cursor: null, total: 1 });
      expect(texts(done)).toEqual([[false, 'Cargada', 'Se creó.', { outcome: 'created', with_other_rows: false }]]);

      // An undo sends it back: what was loaded is not said to be there any more.
      await move('pending');
      expect(texts(await seen())).toEqual([updating, updating, erased]);
      // And so does a retry that has not brought its results yet.
      await move('complete');
      const child = await h.createRun(h.a, { archive_status: 'pending', parent_run_id: run.id });
      expect(texts(await seen())).toEqual([updating, updating, erased]);
      await h.tx.import_runs.updateMany({ where: { id: child.id, store_id: child.store_id }, data: { archive_status: 'complete' } });
      expect(texts(await seen())[1]).toEqual([false, 'Solo consulta', 'El precio no es un número válido.', { outcome: 'error', with_other_rows: false }]);
    });
  });

  it('una fila que cargó el reintento cuenta lo del reintento, y no el error de la primera vez', async () => {
    await within(async (w, h) => {
      const { run, sources, sets } = await w.keep(h.a, [
        { lines: [['SKU'], ['A'], ['B']], table: { target_key: 'products' }, result: (n) => (n === 2 ? { outcome: 'created', entity: 'products', entity_id: 1 } : { outcome: 'error', failure_code: 'price_invalid' }) },
      ]);
      const { archive_key, sha256 } = await h.tx.import_sources.findFirstOrThrow({ where: { id: sources[0], store_id: run.store_id } });
      const child = await h.createRun(h.a, { archive_status: 'pending', parent_run_id: run.id });
      const own = { run_id: child.id, store_id: child.store_id, organization_id: child.organization_id };
      const { id: source_id } = await h.tx.import_sources.findFirstOrThrow({ where: { run_id: child.id, store_id: child.store_id } });
      await h.tx.import_sources.updateMany({ where: { id: source_id, store_id: child.store_id }, data: { archive_key, sha256, archived_at: new Date() } });
      await h.tx.import_tables.updateMany({
        where: { run_id: child.id, store_id: child.store_id },
        data: { target_key: 'products', row_ledger: { retry: true, received: 1, first_row: 3, last_row: 3, discarded: [] } },
      });
      await h.tx.import_row_outcomes.create({ data: { ...own, source_id, table_key: 's1', row_number: 3, outcome: 'created', entity: 'products', entity_id: 2 } });
      expect(await w.writer.execute({ id: child.id, store_id: child.store_id })).toBe('complete');

      const { data } = (await search(w, `/${sets[0]}/entries`).expect(200)).body;
      expect(data.map((e: any) => [e.state, e.result.outcome, e.entity_id])).toEqual([['loaded', 'created', 1], ['loaded', 'created', 2]]);
    });
  });

  it('abrir una fila queda en la auditoría con quién y cuál, sin ningún dato de la fila; buscar por documento no lo deja escrito', async () => {
    await within(async (w, h) => {
      const { run, sets } = await w.keep(h.a, [FOUR]);
      await search(w, `/${sets[0]}/entries`, { document: '52123456' }).expect(200);
      expect(await w.audits('import.archive_row_viewed')).toEqual([]);
      // That somebody searched, and by what; never the value. Once, and not for the list alone.
      await search(w, `/${sets[0]}/entries`).expect(200);
      const [searched, ...others] = await w.audits('import.archive_searched');
      expect(others).toEqual([]);
      expect(searched).toMatchObject({ user_id: h.a.user_id, metadata: { archive_id: sets[0], filters: ['document_hmac'] } });
      expect(JSON.stringify(searched)).not.toContain('52123456');
      await get(w, `/${sets[0]}/entries/3`).expect(200);
      await get(w, `/${sets[0]}/entries/99`).expect(404);
      const [log, ...more] = await w.audits('import.archive_row_viewed');
      expect(more).toEqual([]);
      expect(log).toMatchObject({
        user_id: h.a.user_id, store_id: h.a.store_id, organization_id: h.a.organization_id, resource: 'import_run', resource_id: run.id,
        metadata: { public_id: run.public_id, archive_id: sets[0], row_number: 3 },
      });
      expect(JSON.stringify(log)).not.toMatch(/52123456|Laura|FV-1032/);
    });
  });

  it('la lista dice de qué sistema, qué fechas, cuántas filas y de qué importación; lo que solo está en su original lleva a él', async () => {
    await within(async (w, h) => {
      const { run, sources, sets } = await w.keep(h.a, [FOUR]);
      const [set] = (await get(w, '', { kind: 'historical_sales', source_system: 'siigo' }).expect(200)).body.data;
      expect(set).toMatchObject({
        id: sets[0], label: 'Ventas históricas', source_system: 'siigo', row_count: 4, status: 'complete', columns: SALES, missing_permissions: [],
        period: { from: '2025-03-01', to: '2026-01-20' },
        import: { public_id: run.public_id, number: expect.any(Number) },
        original: { source_id: sources[0], file_name: 'archivo-1.csv', available: true },
      });
      expect((await get(w, '', { kind: 'products' }).expect(200)).body.data).toEqual([]);

      const document = (await h.insert('import_archives', {
        run_id: run.id, store_id: run.store_id, organization_id: run.organization_id, source_id: sources[0], table_key: 'original', kind: 'document', name: 'factura.pdf', status: 'complete', row_count: 1,
      })) as number;
      await h.insert('import_archive_entries', { archive_id: document, store_id: run.store_id, organization_id: run.organization_id, row_number: 1, reason: 'not_fully_read' });
      await h.tx.import_sources.updateMany({ where: { id: sources[0], store_id: run.store_id }, data: { archive_deleted_at: new Date() } });
      const { data } = (await get(w, `/${document}/entries/1`).expect(200)).body;
      expect(data).toMatchObject({
        columns: [], result: null, detail: 'El archivo no se leyó completo. Consúltalo en su original.',
        original: { public_id: run.public_id, source_id: sources[0], available: false },
      });
    });
  });

  it('una fila suprimida no muestra nada, y si S3 perdió el contenido se dice y se avisa', async () => {
    await within(async (w, h) => {
      const { run, sources, sets } = await w.keep(h.a, [FOUR]);
      await h.tx.import_archive_entries.updateMany({ where: { archive_id: sets[0], store_id: h.a.store_id, row_number: 3 }, data: { state: 'erased' } });
      const { data } = (await get(w, `/${sets[0]}/entries/3`).expect(200)).body;
      expect(data).toMatchObject({ state: 'erased', detail: 'Dato eliminado a solicitud', columns: [], result: null, document_number: null, total: null });
      expect(JSON.stringify(data)).not.toMatch(/Laura|52123456|FV-1032/);

      w.bucket.seed(importArchiveChunkKey(run, sources[0], 's1', 0), gzipSync('{"columns":["Factura"]}\n'));
      await get(w, `/${sets[0]}/entries/4`).expect(404);
      expect(w.alerts.capture).toHaveBeenCalledWith(expect.objectContaining({ errorType: 'IMPORT_ARCHIVE_UNREADABLE' }));
      expect(await w.audits('import.archive_row_viewed')).toHaveLength(1);
    });
  });

  it('sin el secreto del HMAC la búsqueda por documento se dice apagada; las demás siguen', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [FOUR]);
      expect(importDocumentHmac(importArchiveSecret()!, h.a.store_id, '52123456')).toHaveLength(64);
      const { NODE_ENV } = process.env;
      try {
        process.env.NODE_ENV = 'production';
        await search(w, `/${sets[0]}/entries`, { document: '52123456' }).expect(503);
        await search(w, `/${sets[0]}/entries`, { number: 'FV-1032' }).expect(200);
      } finally {
        process.env.NODE_ENV = NODE_ENV;
      }
      expect(w.alerts.capture).toHaveBeenCalledWith(expect.objectContaining({ errorType: 'IMPORT_ARCHIVE_SECRET_MISSING' }));
    });
  });
});
