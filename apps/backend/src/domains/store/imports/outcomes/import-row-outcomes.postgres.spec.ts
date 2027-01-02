/* eslint-disable @typescript-eslint/no-explicit-any */
import { Prisma } from '@prisma/client';
import { Workbook } from 'exceljs';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../test/imports/two-store.harness';
import { importCancelKey, type ImportRowOutcome } from '../contracts/imports-contract';
import type { ImportApplyHandler, ImportApplyJobData } from '../apply/import-apply.types';
import {
  JOB,
  RequestContextService,
  continueRun,
  makeEnv,
  runRow,
  setupRun,
  skus,
  widgetHandler,
  type Env,
  type HandlerOptions,
  type SpecRun,
} from '../runs/import-run.pg-fixtures-spec';
import { ImportReportsService } from '../reports/import-reports.service';
import { ImportRowOutcomesService } from './import-row-outcomes.service';
import { recordItemRows } from '../adapters/accounting/accounting-table-reader';
import { countTaxesNotChanged, saveLoadedRows, settleRowOutcomes, writeOutcomesOutsideTheLoad } from './import-row-outcomes.store';

/**
 * u6-21 · resultado por fila y recuento (odd/tasks/importador-universal.md
 * §18.1, §18.2; S25, S26; D21, R6, D15).
 *
 * Como dueño que subió un libro con 412 productos y una hoja de ventas,
 * quiero ver que recibimos 512 filas y qué pasó con cada una, hoy y dentro de
 * un mes, para saber que no se perdió nada.
 *
 * Pasos en pantalla: Importar → subir el libro → «Importar» → Resultado:
 * «512 filas recibidas: 367 creadas, 40 que ya existían, 3 con error, 2
 * descartadas y 100 fuera de alcance» → un mes después, Importaciones → #N
 * dice lo mismo.
 *
 * Every figure is written by hand. Real runner, repository, continuation and
 * retry over a disposable Postgres:
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_db_test npx jest … <this spec>
 */

type Figures = Partial<Record<ImportRowOutcome, number>>;

/** Outcomes of a count without its zeros. */
const nonZero = (outcomes: Record<string, number>): Figures =>
  Object.fromEntries(Object.entries(outcomes).filter(([, n]) => n > 0));
const sum = (outcomes: Record<string, number>) => Object.values(outcomes).reduce((a, b) => a + b, 0);

const as = <T>(store: HarnessStore, fn: () => Promise<T>) =>
  RequestContextService.runIsolated(
    {
      is_super_admin: false,
      is_owner: true,
      store_id: store.store_id,
      organization_id: store.organization_id,
      user_id: store.user_id,
      roles: ['owner'],
      permissions: ['store:imports:use'],
      request_id: 'req-u621',
    },
    fn,
  );

const ledger = (first: number, last: number, discarded: [number, number, string][] = []) => ({
  received: last - first + 1,
  first_row: first,
  last_row: last,
  discarded: discarded.map(([from, to, reason]) => ({ from, to, reason })),
});

const setLedger = (h: TwoStoreHarness, table: number | bigint, value: object | null) =>
  h.tx.$executeRawUnsafe(`UPDATE import_tables SET row_ledger = $2::jsonb WHERE id = $1`, table, value ? JSON.stringify(value) : null);

/** `setupRun` with the ledger its rows ask for. */
async function loadOf(h: TwoStoreHarness, store: HarnessStore, n: number, values: Record<string, any> = {}): Promise<SpecRun> {
  const spec = await setupRun(h, store, skus('W', n), values);
  await setLedger(h, spec.table, ledger(1, n));
  return spec;
}

async function addTable(h: TwoStoreHarness, store: HarnessStore, spec: SpecRun, key: string, values: Record<string, any>): Promise<number> {
  const id = (await h.insert('import_tables', {
    run_id: spec.run.id,
    store_id: store.store_id,
    organization_id: store.organization_id,
    source_id: spec.source,
    table_key: key,
  })) as number;
  const { row_ledger, ...rest } = values;
  await setLedger(h, id, row_ledger);
  for (const [column, value] of Object.entries(rest)) {
    await h.tx.$executeRawUnsafe(`UPDATE import_tables SET ${column} = $2 WHERE id = $1`, id, value);
  }
  return id;
}

const mark = (h: TwoStoreHarness, table: number, from: number, to: number, set: string) =>
  h.tx.$executeRawUnsafe(`UPDATE import_staging_rows SET ${set} WHERE table_id = $1 AND row_number BETWEEN $2 AND $3`, table, from, to);
const ERROR = `status = 'error', errors = '[{"field":"price","code":"price_invalid","message":"El precio «abc» de Café no es un número","severity":"error"}]'::jsonb`;
const EXISTS = `status = 'warning', action = 'skip', matched_by = 'sku', existing_id = 77,
  errors = '[{"field":"sku","code":"already_exists","message":"Ya existe: mismo SKU W-9","severity":"warning"}]'::jsonb`;
const LEFT_OUT = `excluded = true, status = 'excluded',
  errors = '[{"field":"sku","code":"duplicate_in_file","message":"Se repite el SKU W-1","severity":"warning"}]'::jsonb`;

/** «Quedarme con la última» as the validation leaves the other row: not loaded, but not `excluded`. */
const REPEATED = `status = 'warning', action = 'skip',
  errors = '[{"field":"sku","code":"duplicate_in_file","message":"Se repite el SKU W-3","severity":"warning"}]'::jsonb`;

const outcomesOf = (h: TwoStoreHarness, runId: number) =>
  h.tx.$queryRawUnsafe<any[]>(
    `SELECT table_key, row_number, outcome, failure_code, matched_by, entity, entity_id, store_id, organization_id
     FROM import_row_outcomes WHERE run_id = $1 ORDER BY source_id, table_key, row_number`,
    runId,
  );
const tallyOf = async (h: TwoStoreHarness, runId: number) =>
  (await h.tx.$queryRawUnsafe<any[]>(`SELECT tally FROM import_runs WHERE id = $1`, runId))[0].tally;

/** The stored count and the rows it counts say the same, and nothing is lost. */
async function expectCount(h: TwoStoreHarness, runId: number, received: number, figures: Figures) {
  const tally = await tallyOf(h, runId);
  expect(nonZero(tally.total.outcomes)).toEqual(figures);
  expect(tally.total.received).toBe(received);
  expect(sum(tally.total.outcomes)).toBe(received);
  for (const table of tally.tables) if (table.outcomes) expect(sum(table.outcomes)).toBe(table.received);
  const rows = await outcomesOf(h, runId);
  expect(rows).toHaveLength(received);
  expect(new Set(rows.map((r) => `${r.table_key}:${r.row_number}`)).size).toBe(received);
  return tally;
}

const viewOf = async (h: TwoStoreHarness, store: HarnessStore, runId: number) => {
  const service = new ImportRowOutcomesService(h.tx as any);
  const run = await h.tx.import_runs.findFirstOrThrow({ where: { id: runId, store_id: store.store_id } });
  return { service, run: run as any, count: await as(store, () => service.count(run as any)) };
};

