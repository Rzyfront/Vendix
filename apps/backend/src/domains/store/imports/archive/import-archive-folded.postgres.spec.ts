/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('../apply/import-apply.fakes-spec').bullmqDouble());

import { gzipSync } from 'node:zlib';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { ImportWorld, type WorldStore } from '../apply/import-apply.load.fakes-spec';
import { importSourceArchiveKey } from '../cleanup/import-archive-key';
import { importDocumentRowRef, type ImportTargetKey } from '../contracts/imports-contract';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import { ImportStagingValidationService } from '../staging/import-staging-validation.service';
import { ImportArchiveWriterService } from './import-archive-writer.service';
import { ImportArchiveRepository } from './import-archive.repository';
import { sha, versionedS3 } from './import-archive.world-spec';
import { importRowsArchiveKey } from './import-rows-archive';

/**
 * u6-02 · las líneas de un documento en el archivo histórico (odd/tasks/
 * importador-universal.md §18.2; D21, S25), con carga y deshacer reales.
 *
 * Como dueño de una tienda, quiero que al deshacer la carga de una factura o
 * de un recibo todas sus líneas digan «Carga deshecha», para no creer que
 * parte de lo que deshice sigue en mi tienda.
 *
 * Pasos en pantalla: Compras → «Importar» → una factura de 3 líneas y una que
 * se excluye → Cargar → una orden en borrador → Deshacer → en el archivo
 * histórico las 3 líneas dicen «Carga deshecha» y la excluida sigue igual.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/archive/import-archive-folded.postgres.spec.ts
 */
