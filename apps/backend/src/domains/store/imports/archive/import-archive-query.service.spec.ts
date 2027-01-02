/* eslint-disable @typescript-eslint/no-explicit-any */
// The real module pulls the email stack; the service only needs `capture`.
jest.mock('../../../../common/platform-alerts/platform-alert.service', () => ({
  PlatformAlertService: class PlatformAlertService {},
}));

import { createHmac } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { MODULE_METADATA } from '@nestjs/common/constants';
import * as request from 'supertest';
import { RequestContextService } from '@common/context/request-context.service';
import { closeTwoStoreHarness, describeTwoStores, withTwoStores, type TwoStoreHarness } from '../../../../../test/imports/two-store.harness';
import { SKIP_SUBSCRIPTION_GATE } from '../../subscriptions/decorators/skip-subscription-gate.decorator';
import { AGENT_IMPORT_GUARD_KEY } from '../vex/agent-import.guard';
import { ImportArchiveController } from './import-archive.controller';
import { SETTLED_PAYROLL } from '../classify/cascade/signatures';
import { importArchiveSecret, importDocumentHmac, importNameHmacs } from './import-archive-index';
import { OWNER, PAYROLL, READ, SALES, SALES_TABLE, archiveQueryWorld, type KeptSheet } from './import-archive-query.world-spec';
import { importArchiveChunkKey } from './import-archive-writer.service';
import { IMPORT_ARCHIVE_MAX_UNREADABLE } from './import-archive.repository';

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
  expect(Reflect.getMetadata(SKIP_SUBSCRIPTION_GATE, ImportArchiveController.prototype.kindEntries)).toBe(true);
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
      await h.tx.$executeRawUnsafe(
        `UPDATE import_archive_entries SET document_hmac = $1 WHERE archive_id = $2 AND row_number % 20000 = 7`,
        importDocumentHmac(importArchiveSecret()!, h.a.store_id, '52123456'), sets[0],
      );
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
        await timed(`${stats}: documento`, async () => {
          const res = await search(w, path, { document: '52123456' }).expect(200);
          expect(res.body.meta.total).toBe(15);
        });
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
      for (const number of ['FV1032', 'fv 1032', 'Fv - 1032']) expect(await find({ number })).toEqual([3]);
      for (const number of ['FV-10', 'FV10', 'FC1032']) expect(await find({ number })).toEqual([]);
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
        reason: 'historical_sales', detail: 'Ventas históricas: se guarda solo para consulta.', result: { outcome: 'out_of_scope', with_other_rows: false },
        entity: null, entity_id: null, third_party: 'Ferretería Sol', source_state: null, content_note: null,
      });
    });
  });

  it('al filtrar por fecha se avisa que hay filas sin una fecha que se pueda leer, y solo entonces', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [FOUR]);
      const noticeOf = async (query: Record<string, unknown>) => (await search(w, `/${sets[0]}/entries`, query).expect(200)).body.meta.notice;
      expect(await noticeOf({ date_from: '2025-04-15' })).toBeUndefined();
      await h.tx.import_archive_entries.updateMany({ where: { archive_id: sets[0], store_id: h.a.store_id, row_number: 2 }, data: { entry_date: null } });
      expect(await noticeOf({ date_from: '2025-04-15' })).toMatch(/filas sin fecha/);
      expect(await noticeOf({ number: 'FV-1032' })).toBeUndefined();
      const all = await search(w, '/kinds/historical_sales/entries', { date_from: '2025-04-15' }).expect(200);
      expect(all.body.meta.notice).toMatch(/filas sin fecha/);
    });
  });

  it('un filtro que no es válido se dice y no busca nada', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [FOUR]);
      const { sets: other } = await w.keep(h.a, [FOUR]);
      const cursor = (await search(w, `/${other[0]}/entries`, { limit: 1 }).expect(200)).body.meta.next_cursor;
      const own = (await search(w, `/${sets[0]}/entries`, { limit: 1 }).expect(200)).body.meta.next_cursor;
      for (const query of [
        { date_from: '2025-02-31' }, { date_from: '15/04/2025' }, { date_from: '2025-05-01', date_to: '2025-04-01' }, { document: 'Laura' },
        { total_min: 'mil' }, { total_min: 10, total_max: 5 }, { state: 'otra' }, { reason: "x'; --" }, { limit: 101 },
        { cursor: 'no-es' }, { cursor }, { cursor: Buffer.from(`${sets[0]}:1`).toString('base64url') }, { cursor: own, number: 'FV-1031' }, { name: 'a' }, { name: '52123456' }, { name: 'x'.repeat(121) }, { store_id: h.b.store_id },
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
      // That somebody searched, and by what; never the value. Its first page, also without filters, and none of the next ones.
      const { next_cursor: cursor } = (await search(w, `/${sets[0]}/entries`, { limit: 2 }).expect(200)).body.meta;
      await search(w, `/${sets[0]}/entries`, { limit: 2, cursor }).expect(200);
      // Written by hand, with other filters or of another person: a search without its trace.
      const handmade = (text: string) => Buffer.from(text).toString('base64url');
      const signature = Buffer.from(cursor, 'base64url').toString().split(':')[2];
      for (const by of [handmade(`${sets[0]}:0`), handmade(`${sets[0]}:1`), handmade(`${sets[0]}:1:${signature}`)]) await search(w, `/${sets[0]}/entries`, { cursor: by }).expect(422);
      await search(w, `/${sets[0]}/entries`, { cursor, document: '52123456' }).expect(422);
      w.as(h.a, OWNER, h.b.user_id);
      await search(w, `/${sets[0]}/entries`, { limit: 2, cursor }).expect(422);
      w.as(h.a);
      const [searched, whole, ...others] = await w.audits('import.archive_searched');
      expect(others).toEqual([]);
      expect(whole).toMatchObject({ user_id: h.a.user_id, metadata: { archive_id: sets[0], filters: [] } });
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
      await h.tx.import_sources.updateMany({ where: { id: { in: sources }, store_id: run.store_id }, data: { archive_deleted_at: new Date() } });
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
      const cursor = (await search(w, `/${sets[0]}/entries`, { limit: 1 }).expect(200)).body.meta.next_cursor;
      const { NODE_ENV } = process.env;
      try {
        process.env.NODE_ENV = 'production';
        await search(w, `/${sets[0]}/entries`, { document: '52123456' }).expect(503);
        await search(w, `/${sets[0]}/entries`, { number: 'FV-1032' }).expect(200);
        // u6-12 (s): neither the cursor signed with the key nor one signed with an empty one, and none is given out.
        const empty = createHmac('sha256', '')
          .update(`cursor:${JSON.stringify([h.a.store_id, h.a.user_id, '', sets[0], 1, {}])}`)
          .digest('hex')
          .slice(0, 32);
        for (const by of [cursor, Buffer.from(`${sets[0]}:1:${empty}`).toString('base64url')]) {
          await search(w, `/${sets[0]}/entries`, { limit: 1, cursor: by }).expect(422);
        }
        const more = await search(w, `/${sets[0]}/entries`, { limit: 1 }).expect(503);
        expect(JSON.stringify(more.body)).toContain('por páginas');
      } finally {
        process.env.NODE_ENV = NODE_ENV;
      }
      expect(w.alerts.capture).toHaveBeenCalledWith(expect.objectContaining({ errorType: 'IMPORT_ARCHIVE_SECRET_MISSING' }));
    });
  });

  // ─── u6-37 ────────────────────────────────────────────────────────────────

  describe('por el nombre del cliente y por tipo (u6-37)', () => {
    const HEADERS = ['Factura', 'Fecha', 'NIT cliente', 'Cliente', 'Total', 'Estado'];
    const quiet = () => ({ outcome: 'out_of_scope', failure_code: 'historical_sales' });
    const sales = (...rows: string[][]): KeptSheet => ({ table: SALES_TABLE, result: quiet, lines: [HEADERS, ...rows] });
    const KIND = '/kinds/historical_sales/entries';
    const listed = (res: request.Response): string[] => res.body.data.map((e: any) => e.document_number);
    const YEAR_2025 = sales(
      ['FV-1', '2025-04-15', '52123456', 'Laura Gómez', '74500', 'Pagada'],
      ['FV-2', '2025-04-16', '900123456-7', 'Ferretería Sol S.A.S.', '312000', 'Pagada'],
      ['FV-3', '2025-04-17', '53000111', 'Laura Muñoz', '1000', 'Devuelta'],
    );
    const YEAR_2026 = sales(
      ['FE-1', '2026-01-20', '52123456', 'GOMEZ LAURA', '59900', 'Devuelta'],
      ['FE-2', '2026-01-21', '54000222', 'Pedro Gómez', '2000', 'Pagada'],
    );

    it('«laura gomez» sale con tildes, mayúsculas y en cualquier orden, de los dos conjuntos, con su cliente y su estado; media palabra no', async () => {
      await within(async (w, h) => {
        const { sets } = await w.keep(h.a, [YEAR_2025, YEAR_2026]);
        for (const name of ['laura gomez', 'Gómez, LAURA', ' láura   GOMEZ ', 'gomez laura']) {
          const res = await search(w, KIND, { name }).expect(200);
          expect(res.body.data.map((e: any) => [e.archive_id, e.document_number, e.entry_date, e.total, e.third_party, e.source_state, e.content_note])).toEqual([
            [sets[1], 'FE-1', '2026-01-20', '59900', 'GOMEZ LAURA', 'Devuelta', null],
            [sets[0], 'FV-1', '2025-04-15', '74500', 'Laura Gómez', 'Pagada', null],
          ]);
          expect(res.body.meta).toEqual({ kind: 'historical_sales', label: 'Ventas históricas', next_cursor: null, total: 2, locked_sets: 0, missing_permissions: [] });
        }
        const find = async (name: string, more = {}) => listed(await search(w, KIND, { name, ...more }).expect(200));
        expect(await find('laura')).toEqual(['FE-1', 'FV-3', 'FV-1']);
        expect(await find('gomez')).toEqual(['FE-2', 'FE-1', 'FV-1']);
        expect(await find('munoz')).toEqual(['FV-3']);
        expect(await find('sol sas')).toEqual(['FV-2']);
        expect(await find('laura', { date_to: '2025-04-16' })).toEqual(['FV-1']);
        expect(await find('laura', { number: 'FE-1' })).toEqual(['FE-1']);
        expect(await find('laura', { document: '52123456', total_min: 60_000 })).toEqual(['FV-1']);
        // The same in one set.
        const one = await search(w, `/${sets[0]}/entries`, { name: 'gomez laura' }).expect(200);
        expect(one.body.data.map((e: any) => [e.row_number, e.third_party, e.source_state])).toEqual([[2, 'Laura Gómez', 'Pagada']]);

        for (const path of [KIND, `/${sets[0]}/entries`]) {
          const none = (await search(w, path, { name: 'lau gom' }).expect(200)).body;
          expect(none.data).toEqual([]);
          expect(none.meta).toMatchObject({ total: 0, notice: expect.stringMatching(/palabras completas.*número, documento, fecha o total/) });
          // What was typed and is not looked at is said; with a whole name, nothing.
          for (const name of ['Laura G', 'Laura 52123456']) {
            const some = (await search(w, path, { name }).expect(200)).body;
            expect(some.data.length).toBeGreaterThan(0);
            expect(some.meta.notice).toMatch(/solo se buscan palabras completas/);
          }
          expect((await search(w, path, { name: 'laura' }).expect(200)).body.meta.notice).toBeUndefined();
          // Not of a search without a name.
          expect((await search(w, path, { number: 'NO-1' }).expect(200)).body.meta.notice).toBeUndefined();
        }
      });
    });

    it('un nombre en una columna dudosa no se encuentra por nombre, y su fila sigue saliendo por número', async () => {
      await within(async (w, h) => {
        await w.keep(h.a, [{ table: SALES_TABLE, result: quiet, lines: [['Factura', 'Fecha', 'Vendedor', 'Ciudad cliente'], ['FV-9', '2025-01-01', 'Laura Gómez', 'Santa Marta']] }]);
        expect(listed(await search(w, KIND, { name: 'laura gomez' }).expect(200))).toEqual([]);
        const [row] = (await search(w, KIND, { number: 'FV-9' }).expect(200)).body.data;
        expect(row).toMatchObject({ document_number: 'FV-9', third_party: null, source_state: null, content_note: null });
      });
    });

    it('otra tienda no la encuentra, ni en la misma organización; la suya con el mismo nombre es otra huella', async () => {
      await within(async (w, h) => {
        await w.keep(h.a, [YEAR_2025, YEAR_2026]);
        const { sets } = await w.keep(h.b, [YEAR_2025]);
        w.as(h.b);
        const res = await search(w, KIND, { name: 'laura gomez' }).expect(200);
        expect(res.body.data.map((e: any) => e.archive_id)).toEqual(sets);
        w.as(h.c);
        expect((await search(w, KIND, { name: 'laura gomez' }).expect(200)).body).toMatchObject({ data: [], meta: { total: 0 } });
        expect((await get(w, '/kinds').expect(200)).body.data).toEqual([]);
        const hmacs = await h.tx.import_archive_entries.findMany({ where: { document_number: 'FV-1' }, select: { store_id: true, name_hmacs: true } });
        expect(hmacs).toHaveLength(2);
        expect(hmacs[0].name_hmacs).toHaveLength(2);
        expect(hmacs[0].name_hmacs.filter((x) => hmacs[1].name_hmacs.includes(x))).toEqual([]);
      });
    });

    /** The name in the place of the number. */
    const NUMBERS = ['FV-1 Laurencia Gomezplata', 'FV-120 - LAURENCIA GOMEZPLATA', 'Recibo Laurencia Gomezplata 12', 'Laurencia Gomezplata', 'FV-2 Gomezplata'];
    it('ningún pedazo del nombre queda en ninguna tabla, en la cola, en la auditoría ni en los avisos; en S3 sí está la fila', async () => {
      await within(async (w, h) => {
        const { sets, run, sources } = await w.keep(h.a, [sales(['FV-1', '2025-04-15', '52123456', 'Laurencia Gomezplata', '74500', 'Pagada'], ...NUMBERS.map((number) => [number, '2025-04-15', '52123456', 'Laurencia Gomezplata', '74500', 'Pagada']))]);
        const numbers = await h.tx.import_archive_entries.findMany({ where: { archive_id: sets[0], store_id: h.a.store_id }, orderBy: { row_number: 'asc' }, select: { document_number: true } });
        expect(numbers.map((e) => e.document_number)).toEqual(['FV-1', ...NUMBERS.map(() => null)]);
        const name = 'gomezplata laurencia';
        await search(w, KIND, { name }).expect(200);
        await search(w, `/${sets[0]}/entries`, { name }).expect(200);
        await get(w, `/${sets[0]}/entries/2`).expect(200);
        const { export_id } = (await search(w, `/${sets[0]}/export`, { name }).expect(202)).body.data;
        await w.work(w.queue.jobs.get(`import-archive-export-${export_id}`));
        await get(w, `/exports/${export_id}/file`).expect(200);
        w.hooks.before = () => {
          throw new Error('S3 down');
        };
        await search(w, KIND, { name }).expect(200);
        w.hooks.before = undefined;

        const secrets = /laurenc|gomezpl|52123456/i;
        const tables = await h.tx.$queryRawUnsafe<{ name: string }[]>(
          `SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r' ORDER BY 1`,
        );
        expect(tables.length).toBeGreaterThan(300);
        const found: string[] = [];
        for (const { name: table } of tables) {
          const [{ n }] = await h.tx.$queryRawUnsafe<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM "${table}" x WHERE x::text ~* 'laurenc|gomezpl|52123456'`);
          if (n > 0) found.push(table);
        }
        expect(found).toEqual([]);
        expect(JSON.stringify([...w.queue.jobs.values()].map((job) => [job.id, job.data, job.returnvalue]))).not.toMatch(secrets);
        const audits = await w.audits('import.archive_searched');
        expect(audits.map((log) => (log.metadata as any).filters)).toEqual([['name_hmacs'], ['name_hmacs'], ['name_hmacs']]);
        const logged = [w.query, w.downloads, w.writer, w.processor].flatMap(({ logger }: any) => ['log', 'warn', 'error'].flatMap((level) => logger[level].mock.calls));
        expect(logged.length).toBeGreaterThan(0);
        expect(JSON.stringify([logged, w.alerts.capture.mock.calls])).not.toMatch(secrets);
        expect(gunzipSync(w.bucket.versionsOf(importArchiveChunkKey(run, sources[0], 's1', 0)).at(-1)!.body!).toString()).toContain('Laurencia Gomezplata');
      });
    });

    it('una sola lista por fecha descendente con cursor estable: fechas repetidas en los dos conjuntos, y al final las que no tienen', async () => {
      await within(async (w, h) => {
        const dates = ['2025-03-01', '', '2025-03-02', '2025-03-01', '', '2025-03-01', '2024-12-31', '2025-03-02', '', '2025-03-01', '2025-03-01'];
        const sheet = (prefix: string) => sales(...dates.map((date, i) => [`${prefix}-${i + 1}`, date, '52123456', 'Laura Gómez', '100', 'Pagada']));
        const { sets } = await w.keep(h.a, [sheet('FA'), sheet('FB')]);
        const wanted = sets
          .flatMap((set, s) => dates.map((date, i) => ({ set, date, row: i + 2, number: `${s ? 'FB' : 'FA'}-${i + 1}` })))
          .sort((a, b) => b.date.localeCompare(a.date) || a.set - b.set || a.row - b.row)
          .map((e) => e.number);
        for (const filter of [{}, { name: 'laura gomez' }, { document: '52123456' }, { total_min: 1 }]) {
          for (const limit of [1, 3, 5, 22, 50]) {
            const seen: string[] = [];
            const totals: unknown[] = [];
            let cursor: string | undefined;
            do {
              const res = await search(w, KIND, { ...filter, limit, ...(cursor ? { cursor } : {}) }).expect(200);
              seen.push(...listed(res));
              totals.push(res.body.meta.total);
              cursor = res.body.meta.next_cursor ?? undefined;
            } while (cursor && seen.length <= wanted.length);
            expect({ filter, limit, seen }).toEqual({ filter, limit, seen: wanted });
            expect(totals.filter((t) => t !== undefined)).toEqual([22]);
          }
        }
        // An import archived between two pages neither repeats nor hides what was there.
        const first = await search(w, KIND, { limit: 4 }).expect(200);
        await w.keep(h.a, [sheet('FC')]);
        const rest = await search(w, KIND, { limit: 50, cursor: first.body.meta.next_cursor }).expect(200);
        expect([...listed(first), ...listed(rest)].filter((n) => !n.startsWith('FC'))).toEqual(wanted);
        // Another search, one by hand, of another list or of another store is refused.
        await search(w, KIND, { limit: 50, cursor: first.body.meta.next_cursor, name: 'laura' }).expect(422);
        const ofSet = await search(w, `/${sets[0]}/entries`, { limit: 4 }).expect(200);
        await search(w, KIND, { cursor: ofSet.body.meta.next_cursor }).expect(422);
        const other = await w.keep(h.b, [sheet('FD')]);
        for (const text of [`t:${sets[0]}:0`, `t:${sets[0]}:3`, `t:${sets[0]}:999`, `${sets[0]}:3`, `t:${other.sets[0]}:3`, 'x']) {
          await search(w, KIND, { cursor: Buffer.from(text).toString('base64url') }).expect(422);
        }
        const searches = await w.audits('import.archive_searched');
        // Only first pages: 4 filters by 5 sizes, the last one, and the one of a set.
        expect(searches).toHaveLength(22);
        expect(searches.at(-2)).toMatchObject({ store_id: h.a.store_id, user_id: h.a.user_id, metadata: { kind: 'historical_sales', archive_ids: sets, filters: [] } });
      });
    });

    it('con el prefijo en otra columna, la venta se encuentra con su número, con prefijo o sin él (QUI-1471)', async () => {
      await within(async (w, h) => {
        const row = (prefix: string, number: string, total: string) => [prefix, number, '2025-03-01', '52123456', 'Laura Gómez', total];
        const { sets } = await w.keep(h.a, [
          { ...YEAR_2025, lines: [['Prefijo', 'Factura', 'Fecha', 'NIT', 'Cliente', 'Total'], row('FV', '120', '100'), row('POS', '120', '700'), row('FV', '121', '300')] },
        ]);
        const cases: [string, string[]][] = [
          ['120', ['FV-120', 'POS-120']],
          ...['FV-120', 'FV120', 'fv 120'].map((typed): [string, string[]] => [typed, ['FV-120']]),
          ['POS-120', ['POS-120']],
          ['FC-120', []],
          ['FV-12', []],
        ];
        for (const [number, found] of cases) {
          for (const path of [`/${sets[0]}/entries`, '/kinds/historical_sales/entries']) {
            const { body } = await search(w, path, { number }).expect(200);
            expect([number, path, body.data.map((e: any) => e.document_number).sort()]).toEqual([number, path, found]);
            expect(body.meta.total).toBe(found.length);
          }
        }
      });
    });

    it('con el prefijo pegado en una sola columna, «120» también encuentra «FV-120» y «FV-1-120» (QUI-1471)', async () => {
      await within(async (w, h) => {
        const row = (number: string) => [number, '2025-03-01', '52123456', 'Laura Gómez', '100'];
        const { sets } = await w.keep(h.a, [
          { ...YEAR_2025, lines: [['Factura', 'Fecha', 'NIT', 'Cliente', 'Total'], row('FV-120'), row('POS120'), row('FV-1-120'), row('FV-1200'), row('FV-1-1200'), row('FV-121')] },
        ]);
        for (const path of [`/${sets[0]}/entries`, '/kinds/historical_sales/entries']) {
          const { body } = await search(w, path, { number: '120' }).expect(200);
          expect([path, body.data.map((e: any) => e.document_number).sort()]).toEqual([path, ['FV-1-120', 'FV-120', 'POS120']]);
          expect(body.meta.total).toBe(3);
        }
      });
    });

    it('«120» encuentra el prefijo que usa la tienda: FEV, SETP, FACT, DS o uno propio; el de otra tienda no (QUI-1471, r18)', async () => {
      await within(async (w, h) => {
        const row = (number: string) => [number, '2025-03-01', '52123456', 'Laura Gómez', '100'];
        const numbers = ['FEV-120', 'SETP-120', 'FACT-120', 'DS-120', 'LAZO.120', 'POS 2-120'];
        const { sets } = await w.keep(h.a, [
          { ...YEAR_2025, lines: [['Factura', 'Fecha', 'NIT', 'Cliente', 'Total'], ...numbers.map(row), row('LAZO.1200'), row('FEV-12')] },
        ]);
        await w.keep(h.b, [{ ...YEAR_2025, lines: [['Factura', 'Fecha', 'NIT', 'Cliente', 'Total'], row('LAZO.120')] }]);
        w.as(h.a, OWNER);
        for (const path of [`/${sets[0]}/entries`, '/kinds/historical_sales/entries']) {
          const { body } = await search(w, path, { number: '120' }).expect(200);
          expect([path, body.data.map((e: any) => e.document_number).sort()]).toEqual([path, [...numbers].sort()]);
        }
      });
    });

    it('«Cédula 52123456» encuentra a la persona como su número solo (QUI-1471, r18)', async () => {
      await within(async (w, h) => {
        const { sets } = await w.keep(h.a, [
          { ...YEAR_2025, lines: [['Factura', 'Fecha', 'NIT', 'Cliente', 'Total'], ['FV-1', '2025-03-01', '52123456', 'Laura Gómez', '100'], ['FV-2', '2025-03-01', 'Cédula 52.123.456', 'Laura Gómez', '100']] },
        ]);
        for (const document of ['52123456', 'Cédula 52123456', 'Cédula de ciudadanía No. 52.123.456']) {
          const { body } = await search(w, `/${sets[0]}/entries`, { document }).expect(200);
          expect([document, body.data.length]).toEqual([document, 2]);
        }
      });
    });

    it('sin NIT ni prefijo, la venta 10234, la 100234 y la 1002345 se encuentran por su número; una cédula nunca queda en claro (QUI-1471, r15)', async () => {
      await within(async (w, h) => {
        const row = (number: string, name = 'Laura Gómez') => ['2025-03-01', number, name, '100'];
        const { sets } = await w.keep(h.a, [
          { ...YEAR_2025, lines: [['Fecha', 'Número', 'Cliente', 'Total'], row('1234'), row('10234'), row('100234', 'Pedro Ruiz'), row('1002345'), row('52123456', 'Pedro Ruiz'), row('FV-10234')] },
          { ...YEAR_2025, lines: [['Fecha', 'No. documento', 'Cliente', 'Total'], row('20234')] },
        ]);
        const { sets: theirs } = await w.keep(h.b, [{ ...YEAR_2025, lines: [['Fecha', 'Número', 'Cliente', 'Total'], row('10234')] }]);
        w.as(h.a, OWNER);
        const of = async (path: string, filter: Record<string, unknown>) => {
          const { body } = await search(w, path, filter).expect(200);
          expect(body.meta.total).toBe(body.data.length);
          return body.data.map((e: any) => [e.archive_id ?? Number(path.split('/')[1]), e.row_number]).sort();
        };
        const [sales, bare] = sets;
        for (const path of [`/${sales}/entries`, '/kinds/historical_sales/entries']) {
          for (const [number, rows] of [['1234', [2]], ['100234', [4]], ['1002345', [5]], ['52123456', [6]], ['10.234', [3]], ['FV-10234', [7]], ['10235', []], ['102', []]] as const) {
            expect([path, number, await of(path, { number })]).toEqual([path, number, rows.map((n) => [sales, n])]);
          }
          // Also the one with a prefix in the same column, as with «120».
          expect(await of(path, { number: '10234' })).toEqual([[sales, 3], [sales, 7]]);
          expect(await of(path, { number: '10234', name: 'Pedro' })).toEqual([]);
          expect(await of(path, { number: '100234', name: 'Pedro', date_from: '2025-01-01' })).toEqual([[sales, 4]]);
          // It is the number of a sale, not the cédula of who bought.
          expect(await of(path, { document: '52123456' })).toEqual([]);
        }
        expect(await of(`/${bare}/entries`, { number: '20234' })).toEqual([[bare, 2]]);
        expect(theirs).toHaveLength(1);
        const [{ n }] = await h.tx.$queryRawUnsafe<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM import_archive_entries WHERE document_number IN ('10234', '100234', '1002345', '52123456', '20234')`);
        expect(n).toBe(0);
      });
    });

    it('«Documento» 120, sin NIT y con NIT, se encuentra por su número; sin ningún número el archivo lo dice (QUI-1471, r20)', async () => {
      await within(async (w, h) => {
        const row = (number: string, ...rest: string[]) => ['2025-03-01', number, ...rest, '100'];
        const { sets } = await w.keep(h.a, [
          { ...YEAR_2025, lines: [['Fecha', 'Documento', 'Cliente', 'Total'], row('120', 'Laura Gómez'), row('52123456', 'Pedro Ruiz')] },
          { ...YEAR_2025, lines: [['Fecha', 'Documento', 'NIT', 'Cliente', 'Total'], row('120', '900123456', 'Acme SAS'), row('10452', '900123456', 'Acme SAS'), row('79555444', '900123456', 'Acme SAS')] },
        ]);
        const [alone, both] = sets;
        const { sets: theirs } = await w.keep(h.b, [{ ...YEAR_2025, lines: [['Fecha', 'Documento', 'NIT', 'Cliente', 'Total'], row('10452', '900123456', 'Acme SAS')] }]);
        w.as(h.a, OWNER);
        const of = async (path: string, filter: Record<string, unknown>) => {
          const { body } = await search(w, path, filter).expect(200);
          expect(body.meta.total).toBe(body.data.length);
          return body.data.map((e: any) => [e.archive_id ?? Number(path.split('/')[1]), e.row_number]).sort();
        };
        const list = '/kinds/historical_sales/entries';
        expect(await of(list, { number: '120' })).toEqual([[alone, 2], [both, 2]].sort());
        expect(await of(`/${alone}/entries`, { number: '120' })).toEqual([[alone, 2]]);
        expect(await of(list, { number: '52123456' })).toEqual([[alone, 3]]);
        for (const path of [list, `/${both}/entries`]) {
          expect(await of(path, { number: '10452' })).toEqual([[both, 3]]);
          expect(await of(path, { number: '79555444' })).toEqual([[both, 4]]);
          expect(await of(path, { number: '10452', name: 'acme' })).toEqual([[both, 3]]);
          expect(await of(path, { number: '10452', name: 'laura' })).toEqual([]);
        }
        expect(await of(`/${both}/entries`, { document: '900123456' })).toHaveLength(3);
        expect(theirs).toHaveLength(1);
        const [{ n }] = await h.tx.$queryRawUnsafe<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM import_archive_entries WHERE document_number IN ('52123456', '79555444')`);
        expect(n).toBe(0);

        const missing = async (path: string) => (await search(w, path, { number: '999' }).expect(200)).body.meta.without_number;
        expect(await missing(list)).toBeUndefined();
        const { sets: [bare] } = await w.keep(h.a, [{ ...YEAR_2025, lines: [['Fecha', 'Cliente', 'Total'], ['2025-03-01', 'Laura Gómez', '100']] }]);
        expect(await missing(`/${bare}/entries`)).toBe('all');
        expect(await missing(list)).toBe('some');
        expect((await search(w, `/${bare}/entries`, { name: 'nadie' }).expect(200)).body.meta.without_number).toBeUndefined();
      });
    });

    it('una cédula escrita como número trae todas las compras de esa persona, con número de factura o sin él (QUI-1471, r15)', async () => {
      await within(async (w, h) => {
        const { sets } = await w.keep(h.a, [
          { ...YEAR_2025, lines: [['Factura', 'Fecha', 'NIT', 'Cliente', 'Total'], ...['FV-1', 'FV-2', 'FV-3'].map((number) => [number, '2025-03-01', '52123456', 'Laura Gómez', '100']), ['FV-4', '2025-03-01', '79555444', 'Pedro Ruiz', '100']] },
          { ...YEAR_2025, lines: [['Fecha', 'Cédula', 'Cliente', 'Total'], ['2025-04-01', '52.123.456', 'Laura Gómez', '100']] },
        ]);
        const [numbered, bare] = sets;
        const of = async (path: string, filter: Record<string, unknown>) => {
          const { body } = await search(w, path, filter).expect(200);
          expect(body.meta.total).toBe(body.data.length);
          return body.data.map((e: any) => [e.archive_id ?? Number(path.split('/')[1]), e.row_number]).sort();
        };
        const all = [[numbered, 2], [numbered, 3], [numbered, 4], [bare, 2]].sort();
        for (const typed of ['52123456', '52.123.456']) {
          expect(await of('/kinds/historical_sales/entries', { number: typed })).toEqual(all);
          expect(await of('/kinds/historical_sales/entries', { document: typed })).toEqual(all);
          expect(await of(`/${numbered}/entries`, { number: typed })).toEqual(all.filter(([id]) => id === numbered));
          expect(await of(`/${bare}/entries`, { number: typed })).toEqual([[bare, 2]]);
        }
        expect(await of('/kinds/historical_sales/entries', { number: '52123456', date_from: '2025-04-01' })).toEqual([[bare, 2]]);
        expect(await of('/kinds/historical_sales/entries', { number: 'FV-1' })).toEqual([[numbered, 2]]);
      });
    });

    it('«120» encuentra «000120», «FV-000120» y «#120», y al revés (QUI-1471)', async () => {
      await within(async (w, h) => {
        const row = (prefix: string, number: string) => [prefix, number, '2025-03-01', '52123456', 'Laura Gómez', '100'];
        const { sets } = await w.keep(h.a, [
          { ...YEAR_2025, lines: [['Prefijo', 'Factura', 'Fecha', 'NIT', 'Cliente', 'Total'], row('', '000120'), row('', 'FV-000120'), row('', '#120'), row('POS', '0120'), row('', '1200')] },
        ]);
        const find = async (number: string) => (await search(w, `/${sets[0]}/entries`, { number }).expect(200)).body.data.map((e: any) => e.document_number).sort();
        const all = ['#120', '000120', 'FV-000120', 'POS-0120'];
        expect([await find('120'), await find('#120'), await find('0120')]).toEqual([all, all, all]);
        expect([await find('FV-120'), await find('POS-120')]).toEqual([['FV-000120'], ['POS-0120']]);
      });
    });

    it('mientras una importación no guarda sus filas, o no pudo, la página lo sabe; nadie más que quien puede verla (QUI-1471)', async () => {
      await within(async (w, h) => {
        const { run, sources } = await w.keep(h.a, [YEAR_2025]);
        const { number: import_number } = await h.tx.import_runs.findFirstOrThrow({ where: { id: run.id, store_id: run.store_id } });
        const unsaved = async () => (await get(w, '/kinds').expect(200)).body.meta.unsaved;
        const leave = (archive_status: string) => h.tx.import_runs.updateMany({ where: { id: run.id, store_id: run.store_id }, data: { archive_status } });
        await leave('complete');
        expect(await unsaved()).toBeNull();
        for (const [status, state] of [['pending', 'saving'], ['writing', 'saving'], ['failed', 'failed']]) {
          await leave(status);
          expect(await unsaved()).toEqual({ state, import_number });
        }
        // Nobody can read its file: it is said as final once it is not tried any more, and until another import is kept.
        const mark = { run_id: run.id, store_id: run.store_id, organization_id: h.a.organization_id, source_id: sources[0], table_key: 'original', kind: 'document', name: 'x', status: 'failed' };
        await h.insert('import_archives', { ...mark, row_count: IMPORT_ARCHIVE_MAX_UNREADABLE - 1 });
        expect(await unsaved()).toEqual({ state: 'failed', import_number });
        await h.tx.import_archives.updateMany({ where: { run_id: run.id, store_id: run.store_id, table_key: 'original' }, data: { row_count: IMPORT_ARCHIVE_MAX_UNREADABLE } });
        expect(await unsaved()).toEqual({ state: 'lost', import_number });
        const { run: later } = await w.keep(h.a, [YEAR_2026]);
        const leaveLater = (archive_status: string) => h.tx.import_runs.updateMany({ where: { id: later.id, store_id: later.store_id }, data: { archive_status } });
        await leaveLater('complete');
        expect(await unsaved()).toBeNull();
        await leaveLater('failed');
        expect(await unsaved()).toMatchObject({ state: 'failed' });
        const colleague = (await h.insert('users', { organization_id: h.a.organization_id, username: 'otra', email: 'otra@harness.test', first_name: 'Otra', last_name: 'P', password: 'x' })) as number;
        w.as(h.a, [READ], colleague);
        expect(await unsaved()).toBeNull();
        w.as(h.b);
        expect(await unsaved()).toBeNull();
      });
    });

    it('las tarjetas dicen el total por tipo; un conjunto de nómina sin su permiso no aporta filas ni suma, y se dice qué falta', async () => {
      await within(async (w, h) => {
        const { sets } = await w.keep(h.a, [
          YEAR_2025,
          YEAR_2026,
          { table: SALES_TABLE, result: quiet, lines: [['Cédula', 'Nombre', 'Fecha', 'Salario'], ['52123456', 'Laura Gómez', '2027-01-01', '2000000']] },
          { table: { unsupported_kind: SETTLED_PAYROLL.kind }, result: quiet, lines: [['Periodo', 'Cédula', 'Neto pagado'], ['2025-01', '52123456', '1300000']] },
        ]);
        const kinds = async () => Object.fromEntries((await get(w, '/kinds').expect(200)).body.data.map((k: any) => [k.kind, [k.total, k.sets, k.locked_sets, k.missing_permissions.length > 0]]));
        expect(await kinds()).toEqual({ historical_sales: [6, 3, 0, false], [SETTLED_PAYROLL.kind]: [1, 1, 0, false] });
        expect((await search(w, KIND, { name: 'laura gomez' }).expect(200)).body.meta.total).toBe(3);

        w.as(h.a, OWNER.filter((p) => !PAYROLL.includes(p)));
        expect(await kinds()).toEqual({ historical_sales: [5, 2, 1, true], [SETTLED_PAYROLL.kind]: [0, 0, 1, true] });
        for (const filter of [{}, { name: 'laura gomez' }, { document: '52123456' }]) {
          const { data, meta } = (await search(w, KIND, filter).expect(200)).body;
          expect(data.map((e: any) => e.archive_id)).not.toContain(sets[2]);
          expect(meta).toMatchObject({ total: Object.keys(filter).length ? 2 : 5, locked_sets: 1, missing_permissions: ['store:payroll:employees:read'] });
        }
        const payroll = (await search(w, `/kinds/${SETTLED_PAYROLL.kind}/entries`).expect(200)).body;
        expect(payroll).toMatchObject({ data: [], meta: { total: 0, locked_sets: 1, missing_permissions: ['store:payroll:runs:read'] } });

        // Whoever only sees their own imports, and whoever does not enter.
        const colleague = (await h.insert('users', { organization_id: h.a.organization_id, username: 'otra', email: 'otra@harness.test', first_name: 'Otra', last_name: 'P', password: 'x' })) as number;
        w.as(h.a, [READ], colleague);
        expect(await kinds()).toEqual({});
        w.as(h.a, ['store:pos:access']);
        await get(w, '/kinds').expect(403);
        await search(w, KIND, { name: 'laura' }).expect(403);
        w.as(h.a);
        await search(w, '/kinds/x;--/entries').expect(422);
      });
    });

    it('cada trozo se lee una sola vez y pocos a la vez; uno ilegible deja su fila sin cliente ni estado, lo dice, y la lista sigue', async () => {
      await within(async (w, h) => {
        // One row of each of 12 objects goes first.
        const { run, sources, sets } = await w.keep(h.a, [
          sales(...Array.from({ length: 6_000 }, (_, i) => [`FV-${i + 1}`, i % 500 === 0 ? '2026-01-01' : '2020-01-01', '52123456', `Laura Gómez ${i}`, '100', 'Pagada'])),
        ]);
        const key = (chunk: number) => importArchiveChunkKey(run, sources[0], 's1', chunk);
        const reads: string[] = [];
        let now = 0;
        let most = 0;
        const real = w.s3.downloadFile.bind(w.s3);
        const slow = jest.spyOn(w.s3, 'downloadFile').mockImplementation(async (k: string) => {
          reads.push(k);
          most = Math.max(most, (now += 1));
          await new Promise((resolve) => setTimeout(resolve, 5));
          now -= 1;
          if (k === key(3)) throw new Error('S3 cut');
          if (k === key(5)) throw Object.assign(new Error('gone'), { name: 'NoSuchKey' });
          return real(k);
        });
        const { data } = (await search(w, KIND, { limit: 14 }).expect(200)).body;
        // The two last ones of the page are of an object that was already read.
        expect(reads.sort()).toEqual(Array.from({ length: 12 }, (_, i) => key(i)).sort());
        expect(most).toBeGreaterThan(1);
        expect(most).toBeLessThanOrEqual(8);
        const notes = data.map((e: any) => e.content_note);
        expect(notes[3]).toMatch(/^No pudimos leer el cliente ni el estado/);
        expect(notes[5]).toMatch(/^No encontramos el cliente ni el estado/);
        expect(notes.filter(Boolean)).toHaveLength(2);
        expect(data[3]).toMatchObject({ archive_id: sets[0], document_number: 'FV-1501', third_party: null, source_state: null });
        expect(data[4]).toMatchObject({ document_number: 'FV-2001', third_party: 'Laura Gómez 2000', source_state: 'Pagada' });

        // S3 down: the page comes all the same, without trying object by object.
        reads.length = 0;
        slow.mockImplementation(async (k: string) => {
          reads.push(k);
          throw new Error('S3 down');
        });
        const down = (await search(w, KIND, { limit: 14 }).expect(200)).body.data;
        expect(down.every((e: any) => e.content_note && e.third_party === null && e.document_number)).toBe(true);
        expect(reads.length).toBeLessThan(12);
        slow.mockRestore();

        // An erased row shows nothing, and its object is not even read for it.
        await h.tx.import_archive_entries.updateMany({ where: { archive_id: sets[0], store_id: h.a.store_id, row_number: 2 }, data: { state: 'erased' } });
        expect((await search(w, KIND, { limit: 1 }).expect(200)).body.data[0]).toMatchObject({ state: 'erased', third_party: null, source_state: null, content_note: null });
      });
    });

    it('sin la clave la búsqueda por nombre se dice apagada, sin buscar nada', async () => {
      await within(async (w, h) => {
        await w.keep(h.a, [YEAR_2025]);
        const env = process.env.NODE_ENV;
        const secret = process.env.IMPORT_ARCHIVE_SECRET;
        try {
          delete process.env.IMPORT_ARCHIVE_SECRET;
          process.env.NODE_ENV = 'production';
          const res = await search(w, KIND, { name: 'laura' }).expect(503);
          expect(JSON.stringify(res.body)).toContain('por nombre no está disponible');
        } finally {
          process.env.NODE_ENV = env;
          if (secret !== undefined) process.env.IMPORT_ARCHIVE_SECRET = secret;
        }
      });
    });

    it('«laura gomez» en Ventas con dos conjuntos y 300.000 filas: menos de 1 segundo, también lo más común y la lista entera', async () => {
      await within(async (w, h) => {
        const secret = importArchiveSecret()!;
        const FIRST = ['laura', ...Array.from({ length: 299 }, (_, i) => `nombre${i}`)];
        const LAST = ['gomez', ...Array.from({ length: 299 }, (_, i) => `apellido${i}`)];
        const grow = async (store: TwoStoreHarness['a'], rows: number) => {
          const { run, sources, sets } = await w.keep(store, [YEAR_2025]);
          const hmacs = (all: string[]) => importNameHmacs(secret, store.store_id, all);
          await h.tx.$executeRawUnsafe(`DELETE FROM import_archive_entries WHERE archive_id = $1`, sets[0]);
          // «Consumidor final» is one of every three; Laura Gómez, one row of the whole set.
          await h.tx.$executeRawUnsafe(
            `INSERT INTO import_archive_entries (archive_id, store_id, organization_id, row_number, chunk, entry_date, document_number, document_hmac, name_hmacs, total)
             SELECT $1::int, $2::int, $3::int, n + 1, (n - 1) / 500, DATE '2020-01-01' + (n % 2000), 'FV-' || n, md5((n % 20000)::text) || md5('x'),
               CASE WHEN n = 777 THEN ARRAY[($5::varchar[])[1], ($6::varchar[])[1]] WHEN n % 3 = 0 THEN $7::varchar[]
                 ELSE ARRAY[($5::varchar[])[1 + (n + 299) % 300], ($6::varchar[])[2 + (n / 7) % 299]] END, n
             FROM generate_series(1, $4::int) AS n`,
            sets[0], store.store_id, store.organization_id, rows, hmacs(FIRST), hmacs(LAST), hmacs(['consumidor', 'final']),
          );
          await h.tx.$executeRawUnsafe(`UPDATE import_archives SET row_count = $2 WHERE id = $1`, sets[0], rows);
          const lines = [{ columns: HEADERS }, ...Array.from({ length: 500 }, (_, i) => ({ n: 502 + i, c: [`FV-${501 + i}`, '2022-02-16', '52123456', 'Laura Gómez', '74500', 'Pagada'] }))];
          w.bucket.seed(importArchiveChunkKey(run, sources[0], 's1', 1), gzipSync(lines.map((l) => `${JSON.stringify(l)}\n`).join('')));
          return sets[0];
        };
        await grow(h.b, 60_000);
        await h.tx.$executeRawUnsafe('ANALYZE import_archive_entries');
        const sets = [await grow(h.a, 150_000), await grow(h.a, 150_000)];
        await h.tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '20s'`);

        const took: Record<string, number> = {};
        const timed = async (name: string, filter: Record<string, unknown>, path = KIND) => {
          const start = performance.now();
          const res = await search(w, path, filter).expect(200);
          took[name] = Math.round(performance.now() - start);
          return res.body;
        };
        for (const stats of ['sin estadísticas', 'con estadísticas']) {
          if (stats === 'con estadísticas') await h.tx.$executeRawUnsafe('ANALYZE import_archive_entries');
          const laura = await timed(`${stats}: laura gomez`, { name: 'laura gomez' });
          expect(laura.meta.total).toBe(2);
          expect(laura.data.map((e: any) => [e.archive_id, e.row_number, e.third_party, e.source_state])).toEqual(sets.map((id) => [id, 778, 'Laura Gómez', 'Pagada']));
          expect((await timed(`${stats}: laura`, { name: 'laura' })).meta.total).toBeGreaterThan(500);
          expect((await timed(`${stats}: consumidor final`, { name: 'consumidor final' })).meta.total).toBeGreaterThan(99_000);
          await timed(`${stats}: laura gomez en un conjunto`, { name: 'laura gomez' }, `/${sets[0]}/entries`);
          const all = await timed(`${stats}: todas`, {});
          expect(all.meta.total).toBe(300_000);
          await timed(`${stats}: página siguiente`, { cursor: all.meta.next_cursor });
          const middle = RequestContextService.runIsolated({ store_id: h.a.store_id, organization_id: h.a.organization_id, user_id: h.a.user_id } as any, () =>
            (w.query as any).cursorTo('historical_sales', sets[1], 1000, {}),
          );
          await timed(`${stats}: a la mitad`, { cursor: middle });
          await timed(`${stats}: documento`, { document: '52123456' });
          await timed(`${stats}: un mes`, { date_from: '2024-01-01', date_to: '2024-01-31' });
          await timed(`${stats}: total`, { total_min: 149_990 });
          const start = performance.now();
          expect((await get(w, '/kinds').expect(200)).body.data).toMatchObject([{ kind: 'historical_sales', total: 300_000 }]);
          took[`${stats}: tarjetas`] = Math.round(performance.now() - start);
        }
        const [size] = await h.tx.$queryRawUnsafe<{ table: string; names: string }[]>(
          `SELECT pg_size_pretty(pg_relation_size('import_archive_entries')) AS table, pg_size_pretty(pg_relation_size('import_archive_entries_name_hmacs_idx')) AS names`,
        );
        process.stdout.write(`[u6-37] 300.000 filas en dos conjuntos, ms: ${JSON.stringify(took)} · ${JSON.stringify(size)}\n`);
        for (const [name, ms] of Object.entries(took)) expect({ name, ok: ms < 1_000 }).toEqual({ name, ok: true });
      });
    }, 600_000);
  });

  it('dos archivos en una importación, uno ilegible: el sano dice sus estados y arma su Excel; S3 caído, `pending`, `writing` o un reintento a medias, no (u6-37)', async () => {
    await within(async (w, h) => {
      const sheet = (sku: string): KeptSheet => ({ lines: [['SKU'], [`${sku}-1`], [`${sku}-2`]], table: { target_key: 'products' }, result: (n) => (n === 2 ? { outcome: 'created', entity: 'products', entity_id: 1 } : { outcome: 'error', failure_code: 'price_invalid' }) });
      const { run, sources, sets } = await w.keep(h.a, [sheet('A'), sheet('B')]);
      const ref = { id: run.id, store_id: run.store_id };
      await h.tx.import_archive_entries.deleteMany({ where: { archive_id: sets[1], store_id: h.a.store_id } });
      await h.tx.import_archives.deleteMany({ where: { id: sets[1], store_id: h.a.store_id } });
      const { archive_key } = await h.tx.import_sources.findFirstOrThrow({ where: { id: sources[1], store_id: run.store_id } });
      // Half of the file is gone: it is read, and it is not what was loaded.
      w.bucket.seed(archive_key!, Buffer.from('SKU\nB-1'), 'text/csv');
      const move = (archive_status: string) => h.tx.import_runs.updateMany({ where: ref, data: { archive_status } });
      const texts = async (id: number) => (await search(w, `/${id}/entries`).expect(200)).body.data.map((e: any) => [e.provisional, e.state_text]);
      const settled = [[false, 'Cargada'], [false, 'Solo consulta']];
      const late = [[true, 'Aún no está listo'], [true, 'Aún no está listo']];
      const updating = [[true, 'Actualizando'], [true, 'Actualizando']];
      const excel = (id: number) => search(w, `/${id}/export`);

      await move('pending');
      expect(await w.writer.execute(ref)).toBe('failed');
      expect(await texts(sets[0])).toEqual(settled);
      const { export_id } = (await excel(sets[0]).expect(202)).body.data;
      const job = w.queue.jobs.get(`import-archive-export-${export_id}`);
      expect(await w.work(job)).toMatchObject({ rows: 2, size: expect.any(Number) });
      expect((await search(w, '/kinds/products/entries').expect(200)).body.data.filter((e: any) => e.archive_id === sets[0]).map((e: any) => e.state_text)).toEqual(['Cargada', 'Solo consulta']);

      // The one nobody can read says so.
      const others = await h.tx.import_archives.findMany({ where: { run_id: run.id, store_id: run.store_id, id: { not: sets[0] } }, orderBy: { id: 'asc' } });
      const mark = others.find((a) => a.table_key === 'original')!;
      const [told] = (await search(w, `/${mark.id}/entries`).expect(200)).body.data;
      expect(told).toMatchObject({ provisional: false, detail: 'No pudimos leer este archivo. Consúltalo en su original.', third_party: null, content_note: null });
      for (const { id } of others) await excel(id).expect(409);
      for (const { id } of others.filter((a) => a.table_key !== 'original')) expect((await texts(id)).every(([provisional]: [boolean]) => provisional)).toBe(true);

      // A later attempt that S3 cuts: nobody knows where it stopped, although the mark of the first one was there.
      const down = (name: string, input: any) => {
        if (name === 'GetObjectCommand' && input.Key === archive_key) throw new Error('S3 down');
      };
      for (let time = 0; time < 2; time += 1) {
        w.hooks.before = down;
        expect(await w.writer.execute(ref)).toBe('failed');
        expect(await texts(sets[0])).toEqual(late);
        await excel(sets[0]).expect(409);
        w.hooks.before = undefined;
        expect(await w.writer.execute(ref)).toBe('failed');
        expect(await texts(sets[0])).toEqual(settled);
      }
      // The count goes on where it was.
      expect(await h.tx.import_archives.findFirst({ where: { id: mark.id, store_id: h.a.store_id }, select: { row_count: true, status: true } })).toEqual({ row_count: 3, status: 'failed' });

      for (const status of ['pending', 'writing']) {
        await move(status);
        expect(await texts(sets[0])).toEqual(updating);
        await excel(sets[0]).expect(409);
      }
      await move('failed');
      expect(await texts(sets[0])).toEqual(settled);
      // A document half-read when the database failed is not the mark of one nobody can read.
      await h.tx.import_archives.updateMany({ where: { id: mark.id, store_id: h.a.store_id }, data: { row_count: 0 } });
      expect(await texts(sets[0])).toEqual(late);
      expect((await texts(mark.id)).every(([provisional]: [boolean]) => provisional)).toBe(true);
      await excel(sets[0]).expect(409);
      await h.tx.import_archives.updateMany({ where: { id: mark.id, store_id: h.a.store_id }, data: { row_count: 3 } });
      const child = await h.createRun(h.a, { archive_status: 'failed', parent_run_id: run.id });
      expect(await texts(sets[0])).toEqual(late);
      await h.tx.import_runs.updateMany({ where: { id: child.id, store_id: child.store_id }, data: { archive_status: 'writing' } });
      expect(await texts(sets[0])).toEqual(updating);
      await h.tx.import_runs.updateMany({ where: { id: child.id, store_id: child.store_id }, data: { archive_status: 'complete' } });
      expect(await texts(sets[0])).toEqual(settled);
    });
  });

  it('un conjunto se abre con lo que su hoja traía encima de la tabla, sin repetir los encabezados; de otra tienda o sin permiso, no (u6-05)', async () => {
    await within(async (w, h) => {
      const titles = [['Ferretería Sol SAS'], ['Ventas de 2023', '', 'Sede Norte']];
      const rows = FOUR.lines.slice(1);
      const { run, sets } = await w.keep(h.a, [
        {
          ...FOUR,
          lines: [...titles, SALES, ...rows],
          result: (n) => (n > 3 ? { outcome: 'out_of_scope', failure_code: 'historical_sales' } : null),
          table: {
            ...SALES_TABLE,
            column_map: SALES.map((header, column_index) => ({ column_index, header })),
            row_ledger: { received: rows.length, first_row: 4, last_row: 3 + rows.length, discarded: [] },
          },
        },
        FOUR,
        { lines: [['Nombre', 'Salario'], ['Ana', '2000000']], table: { unsupported_kind: SETTLED_PAYROLL.kind }, result: () => ({ outcome: 'out_of_scope' }) },
      ]);
      const { data } = (await get(w, `/${sets[0]}`).expect(200)).body;
      expect(data).toMatchObject({ id: sets[0], label: 'Ventas históricas', row_count: 4, columns: SALES, import: { public_id: run.public_id }, missing_permissions: [] });
      expect(data.above).toEqual(titles);
      expect((await get(w, `/${sets[1]}`).expect(200)).body.data.above).toEqual([]);
      const [listed] = (await get(w, '', { limit: 100 }).expect(200)).body.data.filter((s: any) => s.id === sets[0]);
      expect(listed).not.toHaveProperty('above');

      w.as(h.a, [READ]);
      await get(w, `/${sets[2]}`).expect(403);
      w.as(h.b);
      await get(w, `/${sets[0]}`).expect(404);
    });
  });

  it('abrir un conjunto deja un registro en la auditoría, sin lo que la hoja traía; si no se pudo leer, ninguno (u6-16)', async () => {
    await within(async (w, h) => {
      const rows = FOUR.lines.slice(1);
      const { run, sources, sets } = await w.keep(h.a, [{
        ...FOUR,
        lines: [['Ferretería Sol SAS'], ['NIT 900.123.456-7'], SALES, ...rows],
        result: (n) => (n > 3 ? { outcome: 'out_of_scope', failure_code: 'historical_sales' } : null),
        table: {
          ...SALES_TABLE,
          column_map: SALES.map((header, column_index) => ({ column_index, header })),
          row_ledger: { received: rows.length, first_row: 4, last_row: 3 + rows.length, discarded: [] },
        },
      }]);
      await get(w, '').expect(200);
      expect(await w.audits('import.archive_set_viewed')).toEqual([]);
      expect((await get(w, `/${sets[0]}`).expect(200)).body.data.above).toHaveLength(2);
      const [log, ...more] = await w.audits('import.archive_set_viewed');
      expect(more).toEqual([]);
      expect(log).toMatchObject({
        user_id: h.a.user_id, store_id: h.a.store_id, organization_id: h.a.organization_id, resource: 'import_run', resource_id: run.id,
        metadata: { public_id: run.public_id, archive_id: sets[0] },
      });
      expect(JSON.stringify(log)).not.toMatch(/Ferretería|900\.?123/);

      w.as(h.b);
      await get(w, `/${sets[0]}`).expect(404);
      w.as(h.a);
      w.hooks.before = (name) => {
        if (name === 'GetObjectCommand') throw new Error('S3 down');
      };
      expect((await get(w, `/${sets[0]}`)).status).toBeGreaterThanOrEqual(500);
      expect(await w.audits('import.archive_set_viewed')).toHaveLength(1);
      expect(sources).toHaveLength(1);
    });
  });

  it('«Importar ahora» sale solo en lo que quedó por fuera, si Vendix ya lo carga y su original sigue ahí (u6-16)', async () => {
    await within(async (w, h) => {
      const sheet = (table: Record<string, unknown>): KeptSheet => ({ lines: [['Nombre', 'SKU'], ['Café', 'A-1']], table, result: () => ({ outcome: 'out_of_scope' }) });
      const { run, sources, sets } = await w.keep(h.a, [
        sheet({ deferred_kind: 'products', status: 'deferred' }),
        sheet({ target_key: 'products' }),
        sheet({ deferred_kind: 'employees', status: 'deferred' }),
        FOUR,
      ]);
      const offered = async () => {
        const { data } = (await get(w, '', { limit: 100 }).expect(200)).body;
        return sets.map((id) => data.find((s: any) => s.id === id).can_import);
      };
      // Sales never load; neither does what its import did load.
      expect(await offered()).toEqual([true, false, true, false]);
      await h.tx.import_sources.updateMany({ where: { id: { in: sources }, store_id: run.store_id }, data: { archive_deleted_at: new Date() } });
      expect(await offered()).toEqual([false, false, false, false]);
    });
  });
});