/** The workbook of the acceptance: 412 products and 100 sales; rows 2–413 under the header. */
async function workbook(h: TwoStoreHarness, store: HarnessStore, hidden = false): Promise<SpecRun> {
  const spec = await setupRun(h, store, []);
  await h.tx.$executeRawUnsafe(
    `INSERT INTO import_staging_rows (run_id, store_id, organization_id, table_id, row_ref, row_number, group_key, action, status, data)
     SELECT $1, $2, $3, $4, $5 || ':s1:' || n, n, $5 || ':s1:' || n, 'create', 'valid', jsonb_build_object('sku', 'CAFE-' || n, 'price', '1000')
     FROM generate_series(2, 413) n WHERE n NOT IN (100, 200)`,
    spec.run.id,
    store.store_id,
    store.organization_id,
    spec.table,
    String(spec.source),
  );
  await setLedger(h, spec.table, ledger(2, 413, [[100, 100, 'blank'], [200, 200, 'blank']]));
  await mark(h, spec.table, 2, 4, ERROR);
  await mark(h, spec.table, 5, 44, EXISTS);
  await addTable(h, store, spec, 's2', { status: 'unsupported', unsupported_kind: 'historical_sales', locator: 'Ventas', row_ledger: ledger(2, 101) });
  if (hidden) {
    await addTable(h, store, spec, 's3', { status: 'unsupported', unsupported_kind: 'hidden_sheet', locator: 'Costos', row_ledger: ledger(2, 31) });
  }
  return spec;
}

/** Like the real modules: a row marked as repeated is answered `skipped`, never written. */
function productsHandler(options: HandlerOptions = {}): ImportApplyHandler {
  const handler = widgetHandler('products', options);
  const { applyPage } = handler;
  handler.applyPage = async (rows, ctx) => {
    const written = await applyPage.call(handler, rows.filter((row) => row.action !== 'skip'), ctx);
    return [
      ...written,
      ...rows.filter((row) => row.action === 'skip').map((row) => ({ row_id: BigInt(row.id), status: 'skipped' as const })),
    ];
  };
  return handler;
}

const kill = (env: Env, at: number) => {
  let page = 0;
  return () => {
    if (++page === at) env.signals.shutdown = true;
  };
};

