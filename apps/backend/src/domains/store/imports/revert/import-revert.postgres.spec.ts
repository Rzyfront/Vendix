/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('../apply/import-apply.fakes-spec').bullmqDouble());

import * as fs from 'fs';
import * as path from 'path';
import type { TestingModule } from '@nestjs/testing';
import type { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { closeTwoStoreHarness, withTwoStores, type HarnessRun, type TwoStoreHarness } from '../../../../../test/imports/two-store.harness';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { CostingMethodResolverService } from '../../inventory/shared/services/costing-method-resolver.service';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import { FakeRedis, FixedPermissions, ManualSignals } from '../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../apply/import-apply-lock.service';
import { bulkImportApp } from '../apply/import-apply.module.fakes-spec';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from '../apply/import-apply.providers';
import { ImportApplyReconciler } from '../apply/import-apply.reconciler';
import { ImportApplyRepository, type ImportApplyDb } from '../apply/import-apply.repository';
import { ImportApplyRunner } from '../apply/import-apply.runner';
import type { ImportApplyHandler, ImportApplyJobData } from '../apply/import-apply.types';
import { IMPORT_ENABLED_SCOPE, type ImportTransactionOptions } from '../contracts/import-decisions';
import type { ImportTargetKey } from '../contracts/imports-contract';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { PrismaImportRevertInterruptedPages } from './import-revert-interrupted';
import { ImportRevertRunner } from './import-revert.runner';
import {
  ImportRevertEngine,
  ImportRevertQueuePort,
  ImportRevertService,
  PrismaImportRevertStore,
  PrismaImportRevertTransactions,
  type ImportRevertJobData,
  type ImportRevertRequest,
  type ImportRevertRunRow,
} from './import-revert.service';

/**
 * u3-13 · deshacer una importación, contra Postgres real (odd/tasks/
 * importador-universal.md §9.1–§9.5, §13.4; D2, S6, S7).
 *
 * Como dueño de una tienda, quiero deshacer una importación —también la que
 * se cortó a la mitad— y que la tienda quede como estaba, para no buscar a
 * mano lo que se alcanzó a crear.
 *
 * Pasos en pantalla: Importar → Cargar → el servidor se cae → la importación
 * queda «Incompleta» → «Deshacer» → la vista previa cuenta todo lo que se
 * creó → «Deshacer» → ya no hay nada de ese archivo en la tienda.
 *
 * The REAL `BulkImportModule` graph, load and undo. Its writers commit on
 * their own, so rows stay, with unique tags, in the disposable database; the
 * SQL of the store runs in the two-store harness, which rolls back.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_db_test \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/revert/import-revert.postgres.spec.ts
 */

type Data = Record<string, unknown>;
interface SpecStore {
  organization_id: number;
  store_id: number;
  user_id: number;
}

const JOB = 'import-apply-u313';
const HOUR = 3_600_000;
const migration = (name: string): string =>
  fs.readFileSync(path.resolve(__dirname, `../../../../../prisma/migrations/${name}/migration.sql`), 'utf8');
const INDEXES: string[] = [
  ...(migration('20270315090000_import_gateway_tables_v2').match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? []),
  ...(migration('20270306090100_drop_legacy_org_unique_indexes').match(/CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_[^"]*number[^"]*"[^;]*;/g) ?? []),
];
const TAG = `${process.pid}${Date.now().toString(36)}`;
let sequence = 0;
const uid = (): string => `${TAG}${++sequence}`;
const digits = (): string => `${Date.now() % 10_000_000}${String(++sequence).padStart(3, '0')}`;

/** The connection of a worker that dies right before its page commits. */
class DyingTransactions extends PrismaImportApplyTransactions {
  written = false;
  private dead = false;

  override base(): ImportApplyDb {
    if (this.dead) throw new Error('worker killed');
    return super.base();
  }

  override run<T>(fn: (tx: ImportApplyDb) => Promise<T>, options: ImportTransactionOptions): Promise<T> {
    if (this.dead) throw new Error('worker killed');
    return super.run(async (tx) => {
      const out = await fn(tx);
      if (this.written) {
        this.dead = true;
        throw new Error('worker killed');
      }
      return out;
    }, options);
  }
}

class MemoryQueue extends ImportRevertQueuePort {
  readonly jobs: { data: ImportRevertJobData; id: string }[] = [];
  async enqueue(data: ImportRevertJobData, id: string): Promise<void> {
    this.jobs.push({ data, id });
  }
}

const undoScope = IMPORT_ENABLED_SCOPE as { undo: boolean };
const undoByDefault = undoScope.undo;

describeDestructiveE2E('u3-13 · undo against Postgres', () => {
  jest.setTimeout(180_000);

  let app: TestingModule;
  let prisma: StorePrismaService;
  let registry: ImportTargetRegistry;
  let a: SpecStore;
  let b: SpecStore;
  let service: ImportRevertService;
  let runner: ImportRevertRunner;
  let engine: ImportRevertEngine;
  let queue: MemoryQueue;
  const store = new PrismaImportRevertStore();

  const db = () => prisma.withoutScope() as any;
  const inStore = <T>(who: SpecStore, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated({ ...who, is_super_admin: true, is_owner: true, roles: ['owner'], permissions: [], request_id: 'u313' } as any, fn);

  async function createStore(label: string): Promise<SpecStore> {
    const tag = `${label}-${uid()}`.toLowerCase();
    const org = await db().organizations.create({ data: { name: `Org ${tag}`, slug: `org-${tag}`, email: `org-${tag}@harness.test` } });
    const row = await db().stores.create({
      data: { organization_id: org.id, name: `Store ${tag}`, slug: `store-${tag}`, tax_id: `9${Date.now()}`.slice(0, 9) },
    });
    const user = await db().users.create({
      data: { organization_id: org.id, username: `owner-${tag}`, email: `owner-${tag}@harness.test`, first_name: 'Dueño', last_name: label, password: 'not-a-real-hash' },
    });
    await db().store_users.create({ data: { store_id: row.id, user_id: user.id } });
    await db().inventory_locations.create({
      data: { organization_id: org.id, store_id: row.id, name: `Bodega ${tag}`, code: `B-${tag}`, type: 'store', is_active: true, is_default: true },
    });
    const out = { organization_id: org.id, store_id: row.id, user_id: user.id };
    await inStore(out, () =>
      new DefaultChartOfAccountsSeederService(app.get(GlobalPrismaService, { strict: false }), app.get(FiscalScopeService, { strict: false })).seed({
        organization_id: org.id,
        store_id: row.id,
      }),
    );
    return out;
  }

  async function createRun(who: SpecStore, target: ImportTargetKey, rows: Data[]): Promise<ImportApplyJobData> {
    const tenant = { store_id: who.store_id, organization_id: who.organization_id };
    const run = await db().import_runs.create({
      data: { ...tenant, user_id: who.user_id, number: ++sequence, status: 'queued', apply_job_id: JOB, confirmed_revision: 0 },
    });
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'carga.xlsx', sha256: 'a'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    const table = await db().import_tables.create({
      data: {
        ...tenant,
        run_id: run.id,
        source_id: source.id,
        table_key: 's1',
        target_key: target,
        movement: 'create',
        status: 'ready',
        column_map: target === 'products' ? [{ column_index: 0, header: 'Cantidad', field: 'stock_quantity', movement: 'initial_stock' }] : [],
        row_ledger: { received: rows.length, first_row: 1, last_row: rows.length, discarded: [] },
      },
    });
    await db().import_staging_rows.createMany({
      data: rows.map((data, i) => ({
        ...tenant,
        run_id: run.id,
        table_id: table.id,
        row_ref: `${source.id}:s1:${i + 1}`,
        row_number: i + 1,
        group_key: `${source.id}:s1:${i + 1}`,
        action: 'create',
        status: 'valid',
        data: data as Prisma.InputJsonValue,
      })),
    });
    return {
      run_id: run.id,
      public_id: run.public_id,
      ...tenant,
      user_id: who.user_id,
      roles: ['owner'],
      permissions: [],
      request_id: `import-run-${run.public_id}`,
      kind: 'confirm',
      queued_attempts: 0,
      enqueued_at: new Date().toISOString(),
    } as ImportApplyJobData;
  }

  const load = (who: SpecStore, job: ImportApplyJobData, tx = new PrismaImportApplyTransactions(prisma)) =>
    inStore(who, () =>
      new ImportApplyRunner(
        new ImportApplyRepository(),
        new ImportApplyLockService(new FakeRedis() as any),
        registry,
        tx,
        new FixedPermissions('all'),
        new ManualSignals(),
        new SystemImportApplyClock(),
      ).execute(job, JOB),
    );

  /** The server dies with the page written and not committed; the minute pass leaves the run `partial`. */
  async function cut(who: SpecStore, job: ImportApplyJobData, target: ImportTargetKey): Promise<void> {
    const tx = new DyingTransactions(prisma);
    const handler = registry.require(target) as unknown as ImportApplyHandler;
    const write = handler.applyPage.bind(handler);
    const spy = jest.spyOn(handler, 'applyPage').mockImplementation(async (rows, ctx) => {
      const out = await write(rows, ctx);
      tx.written = true;
      return out;
    });
    await expect(load(who, job, tx)).rejects.toThrow('worker killed');
    spy.mockRestore();
    const reconciler = new ImportApplyReconciler(
      new PrismaImportApplyTransactions(prisma),
      new ImportApplyRepository(),
      new ImportApplyLockService(new FakeRedis() as any),
      { state: async () => null, deadlineAt: async () => null } as any,
      new FakeRedis() as any,
      registry,
      {} as any,
    );
    await inStore(who, async () => reconciler.reconcileLoad((await runOf(job)) as any, new Date()));
    expect(await runOf(job)).toMatchObject({ status: 'partial' });
    // Only what was committed before the page (categories and brands) has its item.
    expect((await itemsOf(job)).filter((i) => i.entity === target)).toEqual([]);
  }

  const runOf = (job: { run_id: number }): Promise<any> => db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } });
  /** Without the `bigint` ids: jest cannot send them from a worker when an assertion fails. */
  const itemsOf = (job: { run_id: number }): Promise<any[]> =>
    db().import_run_items.findMany({
      where: { run_id: job.run_id },
      select: { entity: true, entity_id: true, action: true, revert_status: true, revert_reason: true, revert_message: true },
      orderBy: { id: 'asc' },
    });
  const rowsOf = (job: { run_id: number }): Promise<any[]> =>
    db().import_staging_rows.findMany({ where: { run_id: job.run_id }, orderBy: { id: 'asc' } });
  const outcomesOf = async (job: { run_id: number }): Promise<string[]> =>
    (await db().import_row_outcomes.findMany({ where: { run_id: job.run_id }, orderBy: { row_number: 'asc' } })).map((r: any) => r.outcome);

  const preview = (who: SpecStore, job: ImportApplyJobData, request: ImportRevertRequest = { scope: 'all' }) =>
    inStore(who, () => service.preview(job.public_id, request));
  async function undo(who: SpecStore, job: ImportApplyJobData, request: ImportRevertRequest = { scope: 'all' }) {
    await inStore(who, () => service.start(job.public_id, request));
    const { data, id } = queue.jobs[queue.jobs.length - 1];
    return inStore(who, () => runner.execute(data, id));
  }
  const failure = async (promise: Promise<unknown>): Promise<any> =>
    promise.then(
      () => {
        throw new Error('expected a failure');
      },
      (error) => error,
    );

  const detailsOf = (error: any) => error.getResponse().details;

  const products = (tag: string): Data[] => {
    const product = (n: number, extra: Data = {}): Data => ({
      name: `PRODUCTO ${tag} n.º ${n}`,
      sku: `P-${tag}-${n}`,
      barcode: `77${digits()}`,
      base_price: 12_500,
      cost_price: 4_000 + n,
      stock_quantity: 5 + n,
      category_names: `Categoría ${tag}`,
      brand_name: `Marca ${tag}`,
      ...extra,
    });
    return [
      product(1),
      product(2, { stock_quantity: null }),
      { parent_sku: `P-${tag}-2`, sku: `P-${tag}-2-S`, variant_size: 'S', base_price: 13_000, cost_price: 4_100, stock_quantity: 3 },
      product(3),
    ];
  };
  const suppliers = (tag: string): Data[] =>
    [1, 2, 3].map((n) => ({ name: `Proveedor ${tag} ${n}`, code: `PR-${tag}-${n}`, tax_id: `8${digits()}`, email: `p${n}-${tag}@harness.test`.toLowerCase() }));
  const customers = (tag: string): Data[] =>
    [1, 2, 3].map((n) => ({
      first_name: `Ana ${n}`,
      last_name: `Prueba${tag}`,
      email: `c${n}-${tag}@harness.test`.toLowerCase(),
      document_type: 'CC',
      document_number: `1${digits().slice(-9)}`,
      phone: `3${digits().slice(-9)}`,
    }));
  const makers = { products, suppliers, customers };

  /** Records of the file the store still shows. */
  async function shown(who: SpecStore, target: keyof typeof makers, rows: Data[]): Promise<number> {
    if (target === 'products') {
      return db().products.count({
        where: { store_id: who.store_id, sku: { in: rows.filter((r) => !r.parent_sku).map((r) => r.sku) }, state: { not: 'archived' } },
      });
    }
    if (target === 'suppliers') {
      return db().suppliers.count({
        where: { organization_id: who.organization_id, code: { in: rows.map((r) => r.code) }, state: { not: 'archived' }, is_active: true },
      });
    }
    return db().users.count({
      where: { email: { in: rows.map((r) => r.email) }, state: { not: 'archived' }, store_users: { some: { store_id: who.store_id } } },
    });
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    ({ app } = await bulkImportApp());
    prisma = app.get(StorePrismaService, { strict: false });
    registry = app.get(ImportTargetRegistry, { strict: false });
    for (const sql of INDEXES) await db().$executeRawUnsafe(sql);
    const role = { name: 'customer', organization_id: null, is_system_role: true };
    if (!(await db().roles.findFirst({ where: role }))) await db().roles.create({ data: role });
    a = await createStore('A');
    b = await createStore('B');
    const clock = new SystemImportApplyClock();
    const tx = new PrismaImportRevertTransactions(prisma);
    queue = new MemoryQueue();
    engine = new ImportRevertEngine(registry, store, tx, clock);
    const pages = new PrismaImportRevertInterruptedPages(new ImportApplyRepository(), registry);
    service = new ImportRevertService(engine, store, tx, queue, clock, { notify: async () => [] } as any, pages);
    runner = new ImportRevertRunner(
      engine,
      store,
      tx,
      new ImportApplyLockService(new FakeRedis() as any),
      new FixedPermissions('all'),
      new ManualSignals(),
      clock,
    );
  });
  beforeEach(() => {
    undoScope.undo = true;
    // Global in the application, a double in this graph: the real one, for the stock the undo takes out.
    const costing = new CostingMethodResolverService(app.get(GlobalPrismaService, { strict: false }));
    jest
      .spyOn(StockLevelManager.prototype as any, 'resolveCostingMethodForStockUpdate')
      .mockImplementation((tx: any) => costing.resolveCostingMethod(a.organization_id, a.store_id, tx));
  });
  afterEach(() => {
    undoScope.undo = undoByDefault;
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await closeTwoStoreHarness();
    await prisma?.$disconnect();
    await app?.close();
  });

  // ─── The whole way ────────────────────────────────────────────────────────

  describe.each(['products', 'suppliers', 'customers'] as const)('%s', (target) => {
    it('a finished load is undone whole; undoing it again answers 409', async () => {
      const rows = makers[target](uid());
      const heads = rows.filter((r) => !r.parent_sku).length;
      const job = await createRun(a, target, rows);
      expect(await load(a, job)).toBe('completed');
      expect(await shown(a, target, rows)).toBe(heads);
      const items = await itemsOf(job);

      const seen = await preview(a, job);
      expect(seen.preview).toMatchObject({ to_revert: items.length, blocked_total: 0, unavailable: 0, unrecognised: 0 });
      expect(await undo(a, job)).toBe('reverted');

      expect(await shown(a, target, rows)).toBe(0);
      expect((await itemsOf(job)).map((i) => i.revert_status)).toEqual(items.map(() => 'reverted'));
      expect((await failure(preview(a, job))).getStatus()).toBe(409);
    });

    it('a load cut before its page committed is undone without «Continuar»: no record stays unexplained', async () => {
      const rows = makers[target](uid());
      const heads = rows.filter((r) => !r.parent_sku).length;
      const job = await createRun(a, target, rows);
      await cut(a, job, target);
      expect(await shown(a, target, rows)).toBe(heads);

      const before = await itemsOf(job);
      const seen = await preview(a, job);
      expect(seen.preview.to_revert).toBeGreaterThanOrEqual(rows.length);
      expect(seen.preview).toMatchObject({ blocked_total: 0, unrecognised: 0 });
      // Read only: neither an item nor a result.
      expect(await itemsOf(job)).toEqual(before);
      expect((await rowsOf(job)).every((r) => r.action === 'create')).toBe(true);

      expect(await undo(a, job)).toBe('reverted');
      expect(await shown(a, target, rows)).toBe(0);
      expect(await outcomesOf(job)).toEqual(rows.map(() => 'created'));
      expect((await itemsOf(job)).every((i) => i.revert_status === 'reverted')).toBe(true);
    });
  });

  it('a record of the cut page changed by hand: «Continuar» first; past that moment the undo leaves it to check', async () => {
    const rows = suppliers(uid());
    const job = await createRun(a, 'suppliers', rows);
    await cut(a, job, 'suppliers');
    await db().suppliers.updateMany({ where: { code: rows[0].code as string, organization_id: a.organization_id }, data: { tax_id: `7${digits()}` , name: 'Otro nombre' } });

    const error = await failure(inStore(a, () => service.start(job.public_id, { scope: 'all' })));
    expect([error.getStatus(), detailsOf(error)]).toEqual([409, { reason: 'continue_first', rows: 1 }]);
    expect(await itemsOf(job)).toEqual([]);

    await db().import_runs.update({ where: { id: job.run_id }, data: { undo_until: new Date(Date.now() + HOUR / 2) } });
    const seen = await preview(a, job);
    expect(seen.summary).toBe('Se desharán 2 · 1 para revisar');
    expect(await undo(a, job)).toBe('reverted');
    expect(await shown(a, 'suppliers', rows)).toBe(1);
    expect((await rowsOf(job))[0].errors.at(-1).code).toBe('IMPORT_ROW_INTERRUPTED');
    expect(await outcomesOf(job)).toEqual(['error', 'created', 'created']);
  });

  it('a product knows its categories and its brand; undoing only the category drags it with its stock', async () => {
    const tag = uid();
    const job = await createRun(a, 'products', products(tag));
    expect(await load(a, job)).toBe('completed');
    const run = (await store.loadRun(db(), a.store_id, job.run_id)) as ImportRevertRunRow;
    const items = await store.liveItems(db(), run);
    const category = items.find((i) => i.entity === 'categories');
    const brand = items.find((i) => i.entity === 'brands');
    const heads = items.filter((i) => i.entity === 'products');
    const refs = await store.references(db(), run, heads);
    for (const head of heads) {
      expect(refs.filter((r) => r.item_id === head.id)).toEqual(
        expect.arrayContaining([
          { item_id: head.id, entity: 'categories', entity_id: category?.entity_id },
          { item_id: head.id, entity: 'brands', entity_id: brand?.entity_id },
        ]),
      );
    }
    const seen = await preview(a, job, { scope: 'modules', modules: ['categories'] });
    expect(seen.preview.dragged.map((d) => d.target)).toEqual(expect.arrayContaining(['products', 'inventory_adjustments']));
  });

  it('another store neither sees nor undoes the run', async () => {
    const rows = suppliers(uid());
    const job = await createRun(a, 'suppliers', rows);
    expect(await load(a, job)).toBe('completed');
    for (const call of [() => service.preview(job.public_id, { scope: 'all' }), () => service.start(job.public_id, { scope: 'all' })]) {
      expect((await failure(inStore<unknown>(b, call))).getStatus()).toBe(404);
    }
    expect(await runOf(job)).toMatchObject({ status: 'completed' });
    expect(await shown(a, 'suppliers', rows)).toBe(3);
  });

  it('a serialization conflict with another connection retries the item and undoes it once', async () => {
    const rows = suppliers(uid()).slice(0, 1);
    const job = await createRun(a, 'suppliers', rows);
    expect(await load(a, job)).toBe('completed');
    const handler = registry.require('suppliers') as any;
    const revert = handler.revert.bind(handler);
    const calls: number[] = [];
    jest.spyOn(handler, 'revert').mockImplementation(async (...args: any[]) => {
      calls.push(calls.length + 1);
      // Someone saves the supplier while its undo is open.
      if (calls.length === 1) {
        await db().$executeRawUnsafe(`UPDATE suppliers SET updated_at = now() WHERE code = $1`, rows[0].code);
      }
      return revert(...args);
    });
    expect(await undo(a, job)).toBe('reverted');
    expect(calls).toEqual([1, 2]);
    expect(await shown(a, 'suppliers', rows)).toBe(0);
  });

  // ─── The SQL of the store ─────────────────────────────────────────────────

  describe('store, over two stores in one transaction that rolls back', () => {
    const rowOf = async (h: TwoStoreHarness, run: HarnessRun) =>
      (await store.loadRun(h.tx, run.store_id, run.id)) as ImportRevertRunRow;
    const item = (h: TwoStoreHarness, run: HarnessRun, values: Record<string, any> = {}) =>
      h.insert('import_run_items', {
        run_id: run.id,
        store_id: run.store_id,
        organization_id: run.organization_id,
        table_id: run.table_id,
        row_ref: '1:s1:1',
        entity: 'customers',
        action: 'created',
        movement: 'create',
        applied_at: new Date(),
        ...values,
      }) as Promise<number>;

    it('marks only its own live items, and a reverted one never again', async () => {
      await withTwoStores(async (h) => {
        const run = await h.createRun(h.a);
        const other = await h.createRun(h.b);
        const [one, two] = [await item(h, run, { entity_id: 1 }), await item(h, run, { entity_id: 2 })];
        const foreign = await item(h, other, { entity_id: 3 });
        const revertId = (await h.insert('import_reverts', {
          run_id: run.id, store_id: run.store_id, organization_id: run.organization_id, user_id: h.a.user_id, scope: 'all',
        })) as number;
        const row = await rowOf(h, run);
        const marks = [one, two, foreign].map((id) => ({ item_id: id, status: 'reverted' as const, reason: null, message: 'imports.revert.reverted', ref: null }));
        expect(await store.markItems(h.tx, { ...row, store_id: h.b.store_id }, revertId, marks, new Date())).toBe(0);
        expect(await store.markItems(h.tx, row, revertId, marks.slice(1), new Date())).toBe(1);
        expect(await store.markItems(h.tx, row, revertId, marks, new Date())).toBe(1);
        expect(await store.markItems(h.tx, row, revertId, marks, new Date())).toBe(0);
        expect(await store.tally(h.tx, row)).toEqual({ live: 0, reverted: 2, blocked: 0 });
        expect(await store.revertTally(h.tx, row, revertId)).toMatchObject({ reverted: 2, blocked: 0, failed: 0 });
        expect(await store.liveItems(h.tx, await rowOf(h, other))).toHaveLength(1);
        expect(await store.loadRun(h.tx, h.b.store_id, run.id)).toBeNull();
      });
    });

    it('only the owner job moves the run, and a run that changed cannot be locked', async () => {
      await withTwoStores(async (h) => {
        const row = await rowOf(h, await h.createRun(h.a));
        const now = new Date();
        expect(await store.lockRun(h.tx, { ...row, store_id: h.b.store_id })).toBe(false);
        expect(await store.lockRun(h.tx, row)).toBe(true);
        expect(await store.moveRun(h.tx, row, { status: 'completed', job_id: null }, { status: 'reverting', job_id: 'j1' }, now)).not.toBeNull();
        expect(await store.moveRun(h.tx, row, { status: 'completed', job_id: null }, { status: 'reverting', job_id: 'j2' }, now)).toBeNull();
        expect(await store.lockRun(h.tx, row)).toBe(false);
        expect([await store.isOwner(h.tx, row, 'j1'), await store.isOwner(h.tx, row, 'j2')]).toEqual([true, false]);
        expect(await store.moveRun(h.tx, row, { status: 'reverting', job_id: 'j2' }, { status: 'reverted' }, now)).toBeNull();
      });
    });

    it('D-1: only runs with something left to undo, once', async () => {
      await withTwoStores(async (h) => {
        const now = new Date();
        const until = new Date(now.getTime() + 24 * HOUR);
        const soon = { undo_until: new Date(now.getTime() + 20 * HOUR) };
        const live = await h.createRun(h.a, soon);
        await item(h, live);
        const saved = await h.createRun(h.a, { ...soon, context: { confirm: { mode: 'save_only' } } });
        const undone = await h.createRun(h.b, { ...soon, status: 'partially_reverted' });
        await item(h, undone, { revert_status: 'reverted', reverted_at: now });
        const interrupted = await h.createRun(h.b, { ...soon, status: 'partial' });
        await h.tx.$executeRawUnsafe(
          `UPDATE import_tables SET page_mark = '{"last_row_id":null,"at":[],"missing":[1],"keyless":[]}'::jsonb WHERE id = $1`,
          interrupted.table_id,
        );
        const later = await h.createRun(h.a, { undo_until: new Date(now.getTime() + 25 * HOUR) });
        await item(h, later);
        const mine = new Set([live, saved, undone, interrupted, later].map((r) => r.id));
        const due = async () => (await store.expiringRuns(h.tx, now, until, 0, 1000)).map((r) => r.id).filter((id) => mine.has(id));

        expect(await due()).toEqual([live.id, interrupted.id]);
        expect((await rowOf(h, saved)).save_only).toBe(true);
        expect(await store.markUndoExpiringNotified(h.tx, await rowOf(h, saved), now, until)).toBe(false);
        expect(await store.markUndoExpiringNotified(h.tx, await rowOf(h, live), now, until)).toBe(true);
        expect(await store.markUndoExpiringNotified(h.tx, await rowOf(h, live), now, until)).toBe(false);
        expect(await due()).toEqual([interrupted.id]);
      });
    });

    it('an entry points to the accounts of its lines, and an opening receivable to its customer', async () => {
      await withTwoStores(async (h) => {
        const tenant = { store_id: h.a.store_id, organization_id: h.a.organization_id };
        const run = await h.createRun(h.a);
        const account = await h.insert('chart_of_accounts', { organization_id: tenant.organization_id, code: 'SPEC', name: 'Cuenta de prueba', level: 1 });
        const period = await h.insert('fiscal_periods', { organization_id: tenant.organization_id, name: 'Periodo', start_date: new Date(), end_date: new Date() });
        const entry = await h.insert('accounting_entries', { ...tenant, fiscal_period_id: period });
        await h.insert('accounting_entry_lines', { entry_id: entry, account_id: account });
        const ar = await h.insert('accounts_receivable', { ...tenant, customer_id: h.a.user_id });
        const opening = await item(h, run, { entity: 'receivables_opening', entity_id: entry, receipt: { ar_id: ar } });
        const none = await item(h, run, { entity: 'journal_entries', entity_id: 77 });
        await h.insert('import_run_effects', {
          ...tenant, run_id: run.id, item_id: opening, kind: 'accounting_entry', ref_table: 'accounting_entries', ref_id: entry,
        });
        const row = await rowOf(h, run);
        const refs = await store.references(h.tx, row, await store.liveItems(h.tx, row));
        expect(refs).toEqual(
          expect.arrayContaining([
            { item_id: opening, entity: 'chart_of_accounts', entity_id: account },
            { item_id: opening, entity: 'customers', entity_id: h.a.user_id },
            { item_id: none, entity: 'chart_of_accounts', entity_id: 0 },
          ]),
        );
        expect(refs).toHaveLength(3);
      });
    });
  });
});