describeDestructiveE2E('Archivo histórico · líneas de un documento, con carga y deshacer reales (Postgres)', () => {
  jest.setTimeout(180_000);
  useImportScope();
  const w = new ImportWorld();
  const { s3, bucket } = versionedS3();
  let a: WorldStore;
  let writer: ImportArchiveWriterService;

  beforeAll(async () => {
    assertDisposableDatabase();
    await w.start();
    a = await w.createStore('A');
    writer = new ImportArchiveWriterService(new ImportArchiveRepository(w.prisma), s3);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => w.stop());

  interface Page {
    header: Record<string, string>;
    lines: (string | number)[][];
  }
  /** One document read by the document lane, a table per page, as «Revisar» shows it. `excluded`: lines the person took out. */
  async function review(target_key: ImportTargetKey, movement: string, fields: string[], pages: Page[], excluded: string[] = []): Promise<any> {
    const tenant = { store_id: a.store_id, organization_id: a.organization_id };
    const run = await w.db().import_runs.create({ data: { ...tenant, user_id: a.user_id, number: Number(w.digits().slice(-6)), status: 'ready' } });
    const body = Buffer.from(`%PDF-1.4 ${w.uid()}`);
    const source = await w.db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'documento.pdf', mime: 'application/pdf', sha256: sha(body), size_bytes: body.length, storage_status: 'stored', pages_total: pages.length },
    });
    const copy: object[] = [];
    const tables: bigint[] = [];
    for (const [i, { header, lines }] of pages.entries()) {
      const page = i + 1;
      const table = await w.db().import_tables.create({
        data: {
          ...tenant, run_id: run.id, source_id: source.id, table_key: `ai-p${page}`, locator: `pág. ${page}`, target_key, movement, status: 'ready',
          column_map: fields.map((field, column_index) => ({ column_index, header: field, field, decided_by: 'llm' })),
          document_header: Object.entries(header).map(([key, value]) => ({ key, value })),
          row_ledger: { received: lines.length, first_row: 1, last_row: lines.length, discarded: [] },
        },
      });
      tables.push(table.id);
      await w.db().import_staging_rows.createMany({
        data: lines.map((cells, at) => ({
          ...tenant, run_id: run.id, table_id: table.id, row_ref: importDocumentRowRef(source.id, page, at + 2), row_number: at + 1, action: 'create',
          raw: { cells: cells.map(String) }, data: {},
          ...(excluded.includes(String(cells[0])) ? { excluded: true, status: 'excluded' } : { status: 'valid' }),
        })),
      });
      copy.push(...lines.map((cells, at) => ({ table_key: `ai-p${page}`, row_number: at + 1, page, headers: fields, cells: cells.map(String) })));
    }
    const own = { ...tenant, public_id: run.public_id };
    const archive_key = importSourceArchiveKey(own, source.id);
    const archive_rows_key = importRowsArchiveKey({ ...own, id: run.id } as any, source.id);
    bucket.seed(archive_key, body, 'application/pdf');
    bucket.seed(archive_rows_key, gzipSync(copy.map((row) => `${JSON.stringify(row)}\n`).join('')), 'application/gzip');
    await w.db().import_sources.update({ where: { id: source.id }, data: { archive_key, archived_at: new Date(), archive_rows_key } });
    const validation = w.app.get(ImportStagingValidationService, { strict: false });
    await w.inStore(a, async () => {
      for (const id of tables) await validation.revalidateTable(run, id);
      await new ImportStagingDecisionsService(w.prisma).settle(run);
    });
    return run;
  }

  /** What the archive says of each line once its job ends, page by page. */
  async function states(run: any): Promise<[string, string, string | null, number | null][]> {
    await writer.execute({ id: run.id, store_id: a.store_id });
    expect(await w.db().import_runs.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({ archive_status: 'complete' });
    const entries = await w.db().import_archive_entries.findMany({
      where: { archive: { run_id: run.id } }, include: { archive: true }, orderBy: [{ archive_id: 'asc' }, { row_number: 'asc' }],
    });
    return entries.map((e: any) => [`${e.archive.table_key}:${e.row_number}`, e.state, e.entity, e.entity_id]);
  }
  /** The daily purge took the staging, and the archive is asked again. */
  async function purged(run: any) {
    await w.db().import_staging_rows.deleteMany({ where: { run_id: run.id } });
    await w.db().import_runs.update({ where: { id: run.id }, data: { archive_status: 'pending' } });
    return states(run);
  }

  const COLUMNS = ['sku', 'name', 'quantity', 'unit_cost', 'tax_rate', 'amount'];
  async function invoice(split: number, excluded = false) {
    const products: any[] = [];
    for (let i = 0; i < 4; i += 1) products.push(await w.product(a));
    const tax_id = w.digits();
    await w.db().suppliers.create({ data: { organization_id: a.organization_id, store_id: a.store_id, name: `ABC ${tax_id}`, code: `C-${tax_id}`, tax_id } });
    const lines = products.slice(0, excluded ? 4 : 3).map((p) => [p.sku, p.name, 1, 100, '', 100]);
    const pages: Page[] = [
      { header: { NIT: tax_id, Factura: `F-${w.uid()}`, Fecha: '2026-12-01' }, lines: lines.slice(0, split) },
      { header: {}, lines: lines.slice(split) },
    ];
    return review('purchase_orders', 'purchase', COLUMNS, pages.filter((p) => p.lines.length), excluded ? [products[3].sku] : []);
  }

  it.each([['en una página', 4], ['repartida en 2 páginas', 2]])('una factura de 3 líneas %s: cada una es de su orden y al deshacerla las 3 quedan deshechas; la excluida sigue igual', async (_where, split) => {
    const run = await invoice(split, true);
    expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 1, errors: 0 } });
    const [order, ...more] = await w.items(run, 'purchase_orders');
    expect(more).toEqual([]);
    expect(await w.db().purchase_order_items.count({ where: { purchase_order_id: order.entity_id } })).toBe(3);

    const mine = (state: string) => [state, 'purchase_orders', order.entity_id];
    const loaded = await states(run);
    expect(loaded.map((e) => e.slice(1))).toEqual([mine('loaded'), mine('loaded'), mine('loaded'), ['archive_only', null, null]]);
    expect(await w.undo(a, run)).toBe('reverted');
    const undone = await states(run);
    expect(undone.map((e) => e.slice(1))).toEqual([mine('reverted'), mine('reverted'), mine('reverted'), ['archive_only', null, null]]);
    expect(await purged(run)).toEqual(undone);
  });

  it('una factura que ya se aprobó no se deshace: sus 3 líneas siguen cargadas', async () => {
    const run = await invoice(3);
    await w.load(a, run);
    const [order] = await w.items(run, 'purchase_orders');
    await w.db().purchase_orders.update({ where: { id: order.entity_id }, data: { status: 'approved' } });
    expect(await w.undo(a, run)).not.toBe('reverted');
    expect((await states(run)).map(([, state]) => state)).toEqual(['loaded', 'loaded', 'loaded']);
  });

  it('un gasto de 3 líneas: las 3 son del gasto y quedan deshechas con él, también con el staging purgado', async () => {
    const run = await review('expenses', 'create', ['description', 'quantity', 'amount'], [
      { header: { Establecimiento: 'Papelería El Cid', Fecha: '2026-12-05', Total: '60000' }, lines: [['Resma', 1, 30000], ['Tóner', 1, 20000], ['Cinta', 1, 10000], ['Bolsa', 1, 500]] },
    ], ['Bolsa']);
    expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 1, errors: 0 } });
    const [expense, ...more] = await w.items(run, 'expenses');
    expect(more).toEqual([]);
    const mine = (state: string) => [state, 'expenses', expense.entity_id];
    expect((await states(run)).map((e) => e.slice(1))).toEqual([mine('loaded'), mine('loaded'), mine('loaded'), ['archive_only', null, null]]);
    expect(await w.undo(a, run)).toBe('reverted');
    const undone = await states(run);
    expect(undone.map((e) => e.slice(1))).toEqual([mine('reverted'), mine('reverted'), mine('reverted'), ['archive_only', null, null]]);
    expect(await purged(run)).toEqual(undone);
  });

  /** Acceptance of u6-36: the record was deleted by hand before the undo. */
  it('un gasto de 3 líneas que ya se borró en Gastos: al deshacer, las 3 dicen «Carga deshecha»', async () => {
    const run = await review('expenses', 'create', ['description', 'quantity', 'amount'], [
      { header: { Establecimiento: 'Papelería El Cid', Fecha: '2026-12-05', Total: '60000' }, lines: [['Resma', 1, 30000], ['Tóner', 1, 20000], ['Cinta', 1, 10000]] },
    ]);
    await w.load(a, run);
    const [expense] = await w.items(run, 'expenses');
    expect((await states(run)).map(([, state]) => state)).toEqual(['loaded', 'loaded', 'loaded']);
    await w.db().expenses.delete({ where: { id: expense.entity_id } });
    await w.undo(a, run);
    expect((await w.items(run, 'expenses')).map((i) => [i.action, i.revert_status])).toEqual([['created', 'not_applicable']]);
    const undone = await states(run);
    expect(undone.map(([, state]) => state)).toEqual(['reverted', 'reverted', 'reverted']);
    expect(await purged(run)).toEqual(undone);
  });

  it('una factura de 3 líneas cuya orden ya se borró: las 3 dicen «Carga deshecha»', async () => {
    const run = await invoice(2);
    await w.load(a, run);
    const [order] = await w.items(run, 'purchase_orders');
    await w.db().purchase_order_items.deleteMany({ where: { purchase_order_id: order.entity_id } });
    await w.db().purchase_orders.delete({ where: { id: order.entity_id } });
    await w.undo(a, run);
    expect((await w.items(run, 'purchase_orders')).map((i) => [i.action, i.revert_status])).toEqual([['created', 'not_applicable']]);
    expect((await states(run)).map(([, state]) => state)).toEqual(['reverted', 'reverted', 'reverted']);
  });
});