describeTwoStores('Resultado por fila y recuento · Postgres (u6-21)', () => {
  jest.setTimeout(120_000);
  afterAll(() => closeTwoStoreHarness());

  it('aceptación: 412 productos y 100 ventas son 512 recibidas, y lo sigue diciendo cuando ya no queda staging', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [productsHandler()]);
      const { run, job } = await workbook(h, h.a);
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      const figures = { created: 367, existing: 40, error: 3, discarded: 2, out_of_scope: 100 };
      const tally = await expectCount(h, run.id, 512, figures);
      expect(tally.tables.map((t: any) => [t.received, nonZero(t.outcomes)])).toEqual([
        [412, { created: 367, existing: 40, error: 3, discarded: 2 }],
        [100, { out_of_scope: 100 }],
      ]);

      const { count } = await viewOf(h, h.a, run.id);
      expect(count.tally!.tables.map((t) => t.label)).toEqual(['Productos', expect.stringMatching(/venta/i)]);

      // A month later the staging is gone (D15, u2-11): same count, same rows.
      const before = await outcomesOf(h, run.id);
      await h.tx.$executeRawUnsafe(`DELETE FROM import_staging_rows WHERE run_id = $1`, run.id);
      await h.tx.$executeRawUnsafe(`UPDATE import_tables SET row_ledger = NULL, column_map = '[]'::jsonb WHERE run_id = $1`, run.id);
      expect(await outcomesOf(h, run.id)).toEqual(before);
      expect((await viewOf(h, h.a, run.id)).count).toEqual(count);
    });
  });

  it('con una hoja oculta de 30 filas son 542 recibidas y 130 fuera de alcance, y dice «Hoja oculta»', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [productsHandler()]);
      const { run, job } = await workbook(h, h.a, true);
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      await expectCount(h, run.id, 542, { created: 367, existing: 40, error: 3, discarded: 2, out_of_scope: 130 });
      const { count, service } = await viewOf(h, h.a, run.id);
      const hidden = count.tally!.tables[2];
      expect(hidden).toMatchObject({ label: 'Hoja oculta', received: 30, outcomes: { out_of_scope: 30 } });

      // GET …/outcomes: by table and by result, in pages.
      const page = await as(h.a, () => service.page({ id: run.id }, { outcome: 'out_of_scope', page: 2, limit: 100 } as any));
      expect([page.total, page.data.length, page.data[0].locator]).toEqual([130, 30, 'Costos']);
      const errors = await as(h.a, () => service.page({ id: run.id }, { outcome: 'error' } as any));
      expect(errors.data.map((r) => [r.row_number, r.failure_code, r.entity_id])).toEqual([
        [2, 'price_invalid', null],
        [3, 'price_invalid', null],
        [4, 'price_invalid', null],
      ]);
      // Each one with its column, its value and what to do (u5-54), only for whoever reads the module.
      const products = count.tally!.tables[0].table_id;
      await h.tx.$executeRawUnsafe(`UPDATE import_tables SET column_map = '[{"column_index":0,"header":"Vr. venta","field":"price"}]'::jsonb WHERE id = $1`, BigInt(products as string));
      await h.tx.$executeRawUnsafe(`UPDATE import_staging_rows SET raw = '{"cells":["abc"]}'::jsonb WHERE table_id = $1 AND row_number = 2`, BigInt(products as string));
      const seenWith = (permissions: string[]) =>
        RequestContextService.runIsolated({ store_id: h.a.store_id, organization_id: h.a.organization_id, user_id: h.a.user_id, permissions, roles: [], is_super_admin: false, is_owner: false } as any, async () =>
          (await service.page({ id: run.id }, { outcome: 'error', limit: 1 } as any)).data[0].reason,
        );
      expect(await seenWith(['store:products:read'])).toMatch(/^«Vr\. venta» dice «abc»\. .* Escribe solo el número: 12000\.$/);
      expect(await seenWith([])).toBe('El precio no es un número válido. Escribe solo el número: 12000.');
      const own = await as(h.a, () => service.page({ id: run.id }, { table_id: hidden.table_id } as any));
      expect(own.total).toBe(30);
    });
  });

  it('un archivo solo con 100 ventas queda guardado: completed, 0 creadas, 100 fuera de alcance, sin llamar a ningún módulo ni deshacer', async () => {
    await withTwoStores(async (h) => {
      const handler = productsHandler();
      const applyPage = jest.spyOn(handler, 'applyPage');
      const env = await makeEnv(h, [handler]);
      const spec = await setupRun(h, h.a, [], { context: { confirm: { mode: 'save_only' } } });
      await h.tx.$executeRawUnsafe(
        `UPDATE import_tables SET target_key = NULL, status = 'unsupported', unsupported_kind = 'historical_sales' WHERE id = $1`,
        spec.table,
      );
      await setLedger(h, spec.table, ledger(2, 101));
      expect(await env.runner.execute(spec.job, JOB)).toBe('completed');
      expect(await runRow(h, spec.run.id)).toMatchObject({ status: 'completed', failure_code: null });
      await expectCount(h, spec.run.id, 100, { out_of_scope: 100 });
      expect(applyPage).not.toHaveBeenCalled();
      expect(await h.tx.import_run_items.count({ where: { run_id: spec.run.id, store_id: h.a.store_id } })).toBe(0);
      // A second delivery of the same job changes nothing.
      expect(await env.runner.execute(spec.job, JOB)).toBe('skipped');
      await expectCount(h, spec.run.id, 100, { out_of_scope: 100 });
    });
  });

  it('productos con «Cantidad»: las recibidas son las del archivo; las que quedan sin inventario siguen creadas y se cuentan aparte', async () => {
    await withTwoStores(async (h) => {
      const stockless = new Set(['W-3', 'W-7']);
      const products = {
        ...productsHandler(),
        stockRows: (rows: any[]) =>
          rows.map((r) => ({ row_id: r.id, row_ref: `${r.row_ref}#stock`, group_key: r.group_key, data: { sku: r.data.sku, quantity: 1 } })),
      } as unknown as ImportApplyHandler;
      const stock = {
        ...widgetHandler('inventory_adjustments'),
        applyPage: async (rows: any[]) =>
          rows.map((r) =>
            stockless.has(r.data.sku)
              ? { row_id: BigInt(r.id), status: 'error', error: { code: 'variants_without_quantity', message: 'tiene variantes' } }
              : { row_id: BigInt(r.id), status: 'created', entity_id: r.id },
          ),
      } as unknown as ImportApplyHandler;
      const env = await makeEnv(h, [products, stock]);
      const { run, table, job } = await loadOf(h, h.a, 12);
      await h.tx.$executeRawUnsafe(
        `UPDATE import_tables SET column_map = '[{"index":2,"field":"quantity","movement":"initial_stock"}]'::jsonb WHERE id = $1`,
        table,
      );
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      const tally = await expectCount(h, run.id, 12, { created: 12 });
      expect(tally.total.created_without_stock).toBe(2);
      expect((await outcomesOf(h, run.id)).filter((r) => r.failure_code).map((r) => [r.row_number, r.outcome, r.failure_code])).toEqual([
        [3, 'created', 'stock_not_loaded'],
        [7, 'created', 'stock_not_loaded'],
      ]);
      const { count } = await viewOf(h, h.a, run.id);
      expect(count.tally!.tables[0].stock_reasons).toEqual([
        { code: 'variants_without_quantity', count: 2, text: 'El producto tiene variantes y la cantidad del archivo no dice de cuál es.' },
      ]);

      // The download finds them with the real `jsonb` filter.
      const stored = await h.tx.import_runs.findFirstOrThrow({ where: { id: run.id, store_id: h.a.store_id } });
      const access = { visible: async () => stored, context: () => ({ permissions: ['store:products:read'], is_super_admin: true }) };
      const { buffer } = await new ImportReportsService(h.tx as any, access as any, env.registry).errors(run.public_id, new Date(env.clock.now()));
      const book = new Workbook();
      await book.xlsx.load(buffer as unknown as ArrayBuffer);
      const lines: string[][] = [];
      book.getWorksheet('Filas con error')!.eachRow((line, n) => n > 1 && lines.push([line.getCell(3).text, line.getCell(7).text, line.getCell(10).text]));
      expect(lines.map(([ref, detail, state]) => [ref.split(':').pop(), detail, state])).toEqual([
        ['3', 'El producto tiene variantes y la cantidad del archivo no dice de cuál es.', 'Creado sin inventario'],
        ['7', 'El producto tiene variantes y la cantidad del archivo no dice de cuál es.', 'Creado sin inventario'],
      ]);

      // One of them changed a product the store had: its reason goes apart (u6-34).
      const setOutcome = async (outcome: string) => {
        await h.tx.$executeRawUnsafe(`UPDATE import_row_outcomes SET outcome = '${outcome}' WHERE run_id = $1 AND row_number = 7`, run.id);
        await settleRowOutcomes(h.tx as any, { id: run.id, store_id: h.a.store_id });
      };
      const [seven] = await h.tx.import_staging_rows.findMany({ where: { run_id: run.id, store_id: h.a.store_id, row_number: 7 } });
      // The preview had already left its own notice, without the reason.
      const preview = { code: 'stock_not_loaded', field: 'stock_quantity', message: 'Su inventario no cambia', severity: 'warning' };
      await h.tx.import_staging_rows.updateMany({ where: { id: seven.id, store_id: h.a.store_id }, data: { errors: [preview, ...(seven.errors as any[])] } });
      await setOutcome('updated');
      const reason = { code: 'variants_without_quantity', count: 1, text: 'El producto tiene variantes y la cantidad del archivo no dice de cuál es.' };
      const shown = (await viewOf(h, h.a, run.id)).count.tally!.tables[0];
      expect(shown).toMatchObject({ created_without_stock: 1, updated_without_stock: 1, stock_reasons: [reason], updated_stock_reasons: [reason] });
      await setOutcome('created');

      // Closed again once the staging was purged: the reasons it knew stay.
      await h.tx.$executeRawUnsafe(`DELETE FROM import_staging_rows WHERE run_id = $1`, run.id);
      await settleRowOutcomes(h.tx as any, { id: run.id, store_id: h.a.store_id });
      const again = await expectCount(h, run.id, 12, { created: 12 });
      expect(again.total.created_without_stock).toBe(2);
      expect(again.tables[0].stock_reasons).toEqual({ variants_without_quantity: 2 });
      expect(again.total.updated_without_stock).toBeUndefined();

      // A row that changed a product the store had counts apart: it was not created.
      await h.tx.$executeRawUnsafe(`UPDATE import_row_outcomes SET outcome = 'updated' WHERE run_id = $1 AND row_number = 7`, run.id);
      await settleRowOutcomes(h.tx as any, { id: run.id, store_id: h.a.store_id });
      const mixed = await expectCount(h, run.id, 12, { created: 11, updated: 1 });
      expect(mixed.total).toMatchObject({ created_without_stock: 1, updated_without_stock: 1 });
      expect(mixed.tables[0]).toMatchObject({ created_without_stock: 1, updated_without_stock: 1 });
    });
  });

  it('«Quedarme con la última» deja por fuera la otra: excluded con duplicate_in_file; la hoja que no se quiso importar, excluded', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [productsHandler()]);
      const spec = await loadOf(h, h.a, 6);
      await mark(h, spec.table, 1, 1, LEFT_OUT);
      await mark(h, spec.table, 2, 2, `excluded = true, status = 'excluded'`);
      await mark(h, spec.table, 3, 3, REPEATED);
      await addTable(h, h.a, spec, 's2', { status: 'skipped', target_key: 'customers', row_ledger: ledger(2, 5, [[4, 4, 'total']]) });
      expect(await env.runner.execute(spec.job, JOB)).toBe('completed');
      await expectCount(h, spec.run.id, 10, { created: 3, excluded: 6, discarded: 1 });
      const codes = (await outcomesOf(h, spec.run.id)).filter((r) => r.outcome !== 'created').map((r) => [r.table_key, r.row_number, r.failure_code]);
      expect(codes).toEqual([
        ['s1', 1, 'duplicate_in_file'],
        ['s1', 2, null],
        ['s1', 3, 'duplicate_in_file'],
        ['s2', 2, 'table_skipped'],
        ['s2', 3, 'table_skipped'],
        ['s2', 4, 'total'],
        ['s2', 5, 'table_skipped'],
      ]);
    });
  });

  it('parcial y continuada: lo pendiente cambia por su resultado y la suma siempre da las recibidas', async () => {
    await withTwoStores(async (h) => {
      const handler = productsHandler();
      const env = await makeEnv(h, [handler]);
      const { run, job } = await loadOf(h, h.a, 250);
      const { applyPage } = handler;
      let page = 0;
      jest.spyOn(handler, 'applyPage').mockImplementation(async (...args) => {
        if (++page === 1) await env.redis.set(importCancelKey(run.public_id), '1', 'EX', 600);
        return applyPage(...args);
      });
      expect(await env.runner.execute(job, JOB)).toBe('partial');
      await expectCount(h, run.id, 250, { created: 100, pending: 150 });

      await env.redis.del(importCancelKey(run.public_id));
      await continueRun(h, run.id, 'j2');
      expect(await env.runner.execute({ ...job, kind: 'continue' } as ImportApplyJobData, 'j2')).toBe('completed');
      await expectCount(h, run.id, 250, { created: 250 });
    });
  });

  it('las filas que dejaron un aviso se cuentan, de las dos clases y también la que quedó igual; ni lo pendiente ni lo omitido, y sigue igual tras la purga (u6-29, u2-14)', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [productsHandler()]);
      const spec = await loadOf(h, h.a, 8);
      const other = await loadOf(h, h.b, 2);
      expect(await env.runner.execute(spec.job, JOB)).toBe('completed');
      expect(await env.runner.execute(other.job, JOB)).toBe('completed');
      const before = await tallyOf(h, spec.run.id);
      expect(before.total).not.toHaveProperty('loaded_with_notice');

      const TAX = `errors = '[{"code":"tax_not_approved","severity":"warning"}]'::jsonb`;
      const nit = (stage: string) => `errors = '[{"code":"tax_id_other_supplier","severity":"warning"${stage}}]'::jsonb`;
      await mark(h, spec.table, 1, 1, TAX);
      await mark(h, spec.table, 2, 2, nit(',"stage":"apply"'));
      // «Revisar» had already shown this one.
      await mark(h, spec.table, 3, 3, nit(''));
      await mark(h, spec.table, 4, 6, TAX);
      await mark(h, other.table, 1, 2, TAX);
      const outcome = (row: number, value: string) =>
        h.tx.$executeRawUnsafe(`UPDATE import_row_outcomes SET outcome = $3 WHERE run_id = $1 AND row_number = $2`, spec.run.id, row, value);
      await outcome(2, 'updated');
      await outcome(4, 'pending');
      await outcome(5, 'unchanged');
      await outcome(6, 'existing');
      // As if the load had never written them: no item of theirs either.
      await h.tx.$executeRawUnsafe(`UPDATE import_run_items SET row_ref = NULL WHERE run_id = $1 AND row_ref LIKE ANY(ARRAY['%:4', '%:5', '%:6'])`, spec.run.id);
      const settle = () => settleRowOutcomes(h.tx as any, { id: spec.run.id, store_id: h.a.store_id });
      await settle();
      const tally = await expectCount(h, spec.run.id, 8, { created: 4, updated: 1, pending: 1, unchanged: 1, existing: 1 });
      expect(tally.total.loaded_with_notice).toBe(3);
      const { count } = await viewOf(h, h.a, spec.run.id);
      expect(count.tally).toMatchObject({ total: { loaded_with_notice: 3 }, tables: [{ loaded_with_notice: 3 }] });

      // The download brings the same rows.
      const stored = await h.tx.import_runs.findFirstOrThrow({ where: { id: spec.run.id, store_id: h.a.store_id } });
      const access = { visible: async () => stored, context: () => ({ permissions: [], is_super_admin: true }) };
      const { buffer } = await new ImportReportsService(h.tx as any, access as any, env.registry).errors(spec.run.public_id, new Date(env.clock.now()));
      const book = new Workbook();
      await book.xlsx.load(buffer as unknown as ArrayBuffer);
      const lines: string[][] = [];
      book.getWorksheet('Filas con error')!.eachRow((line, n) => n > 1 && lines.push([line.getCell(3).text.split(':').pop()!, line.getCell(10).text]));
      expect(lines).toEqual([['1', 'Cargada con aviso'], ['2', 'Cargada con aviso'], ['5', 'Sin cambios, con aviso']]);

      await h.tx.$executeRawUnsafe(`DELETE FROM import_staging_rows WHERE run_id = $1`, spec.run.id);
      await settle();
      expect((await tallyOf(h, spec.run.id)).total.loaded_with_notice).toBe(3);
    });
  });

  it('una fila con error que creó su categoría y una pendiente que creó su marca no son cargadas con aviso, ni escritas a mano (u5-38)', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [productsHandler()]);
      const { run, table, job } = await loadOf(h, h.a, 5);
      // The fifth one was written by hand in «Revisar».
      await setLedger(h, table, ledger(1, 4));
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      await mark(h, table, 1, 5, `errors = '[{"code":"tax_not_approved","severity":"warning"}]'::jsonb`);
      const set = (row: number, outcome: string) =>
        h.tx.$executeRawUnsafe(`UPDATE import_row_outcomes SET outcome = $3 WHERE run_id = $1 AND row_number = $2`, run.id, row, outcome);
      const becomes = (row: number, entity: string) =>
        h.tx.$executeRawUnsafe(`UPDATE import_run_items SET entity = $3 WHERE run_id = $1 AND row_ref LIKE '%:' || $2::text`, run.id, String(row), entity);
      await set(1, 'error');
      await becomes(1, 'categories');
      await set(2, 'pending');
      await becomes(2, 'brands');
      await becomes(5, 'categories');
      await settleRowOutcomes(h.tx as any, { id: run.id, store_id: h.a.store_id });
      // Only the third and the fourth, which are in the store.
      expect((await tallyOf(h, run.id)).total.loaded_with_notice).toBe(2);
      expect(await countTaxesNotChanged(h.tx as any, { id: run.id, store_id: h.a.store_id })).toBe(2);
      expect(await countTaxesNotChanged(h.tx as any, { id: run.id, store_id: h.b.store_id })).toBe(0);

      const stored = await h.tx.import_runs.findFirstOrThrow({ where: { id: run.id, store_id: h.a.store_id } });
      const access = { visible: async () => stored, context: () => ({ permissions: [], is_super_admin: true }) };
      const { buffer } = await new ImportReportsService(h.tx as any, access as any, env.registry).errors(run.public_id, new Date(env.clock.now()));
      const book = new Workbook();
      await book.xlsx.load(buffer as unknown as ArrayBuffer);
      const states: string[][] = [];
      book.getWorksheet('Filas con error')!.eachRow((line, n) => n > 1 && states.push([line.getCell(3).text.split(':').pop()!, line.getCell(10).text]));
      expect(states).toEqual([['3', 'Cargada con aviso'], ['4', 'Cargada con aviso']]);
    });
  });

  it('continuar una parcial sin el permiso de cargar: lo creado sigue creado, solo lo pendiente queda con error y solo eso se reintenta', async () => {
    await withTwoStores(async (h) => {
      const handler = productsHandler();
      const env = await makeEnv(h, [handler]);
      const { run, table, job } = await loadOf(h, h.a, 250);
      // Row 240 goes with the product of row 1: the first page writes it, far ahead of its cursor.
      await h.tx.$executeRawUnsafe(
        `UPDATE import_staging_rows SET group_key = (SELECT group_key FROM import_staging_rows WHERE table_id = $1 AND row_number = 1)
         WHERE table_id = $1 AND row_number = 240`,
        table,
      );
      const { applyPage } = handler;
      jest.spyOn(handler, 'applyPage').mockImplementation(async (...args) => {
        await env.redis.set(importCancelKey(run.public_id), '1', 'EX', 600);
        return applyPage(...args);
      });
      expect(await env.runner.execute(job, JOB)).toBe('partial');
      await expectCount(h, run.id, 250, { created: 100, pending: 150 });
      const created = (await outcomesOf(h, run.id)).filter((r) => r.outcome === 'created');
      expect(created.map((r) => r.row_number)).toContain(240);

      await env.redis.del(importCancelKey(run.public_id));
      // A page a dead worker left open says «Revisa este registro», not only that the permission is missing.
      const [cut] = await h.tx.$queryRawUnsafe<any[]>(`SELECT id::int AS id FROM import_staging_rows WHERE table_id = $1 AND row_number = 150`, table);
      await h.tx.$executeRawUnsafe(
        `UPDATE import_tables SET page_mark = $2::jsonb WHERE id = $1`,
        table,
        JSON.stringify({ last_row_id: null, at: [new Date().toISOString()], missing: [cut.id], keyless: [] }),
      );
      (env.runner as any).permissions.granted = [];
      await continueRun(h, run.id, 'j2');
      expect(await env.runner.execute({ ...job, kind: 'continue' } as ImportApplyJobData, 'j2')).toBe('completed');

      await expectCount(h, run.id, 250, { created: 100, error: 150 });
      const after = await outcomesOf(h, run.id);
      expect(after.filter((r) => r.outcome === 'created')).toEqual(created);
      expect(after.find((r) => r.row_number === 150).failure_code).toBe('IMPORT_ROW_INTERRUPTED');
      expect((await runRow(h, run.id)).counters).toMatchObject({ created: 100, errors: 150 });
      const { public_id } = await as(h.a, () => env.control.retryErrors(run.public_id));
      expect((await h.tx.import_runs.findFirstOrThrow({ where: { public_id, store_id: h.a.store_id } })).row_count).toBe(150);
    });
  });

  it('guardar en su ítem las filas de un asiento grande lee solo esas filas, no las de todas las tiendas (u5-38)', async () => {
    await withTwoStores(async (h) => {
      const n = 5_000;
      const stage = (store: typeof h.a, spec: { run: { id: number }; table: unknown }, count: number) =>
        h.tx.$executeRawUnsafe(
          `INSERT INTO import_staging_rows (run_id, store_id, organization_id, table_id, row_ref, row_number, action, status, data)
           SELECT $1, $2, $3, $4, 'big:' || n, n, 'create', 'valid', jsonb_build_object('n', n) FROM generate_series(1, ${count}) n`,
          spec.run.id, store.store_id, store.organization_id, spec.table,
        );
      const [other, spec] = [await setupRun(h, h.b, []), await setupRun(h, h.a, [])];
      // As after an upload: the statistics only know the other store. Undone with the transaction.
      await stage(h.b, other, 300);
      await h.tx.$executeRawUnsafe('ANALYZE import_staging_rows');
      await stage(h.a, spec, n);
      const [item] = await h.tx.$queryRawUnsafe<{ id: bigint }[]>(
        `INSERT INTO import_run_items (run_id, store_id, organization_id, table_id, row_ref, entity, entity_id, action, movement, undo_mode)
         VALUES ($1, $2, $3, $4, 'big:1', 'opening_balances', 1, 'posted', 'opening_balance', 'exact') RETURNING id`,
        spec.run.id, h.a.store_id, h.a.organization_id, spec.table,
      );
      const rows = await h.tx.$queryRawUnsafe<{ id: bigint }[]>('SELECT id FROM import_staging_rows WHERE table_id = $1 ORDER BY id DESC', spec.table);
      const strange = await h.tx.$queryRawUnsafe<{ id: bigint }[]>('SELECT id FROM import_staging_rows WHERE table_id = $1 LIMIT 3', other.table);
      /** Rows of whole-table reads in this transaction. */
      const walked = async (): Promise<number> =>
        (await h.tx.$queryRawUnsafe<{ n: number }[]>(`SELECT seq_tup_read::int AS n FROM pg_stat_xact_user_tables WHERE relid = 'import_staging_rows'::regclass`))[0].n;
      const before = await walked();
      await recordItemRows(h.tx as any, h.a.store_id, [...strange, ...rows].map(({ id }) => ({ item_id: item.id, row_id: Number(id) })));
      expect(await walked()).toBe(before);
      const [saved] = await h.tx.$queryRawUnsafe<any[]>(
        `SELECT jsonb_array_length(normalized_row)::int AS n, normalized_row -> 0 AS first, normalized_row -> -1 AS last FROM import_run_items WHERE id = $1`, item.id);
      // In the order of the file, and nothing of the other store.
      expect(saved).toEqual({ n, first: { row_ref: 'big:1', data: { n: 1 } }, last: { row_ref: `big:${n}`, data: { n } } });
    });
  });

  it('varios asientos grandes de una tienda que las estadísticas no conocen: cada fila en su ítem, buscada por su clave (u5-51)', async () => {
    await withTwoStores(async (h) => {
      const [n, count] = [6_000, 4];
      const stage = (store: typeof h.a, spec: { run: { id: number }; table: unknown }, rows: number) =>
        h.tx.$executeRawUnsafe(
          `INSERT INTO import_staging_rows (run_id, store_id, organization_id, table_id, row_ref, row_number, action, status, data)
           SELECT $1, $2, $3, $4, 'big:' || n, n, 'create', 'valid', jsonb_build_object('n', n) FROM generate_series(1, ${rows}) n`,
          spec.run.id, store.store_id, store.organization_id, spec.table,
        );
      const [other, spec] = [await setupRun(h, h.b, []), await setupRun(h, h.a, [])];
      await stage(h.b, other, 300);
      await h.tx.$executeRawUnsafe('ANALYZE import_staging_rows');
      await stage(h.a, spec, n);
      const items: { id: bigint }[] = [];
      for (let i = 1; i <= count; i += 1) {
        items.push(...(await h.tx.$queryRawUnsafe<{ id: bigint }[]>(
          `INSERT INTO import_run_items (run_id, store_id, organization_id, table_id, row_ref, entity, entity_id, action, movement, undo_mode)
           VALUES ($1, $2, $3, $4, $5, 'journal_entries', $6, 'posted', 'journal_entry', 'exact') RETURNING id`,
          spec.run.id, h.a.store_id, h.a.organization_id, spec.table, `big:${i}`, i,
        )));
      }
      const rows = await h.tx.$queryRawUnsafe<{ id: bigint; row_number: number }[]>('SELECT id, row_number FROM import_staging_rows WHERE table_id = $1 ORDER BY id DESC', spec.table);
      // Interleaved, as the lines of entries that alternate in the file.
      const pairs = rows.map(({ id, row_number }) => ({ item_id: items[(row_number - 1) % count].id, row_id: Number(id) }));
      const plans: any[] = [];
      const nodes = (node: any): any[] => [node, ...(node.Plans ?? []).flatMap(nodes)];
      // The real statement of the load, explained with its own parameters just before it runs.
      const watched = new Proxy(h.tx as any, {
        get: (t, key) =>
          key === '$executeRaw'
            ? async (sql: Prisma.Sql) => {
                const [found] = await t.$queryRaw(Prisma.sql`EXPLAIN (FORMAT JSON) ${sql}`);
                plans.push(...nodes(found['QUERY PLAN'][0].Plan).filter((p) => p['Relation Name'] === 'import_staging_rows'));
                return t.$executeRaw(sql);
              }
            : typeof t[key] === 'function' ? t[key].bind(t) : t[key],
      });
      await recordItemRows(watched, h.a.store_id, pairs);
      expect(plans.map((p) => [p['Node Type'], p['Index Name'], p['Index Cond']])).toEqual([['Index Scan', 'import_staging_rows_pkey', expect.stringContaining('id = m.row_id')]]);
      const saved = await h.tx.$queryRawUnsafe<{ rows: number[] }[]>(
        `SELECT ARRAY(SELECT (x #>> '{data,n}')::int FROM jsonb_array_elements(normalized_row) WITH ORDINALITY AS e(x, at) ORDER BY at) AS rows FROM import_run_items WHERE run_id = $1 ORDER BY id`, spec.run.id);
      expect(saved.map((s) => s.rows)).toEqual(items.map((_, i) => Array.from({ length: n / count }, (__, k) => k * count + i + 1)));
    });
  });

  it('guardar de una vez el resultado de una hoja grande no depende de las estadísticas de la base (u5-38)', async () => {
    await withTwoStores(async (h) => {
      const n = 25_000;
      const spec = await setupRun(h, h.a, []);
      await h.tx.$executeRawUnsafe(
        `INSERT INTO import_staging_rows (run_id, store_id, organization_id, table_id, row_ref, row_number, action, status, data)
         SELECT $1, $2, $3, $4, 'big:' || n, n, 'create', 'valid', '{}'::jsonb FROM generate_series(1, ${n}) n`,
        spec.run.id, h.a.store_id, h.a.organization_id, spec.table,
      );
      await setLedger(h, spec.table, ledger(1, n));
      // As a table that grew since its last ANALYZE; undone with the transaction of the test.
      await h.tx.$executeRawUnsafe(`DELETE FROM pg_statistic WHERE starelid IN ('import_staging_rows'::regclass, 'import_tables'::regclass)`);
      await h.tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '5s'`);
      const rows = await h.tx.$queryRawUnsafe<{ id: bigint }[]>(`SELECT id FROM import_staging_rows WHERE table_id = $1`, spec.table);
      const loaded = rows.map(({ id }) => ({ row_id: Number(id), outcome: 'created' as const, entity: 'products', entity_id: 1 }));
      const run = { id: spec.run.id, store_id: h.a.store_id };
      await saveLoadedRows(h.tx as any, run as any, BigInt(spec.table), loaded);
      const saved = async () => (await outcomesOf(h, spec.run.id)).length;
      expect(await saved()).toBe(n);
      // Neither the rows of another table nor another store's.
      await h.tx.$executeRawUnsafe(`DELETE FROM import_row_outcomes WHERE run_id = $1`, spec.run.id);
      await saveLoadedRows(h.tx as any, run as any, BigInt(spec.table) + 1n, loaded.slice(0, 5));
      await saveLoadedRows(h.tx as any, { ...run, store_id: h.b.store_id } as any, BigInt(spec.table), loaded.slice(0, 5));
      expect(await saved()).toBe(0);
    });
  });

  it('una fila que ya está en la tienda conserva su resultado aunque su vista previa diga después otra cosa', async () => {
    await withTwoStores(async (h) => {
      const handler = productsHandler();
      const { applyPage } = handler;
      // Two answers for one row: what it wrote wins over a later «skipped».
      handler.applyPage = async (rows, ctx) => [
        ...(await applyPage.call(handler, rows, ctx)),
        { row_id: BigInt(rows[0].id), status: 'skipped' as const },
      ];
      const env = await makeEnv(h, [handler]);
      const { run, table, job } = await loadOf(h, h.a, 3);
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      await expectCount(h, run.id, 3, { created: 3 });
      const before = await outcomesOf(h, run.id);
      await mark(h, table, 2, 2, ERROR);
      await settleRowOutcomes(h.tx, { id: run.id, store_id: h.a.store_id });
      expect(await outcomesOf(h, run.id)).toEqual(before);
    });
  });

  it('en una tabla de todo o nada, una fila que el módulo no contesta deshace la tabla', async () => {
    await withTwoStores(async (h) => {
      const handler = { ...productsHandler(), atomicity: 'table' } as ImportApplyHandler;
      const { applyPage } = handler;
      handler.applyPage = (rows, ctx) => applyPage.call(handler, rows.filter((row) => (row.data as any).sku !== 'W-2'), ctx);
      const env = await makeEnv(h, [handler]);
      const { run, job } = await loadOf(h, h.a, 3);
      expect(await env.runner.execute(job, JOB)).toBe('failed');
      expect(await h.tx.$queryRawUnsafe(`SELECT id FROM spec_widgets`)).toEqual([]);
      await expectCount(h, run.id, 3, { error: 3 });
      expect((await outcomesOf(h, run.id)).map((r) => r.failure_code)).toEqual(['IMPORT_TABLE_ROLLED_BACK', 'not_written', 'IMPORT_TABLE_ROLLED_BACK']);
    });
  });

  it('matar el worker entre páginas y reanudar no duplica ninguna fila', async () => {
    await withTwoStores(async (h) => {
      const holder: { onPage?: () => void } = {};
      const env = await makeEnv(h, [productsHandler({ onPage: () => holder.onPage?.() })]);
      holder.onPage = kill(env, 2);
      const { run, job } = await loadOf(h, h.a, 250);
      await expect(env.runner.execute(job, JOB)).resolves.not.toBe('completed');
      // Written with each page, before the load ends.
      expect((await outcomesOf(h, run.id)).length).toBe(200);
      expect(await tallyOf(h, run.id)).toBeNull();
      env.signals.shutdown = false;
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      await expectCount(h, run.id, 250, { created: 250 });
    });
  });

  it('ninguna fila se pudo escribir: apply_nothing_applied, y también cuenta todas', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [productsHandler({ failSku: 'W-1' })]);
      const { run, table, job } = await loadOf(h, h.a, 3);
      await mark(h, table, 2, 3, ERROR);
      expect(await env.runner.execute(job, JOB)).toBe('failed');
      expect(await runRow(h, run.id)).toMatchObject({ status: 'failed', failure_code: 'apply_nothing_applied' });
      await expectCount(h, run.id, 3, { error: 3 });
    });
  });

  it('una fila que el módulo no contesta es un error de la carga: no termina en completed, sale en la descarga y se puede reintentar', async () => {
    await withTwoStores(async (h) => {
      const handler = productsHandler();
      const { applyPage } = handler;
      const mute = new Set(['W-1', 'W-2']);
      handler.applyPage = (rows, ctx) => applyPage.call(handler, rows.filter((row) => !mute.has((row.data as any).sku)), ctx);
      const env = await makeEnv(h, [handler]);

      const none = await loadOf(h, h.a, 2);
      expect(await env.runner.execute(none.job, JOB)).toBe('failed');
      expect(await runRow(h, none.run.id)).toMatchObject({ failure_code: 'apply_nothing_applied', counters: { errors: 2 } });
      await expectCount(h, none.run.id, 2, { error: 2 });

      const some = await loadOf(h, h.b, 5);
      expect(await env.runner.execute(some.job, JOB)).toBe('completed');
      await expectCount(h, some.run.id, 5, { created: 3, error: 2 });
      expect((await outcomesOf(h, some.run.id)).filter((r) => r.outcome === 'error').map((r) => [r.row_number, r.failure_code])).toEqual([
        [1, 'not_written'],
        [2, 'not_written'],
      ]);
      const { public_id } = await as(h.b, () => env.control.retryErrors(some.run.public_id));
      const child = await h.tx.import_runs.findFirstOrThrow({ where: { public_id, store_id: h.b.store_id } });
      expect(child.row_count).toBe(2);
      // The error stays to be read, but it is not one of the child's own load.
      const errors = await h.tx.$queryRawUnsafe<any[]>(`SELECT errors FROM import_staging_rows WHERE run_id = $1 ORDER BY row_number`, child.id);
      expect(errors.map((r) => [r.errors.at(-1).code, r.errors.at(-1).stage])).toEqual([['not_written', undefined], ['not_written', undefined]]);
    });
  });

  it('el worker murió a medias y el libro trae una hoja oculta larga: el reconciliador cierra con su recuento y el plazo de los cierres', async () => {
    await withTwoStores(async (h) => {
      const holder: { onPage?: () => void } = {};
      const env = await makeEnv(h, [productsHandler({ onPage: () => holder.onPage?.() })]);
      holder.onPage = kill(env, 1);
      const spec = await loadOf(h, h.a, 150);
      await addTable(h, h.a, spec, 's2', { status: 'unsupported', unsupported_kind: 'hidden_sheet', locator: 'Costos', row_ledger: ledger(1, 200_000) });
      await env.runner.execute(spec.job, JOB);
      expect((await runRow(h, spec.run.id)).status).toBe('applying');
      // `import_row_outcomes` has no statistics here, as right after its migration.

      const tx = jest.spyOn((env.reconciler as any).tx, 'run');
      const run = await h.tx.import_runs.findFirstOrThrow({ where: { id: spec.run.id, store_id: h.a.store_id } });
      // Its job is gone from BullMQ.
      env.probe.states.delete(JOB);
      expect(await env.reconciler.reconcileLoad(run as any, new Date())).toBe('partial');
      expect(tx.mock.calls.map((call) => (call[1] as any).timeout)).toEqual([100_000]);
      await expectCount(h, spec.run.id, 200_150, { created: 100, pending: 50, out_of_scope: 200_000 });
    });
  });

  it('hojas ocultas en varios tramos y una caída entre dos: al reanudar da el mismo recuento y ninguna fila sale dos veces', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [productsHandler()]);
      const spec = await loadOf(h, h.a, 3);
      await addTable(h, h.a, spec, 's2', { status: 'unsupported', unsupported_kind: 'hidden_sheet', locator: 'Costos', row_ledger: ledger(2, 251, [[10, 12, 'blank']]) });
      await addTable(h, h.a, spec, 's3', { status: 'unsupported', unsupported_kind: 'historical_sales', locator: 'Ventas', row_ledger: ledger(1, 120) });
      const run = { id: spec.run.id, store_id: h.a.store_id };
      let writes = 0;
      const dying = new Proxy(h.tx as any, {
        get: (target, key) =>
          key === '$executeRaw'
            ? (...args: any[]) => {
                if (++writes === 3) throw new Error('worker muerto');
                return target.$executeRaw(...args);
              }
            : typeof target[key] === 'function'
              ? target[key].bind(target)
              : target[key],
      });
      await expect(writeOutcomesOutsideTheLoad(dying, run, 100)).rejects.toThrow('worker muerto');
      expect(await outcomesOf(h, run.id)).toHaveLength(200);

      expect(await env.runner.execute(spec.job, JOB)).toBe('completed');
      await expectCount(h, run.id, 373, { created: 3, out_of_scope: 370 });
      // Closing again writes nothing twice.
      await writeOutcomesOutsideTheLoad(h.tx as any, run, 100);
      await settleRowOutcomes(h.tx as any, run);
      await expectCount(h, run.id, 373, { created: 3, out_of_scope: 370 });
    });
  });

  it('todo estaba repetido, desde la vista previa o porque apareció antes de cargar: completed con 0 creados', async () => {
    for (const when of ['preview', 'load'] as const) {
      await withTwoStores(async (h) => {
        const handler = productsHandler() as any;
        if (when === 'load') {
          // Created another way after the preview: `openPage` compares again.
          Object.assign(handler, {
            derivedFields: [],
            deriveKeys: (data: object) => ({ data }),
            findExisting: async () => new Map(),
            rowsTogether: async () => new Set(),
            describeExisting: async () => new Map(),
            recheckExisting: async (rows: { id: number }[]) =>
              new Map(
                rows.map((r) => [
                  r.id,
                  { kind: 'skip', matched_by: 'sku', existing_id: 77, issue: { field: 'sku', code: 'already_exists', message: 'Ya existe', severity: 'warning' } },
                ]),
              ),
          });
        }
        const env = await makeEnv(h, [handler]);
        const { run, table, job } = await loadOf(h, h.a, 5);
        if (when === 'preview') await mark(h, table, 1, 5, EXISTS);
        expect([when, await env.runner.execute(job, JOB)]).toEqual([when, 'completed']);
        expect(await runRow(h, run.id)).toMatchObject({ status: 'completed', failure_code: null });
        await expectCount(h, run.id, 5, { existing: 5 });
        expect((await outcomesOf(h, run.id))[0]).toMatchObject({ matched_by: 'sku', entity: 'products', entity_id: 77 });
        expect(await h.tx.$queryRawUnsafe(`SELECT id FROM spec_widgets`)).toEqual([]);
      });
    }
  });

  it('el reintento de 3 filas recibe 3, con su número original; el padre no cambia y cada uno enlaza al otro', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [productsHandler()]);
      const { run, table, job } = await loadOf(h, h.a, 10);
      for (const n of [2, 5, 9]) await mark(h, table, n, n, ERROR);
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      await expectCount(h, run.id, 10, { created: 7, error: 3 });
      const parent = { tally: await tallyOf(h, run.id), rows: await outcomesOf(h, run.id) };

      const { public_id, number } = await as(h.a, () => env.control.retryErrors(run.public_id));
      const child = await h.tx.import_runs.findFirstOrThrow({ where: { public_id, store_id: h.a.store_id } });
      const [{ row_ledger }] = await h.tx.$queryRawUnsafe<any[]>(`SELECT row_ledger FROM import_tables WHERE run_id = $1`, child.id);
      expect(row_ledger).toEqual({ received: 3, first_row: 2, last_row: 9, discarded: [], retry: true });

      // The person fixes one, leaves one out and loads.
      await h.tx.$executeRawUnsafe(`UPDATE import_staging_rows SET status = 'valid', errors = '[]'::jsonb, action = 'create' WHERE run_id = $1 AND row_number <> 9`, child.id);
      await h.tx.$executeRawUnsafe(`UPDATE import_runs SET status = 'queued', apply_job_id = 'j3' WHERE id = $1`, child.id);
      expect(await env.runner.execute({ ...job, run_id: child.id, public_id }, 'j3')).toBe('completed');
      await expectCount(h, child.id, 3, { created: 2, error: 1 });
      expect((await outcomesOf(h, child.id)).map((r) => [r.row_number, r.outcome])).toEqual([[2, 'created'], [5, 'created'], [9, 'error']]);
      expect({ tally: await tallyOf(h, run.id), rows: await outcomesOf(h, run.id) }).toEqual(parent);

      const [up, down] = [await viewOf(h, h.a, child.id), await viewOf(h, h.a, run.id)];
      expect(up.count.retry_of).toMatchObject({ public_id: run.public_id, rows: 3 });
      expect(down.count.retries).toEqual([{ public_id, number, rows: 3, text: `3 reintentadas en la importación #${number}` }]);
      expect(down.count.tally!.total.received).toBe(10);
    });
  });

  it('una importación que se descarta sin cargar no deja recuento ni resultados', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [productsHandler()]);
      const { run } = await loadOf(h, h.a, 5, { status: 'ready', apply_job_id: null });
      await as(h.a, () => env.control.cancel(run.public_id));
      expect((await runRow(h, run.id)).status).toBe('cancelled');
      expect(await outcomesOf(h, run.id)).toEqual([]);
      expect(await tallyOf(h, run.id)).toBeNull();
    });
  });

  it('una tabla analizada antes de contar filas (row_ledger NULL) lo dice y no inventa cifras', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [productsHandler()]);
      const spec = await setupRun(h, h.a, skus('W', 4));
      await setLedger(h, spec.table, null);
      expect(await env.runner.execute(spec.job, JOB)).toBe('completed');
      const tally = await expectCount(h, spec.run.id, 0, {});
      expect(tally).toMatchObject({ uncounted_tables: 1, tables: [{ received: null, outcomes: null }] });
      const { count } = await viewOf(h, h.a, spec.run.id);
      expect(count.tally!.tables[0].notice).toContain('Vuelve a analizar');
    });
  });

  it('una fila escrita a mano en la vista previa no es del archivo: se carga y no suma', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [productsHandler()]);
      const { run, table, job } = await loadOf(h, h.a, 5);
      await setLedger(h, table, ledger(1, 4));
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      await expectCount(h, run.id, 4, { created: 4 });

      // It created a record and left a notice: its item is what says it was loaded (u2-14).
      await mark(h, table, 5, 5, `errors = '[{"code":"tax_id_other_supplier","severity":"warning","stage":"apply"}]'::jsonb`);
      await settleRowOutcomes(h.tx as any, { id: run.id, store_id: h.a.store_id });
      expect((await expectCount(h, run.id, 4, { created: 4 })).total.loaded_with_notice).toBe(1);
    });
  });

  it('una página que la persona dejó por fuera: sus filas se recibieron y dicen por qué no están (u6-23)', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [productsHandler()]);
      const { run, table, job } = await loadOf(h, h.a, 5);
      await h.tx.$executeRawUnsafe(`UPDATE import_tables SET table_key = 'ai-p1' WHERE id = $1`, table);
      // «Dejar por fuera la página» takes the rows out of the preview; the ledger still has them.
      await h.tx.$executeRawUnsafe(`DELETE FROM import_staging_rows WHERE table_id = $1 AND row_number IN (4, 5)`, table);
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      await expectCount(h, run.id, 5, { created: 3, excluded: 2 });
      expect((await outcomesOf(h, run.id)).filter((r) => r.outcome === 'excluded').map((r) => [r.row_number, r.failure_code])).toEqual([
        [4, 'page_excluded'],
        [5, 'page_excluded'],
      ]);
    });
  });

  it('una página a medias que quedó sin filas en Revisar: las que leyó la IA se cuentan como dejadas por fuera con su página (u5-34)', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [productsHandler()]);
      const spec = await loadOf(h, h.a, 2);
      await addTable(h, h.a, spec, 'ai-p1', { status: 'skipped', row_ledger: ledger(1, 3) });
      await addTable(h, h.a, spec, 's2', { status: 'skipped', row_ledger: ledger(1, 1) });
      expect(await env.runner.execute(spec.job, JOB)).toBe('completed');
      await expectCount(h, spec.run.id, 6, { created: 2, excluded: 4 });
      expect((await outcomesOf(h, spec.run.id)).filter((r) => r.outcome === 'excluded').map((r) => [r.table_key, r.failure_code])).toEqual([
        ['ai-p1', 'page_excluded'],
        ['ai-p1', 'page_excluded'],
        ['ai-p1', 'page_excluded'],
        // «No importar esta hoja» is still told as such.
        ['s2', 'table_skipped'],
      ]);
    });
  });

  it('una hoja que pasa a estar fuera de alcance sin que se sepa de qué es: el resultado de antes cambia en todas sus filas (u5-34)', async () => {
    await withTwoStores(async (h) => {
      await makeEnv(h, [productsHandler()]);
      const { run, table } = await loadOf(h, h.a, 2);
      await mark(h, table, 1, 1, ERROR);
      const mine = { id: run.id, store_id: h.a.store_id };
      await settleRowOutcomes(h.tx, mine);
      await expectCount(h, run.id, 2, { error: 1, pending: 1 });

      await h.tx.$executeRawUnsafe(`UPDATE import_tables SET status = 'unsupported', unsupported_kind = NULL, deferred_kind = NULL WHERE id = $1`, table);
      await settleRowOutcomes(h.tx, mine);
      await expectCount(h, run.id, 2, { out_of_scope: 2 });
      expect((await outcomesOf(h, run.id)).map((r) => [r.row_number, r.outcome, r.failure_code])).toEqual([
        [1, 'out_of_scope', null],
        [2, 'out_of_scope', null],
      ]);
    });
  });

  it('en la tabla y en el recuento no queda ningún valor del archivo (D15)', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [productsHandler({ failSku: 'Ana Ruiz 1020304050' })]);
      const { run, table, job } = await loadOf(h, h.a, 8);
      await h.tx.$executeRawUnsafe(`UPDATE import_staging_rows SET data = '{"sku":"Ana Ruiz 1020304050"}'::jsonb WHERE table_id = $1 AND row_number = 1`, table);
      await mark(h, table, 2, 2, ERROR);
      await mark(h, table, 3, 3, EXISTS);
      await mark(h, table, 4, 4, LEFT_OUT);
      // A module that puts a value where its code goes.
      await mark(h, table, 5, 5, `status = 'error', errors = '[{"field":"x","code":"ana@correo.co 300 123","message":"x","severity":"error"}]'::jsonb`);
      await mark(h, table, 6, 6, `status = 'error', errors = '[{"field":"x","code":"1020304050","message":"x","severity":"error"}]'::jsonb`);
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      await expectCount(h, run.id, 8, { created: 2, error: 4, existing: 1, excluded: 1 });
      const [{ dump }] = await h.tx.$queryRawUnsafe<any[]>(
        `SELECT (SELECT string_agg(o::text, ' ') FROM import_row_outcomes o WHERE run_id = $1) || ' ' || (SELECT tally::text FROM import_runs WHERE id = $1) AS dump`,
        run.id,
      );
      for (const value of ['Ana', '1020304050', 'ana@correo.co', 'W-', 'abc', 'Café', 'Ya existe']) {
        expect([value, dump.includes(value)]).toEqual([value, false]);
      }
      expect((await outcomesOf(h, run.id)).filter((r) => [5, 6].includes(r.row_number)).map((r) => r.failure_code)).toEqual(['other', 'other']);
    });
  });

  it('dos tiendas: cada una con lo suyo, y nadie lee las filas de la otra', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [productsHandler()]);
      const a = await loadOf(h, h.a, 3);
      const b = await loadOf(h, h.b, 5);
      expect(await env.runner.execute(a.job, JOB)).toBe('completed');
      expect(await outcomesOf(h, b.run.id)).toEqual([]);
      expect(await env.runner.execute(b.job, JOB)).toBe('completed');
      for (const [spec, store, n] of [[a, h.a, 3], [b, h.b, 5]] as const) {
        await expectCount(h, spec.run.id, n, { created: n });
        expect(new Set((await outcomesOf(h, spec.run.id)).map((r) => `${r.store_id}/${r.organization_id}`))).toEqual(
          new Set([`${store.store_id}/${store.organization_id}`]),
        );
      }
    });
  });
});
