/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('../apply/import-apply.fakes-spec').bullmqDouble());

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { TestingModule } from '@nestjs/testing';
import type { Prisma } from '@prisma/client';
import { Workbook } from 'exceljs';
import { RequestContextService } from '@common/context/request-context.service';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { closeTwoStoreHarness, withTwoStores, type HarnessRun, type TwoStoreHarness } from '../../../../../test/imports/two-store.harness';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { CostingMethodResolverService } from '../../inventory/shared/services/costing-method-resolver.service';
import { CostingService } from '../../inventory/shared/services/costing.service';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import { MenuItemsImportTargetAdapter } from '../adapters/menu-items-import-target.adapter';
import { PriceTierOverridesImportTarget } from '../adapters/price-tier-overrides.import-target';
import { RecipesImportTargetAdapter } from '../adapters/recipes-import-target.adapter';
import { ServicesImportTargetAdapter } from '../adapters/services-import-target.adapter';
import { FakeRedis, FixedPermissions, ManualSignals } from '../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../apply/import-apply-lock.service';
import { bulkImportApp } from '../apply/import-apply.module.fakes-spec';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from '../apply/import-apply.providers';
import { ImportApplyReconciler } from '../apply/import-apply.reconciler';
import { ImportApplyRepository, type ImportApplyDb } from '../apply/import-apply.repository';
import { ImportApplyRunner } from '../apply/import-apply.runner';
import type { ImportApplyHandler, ImportApplyJobData } from '../apply/import-apply.types';
import { ImportArchiveRepository } from '../archive/import-archive.repository';
import { ImportArchiveWriterService } from '../archive/import-archive-writer.service';
import { versionedS3 } from '../archive/import-archive.world-spec';
import { importSourceArchiveKey } from '../cleanup/import-archive-key';
import { IMPORT_ENABLED_SCOPE, IMPORT_LIMITS, type ImportTransactionOptions } from '../contracts/import-decisions';
import type { ImportTargetKey } from '../contracts/imports-contract';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { PrismaImportRevertInterruptedPages } from './import-revert-interrupted';
import { ImportRevertRunner } from './import-revert.runner';
import { PosteriorActivityProbe, PosteriorProbeShared } from './posterior-activity.probe';
import {
  ImportRevertEngine,
  ImportRevertQueuePort,
  ImportRevertService,
  PrismaImportRevertStore,
  PrismaImportRevertTransactions,
  importRevertTxOptions,
  isRevertSerializationFailure,
  type ImportRevertHandler,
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

  /** `ahead` = products of another sheet of the same file, loaded first. */
  async function createRun(who: SpecStore, target: ImportTargetKey, rows: Data[], movement = 'create', ahead: Data[] = [], aheadOf: ImportTargetKey = 'products'): Promise<ImportApplyJobData> {
    const tenant = { store_id: who.store_id, organization_id: who.organization_id };
    const run = await db().import_runs.create({
      data: { ...tenant, user_id: who.user_id, number: ++sequence, status: 'queued', apply_job_id: JOB, confirmed_revision: 0 },
    });
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'carga.xlsx', sha256: 'a'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    const sheets = [
      ...(ahead.length > 0 ? [{ target: aheadOf, movement: aheadOf === 'products' ? 'create' : movement, rows: ahead }] : []),
      { target, movement, rows },
    ];
    for (const [n, sheet] of sheets.entries()) {
      const key = `s${n + 1}`;
      const table = await db().import_tables.create({
        data: {
          ...tenant,
          run_id: run.id,
          source_id: source.id,
          table_key: key,
          target_key: sheet.target,
          movement: sheet.movement,
          status: 'ready',
          column_map: sheet.target === 'products' ? [{ column_index: 0, header: 'Cantidad', field: 'stock_quantity', movement: 'initial_stock' }] : [],
          row_ledger: { received: sheet.rows.length, first_row: 1, last_row: sheet.rows.length, discarded: [] },
        },
      });
      await db().import_staging_rows.createMany({
        data: sheet.rows.map((data, i) => ({
          ...tenant,
          run_id: run.id,
          table_id: table.id,
          row_ref: `${source.id}:${key}:${i + 1}`,
          row_number: i + 1,
          group_key: `${source.id}:${key}:${i + 1}`,
          action: 'create',
          status: 'valid',
          data: data as Prisma.InputJsonValue,
        })),
      });
    }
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
  /** Doubles in this graph, like the costing method above: the real ones write the cost of the product. */
  function realCosting(): void {
    const global = app.get(GlobalPrismaService, { strict: false });
    const scope = { getOperatingScope: async () => 'STORE' };
    const adjustments = (registry.require('inventory_adjustments') as any).adjustments;
    const costing = new CostingService(prisma, global, scope as any);
    jest.replaceProperty(adjustments, 'costingService', costing);
    jest.replaceProperty(adjustments, 'costingMethodResolver', new CostingMethodResolverService(global));
    jest.replaceProperty(adjustments.stockLevelManager, 'costingService', costing);
  }
  /** A published flow governs the adjustments of the store from now on. */
  async function govern(who: SpecStore, tag: string): Promise<void> {
    await db().stores.update({ where: { id: who.store_id }, data: { industries: ['administration'] } });
    const definition = await db().workflow_definitions.create({
      data: {
        organization_id: who.organization_id, store_id: who.store_id, key: `govern-${tag}`,
        created_by_user_id: who.user_id, name: 'Aprobar ajustes', status: 'active',
      },
    });
    const version = await db().workflow_versions.create({
      data: {
        store_id: who.store_id, definition_id: definition.id, version: 1, published_by_user_id: who.user_id,
        schema_version: 'vendix.workflow/v1', definition_hash: 'b'.repeat(64),
        definition: { governs: { operation: 'inventory_adjustment.create', min_amount: 0 } },
      },
    });
    await db().workflow_definitions.update({ where: { id: definition.id }, data: { published_version_id: version.id } });
  }
  /** Name and reason of each row of the file of what stays. */
  const reasonsInFile = async (who: SpecStore, job: ImportApplyJobData): Promise<[string, string][]> => {
    const book = new Workbook();
    await book.xlsx.load((await inStore(who, () => service.latestBlockedFile(job.public_id))).buffer as never);
    const out: [string, string][] = [];
    book.worksheets[0].eachRow((row, n) => void (n > 1 && out.push([row.getCell(5).text, row.getCell(6).text])));
    return out;
  };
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

  it('products loaded with their quantity, one sold: the preview counts products and the result says the same (u5-06a)', async () => {
    const who = await createStore('R');
    const rows = products(uid());
    const job = await createRun(who, 'products', rows);
    realCosting();
    expect(await load(who, job)).toBe('completed');
    const sold = await db().products.findFirstOrThrow({ where: { store_id: who.store_id, sku: rows[3].sku } });
    const { id: location } = await db().inventory_locations.findFirstOrThrow({ where: { store_id: who.store_id, is_default: true } });
    await db().inventory_movements.create({
      data: {
        organization_id: who.organization_id, product_id: sold.id, from_location_id: location,
        quantity: 1, movement_type: 'sale', created_at: new Date(Date.now() + 1000),
      },
    });

    const { records, blocked_records, so_far } = (await preview(who, job)).preview;
    const none = { reverted: 0, blocked: 0, approval: 0, failed: 0, gone: 0, with_stock: 0 };
    // The size and the three adjustments are not records of their own.
    expect(records).toHaveLength(3);
    expect(records).toEqual(
      expect.arrayContaining([
        { ...none, target: 'products', reverted: 2, blocked: 1, with_stock: 2 },
        { ...none, target: 'categories', blocked: 1 },
        { ...none, target: 'brands', blocked: 1 },
      ]),
    );
    expect(blocked_records?.[0]).toMatchObject({ label: expect.stringContaining(sold.name) });
    expect(so_far).toBeUndefined();

    expect(await undo(who, job)).toBe('partially_reverted');
    expect(await shown(who, 'products', rows)).toBe(1);
    expect((await preview(who, job)).preview.so_far).toEqual(records);
  });

  it('products loaded with their quantity and its entries: the preview says the ones the undo then reverses, and when a month is closed (u5-06)', async () => {
    const who = await createStore('ENT');
    const job = await createRun(who, 'products', products(uid()));
    realCosting();
    expect(await load(who, job)).toBe('completed');
    const { organization_id } = who;
    // Booked by the engine after the load: the effects only know the adjustment.
    const booked = await db().accounting_entries.findMany({
      where: { organization_id, source_type: 'inventory.adjusted' },
      select: { id: true, entry_number: true, fiscal_period_id: true },
      orderBy: { id: 'asc' },
    });
    expect(booked).toHaveLength(3);
    const said = { total: 3, first: booked.map((e: any) => ({ id: e.id, number: e.entry_number })) };
    expect((await preview(who, job)).preview.entries).toEqual({ ...said, same_date: true });

    const run = (await runOf(job)) as any;
    const adjustments = (await itemsOf(job)).filter((i) => i.entity === 'inventory_adjustments').map((i) => i.entity_id as number);
    const sources = { ids: [], adjustments };
    const month = (status: string) => db().fiscal_periods.update({ where: { id: booked[0].fiscal_period_id }, data: { status } });
    await month('closed');
    expect(await store.entries(db(), run, sources)).toEqual({ ...said, same_date: false });
    await month('open');
    expect(await store.entries(db(), { ...run, store_id: b.store_id, organization_id: b.organization_id }, sources)).toBeNull();

    expect(await undo(who, job)).toBe('reverted');
    const reversals = await db().accounting_entries.findMany({ where: { organization_id, source_type: 'reversal' }, select: { reversal_of_entry_id: true } });
    expect(reversals.map((r: any) => r.reversal_of_entry_id).sort((x: number, y: number) => x - y)).toEqual(booked.map((e: any) => e.id));
    expect((await store.documents(db(), run, ['entry']))[0].total).toBe(said.total);
    expect(await store.entries(db(), run, sources)).toBeNull();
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

  it('marked rows that are not in the file any more: said, never in silence, and the undo does not wait for them', async () => {
    const rows = suppliers(uid());
    const job = await createRun(a, 'suppliers', rows);
    await cut(a, job, 'suppliers');
    const [first] = await rowsOf(job);
    await db().import_staging_rows.delete({ where: { id: first.id } });
    expect((await preview(a, job)).summary).toBe('Se desharán 2 · 1 para revisar');
    expect(await inStore(a, () => service.start(job.public_id, { scope: 'all' }))).toMatchObject({ unrecognised: 1 });
    const { data, id } = queue.jobs[queue.jobs.length - 1];
    expect(await inStore(a, () => runner.execute(data, id))).toBe('reverted');
    expect((await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id } })).page_mark).toBeNull();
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

  it('undoing only a category leaves the products, sizes and stock of the others exactly as they were', async () => {
    const tag = uid();
    const all = products(tag);
    // Product 1 uses another category; product 2 (with its size) and 3 stay in the first one.
    all[0].category_names = `Otra ${tag}`;
    const size: Data = { parent_sku: `P-${tag}-1`, sku: `P-${tag}-1-M`, variant_size: 'M', base_price: 13_000, cost_price: 4_100, stock_quantity: 7 };
    all[0].stock_quantity = null;
    const rows = [all[0], size, ...all.slice(1)];
    const job = await createRun(a, 'products', rows);
    expect(await load(a, job)).toBe('completed');
    // A size the run added to a product that was already in the store.
    const old = await db().products.create({ data: { store_id: a.store_id, name: `Viejo ${tag}`, slug: `viejo-${tag}`, base_price: 1 } });
    const added = await db().product_variants.create({ data: { product_id: old.id, sku: `V-${tag}`, name: 'L' } });
    const table = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id } });
    await db().import_run_items.create({
      data: {
        run_id: job.run_id, store_id: a.store_id, organization_id: a.organization_id, table_id: table.id, row_ref: 'x:s1:99',
        entity: 'product_variants', entity_id: added.id, action: 'created', movement: 'create', applied_at: new Date(),
      },
    });
    const idOf = async (sku: string) => (await db().products.findFirstOrThrow({ where: { store_id: a.store_id, sku } })).id;
    const kept = await db().product_variants.findFirstOrThrow({ where: { sku: `P-${tag}-1-M` } });
    const category = await db().categories.findFirstOrThrow({ where: { store_id: a.store_id, name: `Categoría ${tag}` } });
    const chosen = await db().import_run_items.findFirstOrThrow({ where: { run_id: job.run_id, entity: 'categories', entity_id: category.id } });

    expect(await undo(a, job, { scope: 'items', item_ids: [Number(chosen.id)] })).toBe('partially_reverted');

    const after = await itemsOf(job);
    const undone = (entity: string) => after.filter((i) => i.entity === entity && i.revert_status === 'reverted').map((i) => i.entity_id);
    expect(undone('categories')).toEqual([category.id]);
    expect(undone('products').sort()).toEqual([await idOf(`P-${tag}-2`), await idOf(`P-${tag}-3`)].sort());
    expect(undone('product_variants')).toHaveLength(1);
    expect(undone('product_variants')).not.toContain(kept.id);
    expect(after.every((i) => ['reverted', 'pending'].includes(i.revert_status))).toBe(true);
    expect(await db().products.findUnique({ where: { id: await idOf(`P-${tag}-1`) } })).toMatchObject({ state: 'active' });
    expect(await db().product_variants.count({ where: { id: { in: [kept.id, added.id] } } })).toBe(2);
    const stock = await db().stock_levels.aggregate({ where: { product_variant_id: kept.id }, _sum: { quantity_on_hand: true } });
    expect(Number(stock._sum.quantity_on_hand)).toBe(7);
  });

  it('its historical archive says «Carga deshecha» of what the undo took and keeps the rest as loaded (u6-02)', async () => {
    const rows = products(uid());
    const job = await createRun(a, 'products', rows);
    const tenant = { store_id: a.store_id, organization_id: a.organization_id };
    const { s3, bucket } = versionedS3();
    const source = await db().import_sources.findFirstOrThrow({ where: { run_id: job.run_id } });
    const archive_key = importSourceArchiveKey({ ...tenant, public_id: job.public_id }, source.id);
    bucket.seed(archive_key, Buffer.from(rows.map((r) => `${r.sku};${r.base_price}`).join('\n')), 'text/csv');
    await db().import_sources.update({ where: { id: source.id }, data: { archive_key, file_name: 'carga.csv', mime: 'text/csv' } });
    const archives = new ImportArchiveWriterService(new ImportArchiveRepository(prisma), s3);
    const states = async (): Promise<string[]> => {
      expect(await archives.execute({ id: job.run_id, store_id: a.store_id })).toBe('complete');
      const entries = await db().import_archive_entries.findMany({ where: { archive: { run_id: job.run_id } }, orderBy: { row_number: 'asc' } });
      return entries.map((e: any) => e.state);
    };
    expect(await load(a, job)).toBe('completed');
    expect(await states()).toEqual(['loaded', 'loaded', 'loaded', 'loaded']);
    // The size is a size: under `products` its id is another product.
    const results = await db().import_row_outcomes.findMany({ where: { run_id: job.run_id }, orderBy: { row_number: 'asc' } });
    expect(results.map((r: any) => r.entity)).toEqual(['products', 'products', 'product_variants', 'products']);

    const where = { store_id: a.store_id, sku: rows[0].sku as string };
    await db().products.updateMany({ where, data: { name: 'Nombre cambiado a mano' } });
    expect(await undo(a, job)).toBe('partially_reverted');
    expect(await states()).toEqual(['loaded', 'reverted', 'reverted', 'reverted']);

    await db().products.updateMany({ where, data: { name: rows[0].name as string } });
    expect(await undo(a, job, { scope: 'all', retry: 'blocked' })).toBe('reverted');
    expect(await states()).toEqual(['reverted', 'reverted', 'reverted', 'reverted']);
  });

  it('what kept a product is solved: ONE retry takes it with its category and its brand', async () => {
    const rows = products(uid());
    const job = await createRun(a, 'products', rows);
    expect(await load(a, job)).toBe('completed');
    const where = { store_id: a.store_id, sku: rows[0].sku as string };
    await db().products.updateMany({ where, data: { name: 'Nombre cambiado a mano' } });
    expect(await undo(a, job)).toBe('partially_reverted');
    const reasons = async () =>
      Object.fromEntries((await itemsOf(job)).filter((i) => i.revert_status !== 'reverted').map((i) => [i.entity, i.revert_reason]));
    expect(await reasons()).toMatchObject({ products: 'changed_after_import', categories: 'used_downstream', brands: 'used_downstream' });

    // What «Listo» offers is what each retry answers, also with its category and brand held by a product that failed (u5-22).
    const offered = async (): Promise<unknown> => {
      const each: Record<string, number> = {};
      for (const retry of ['blocked', 'failed'] as const) {
        each[retry] = (await preview(a, job, { scope: 'all', retry })).preview.to_revert;
      }
      expect((await preview(a, job)).preview.retryable).toEqual(each);
      return each;
    };
    const kept: any[] = await db().import_run_items.findMany({ where: { run_id: job.run_id, revert_status: 'blocked' }, select: { id: true, entity: true } });
    const mark = (ids: unknown[], revert_status: 'blocked' | 'failed') =>
      db().import_run_items.updateMany({ where: { id: { in: ids } }, data: { revert_status } });
    expect(await offered()).toEqual({ blocked: 0, failed: 0 });
    const held = kept.filter((i) => i.entity === 'products').map((i) => i.id);
    await mark(held, 'failed');
    await offered();
    await mark(held, 'blocked');
    const loose = kept.filter((i) => i.entity === 'categories' || i.entity === 'brands').map((i) => i.id);
    await mark(loose, 'failed');
    await offered();
    await mark(loose, 'blocked');

    await db().products.updateMany({ where, data: { name: rows[0].name as string } });
    const before = await itemsOf(job);
    const seen = await preview(a, job, { scope: 'all', retry: 'blocked' });
    expect(seen.preview).toMatchObject({ to_revert: before.filter((i) => i.revert_status === 'blocked').length, blocked_total: 0 });
    expect(await itemsOf(job)).toEqual(before);
    expect(await undo(a, job, { scope: 'all', retry: 'blocked' })).toBe('reverted');
    expect(await reasons()).toEqual({});
    // The end of the undo stays written: the bar and its counts (§13.1).
    const { stage_progress } = await runOf(job);
    expect(stage_progress.filter((s: any) => s.stage === 'revert')).toEqual([
      expect.objectContaining({ status: 'done', message: 'Deshecho', done: seen.preview.to_revert, total: seen.preview.to_revert }),
    ]);
    expect(await shown(a, 'products', rows)).toBe(0);
  });

  it('the same product loaded in two warehouses: choosing the first row takes the second, and the cost goes back', async () => {
    const who = await createStore('C');
    const tag = uid();
    const second = await db().inventory_locations.create({
      data: { organization_id: who.organization_id, store_id: who.store_id, name: `Norte ${tag}`, code: `N-${tag}`, type: 'store', is_active: true },
    });
    const first = await db().inventory_locations.findFirstOrThrow({ where: { store_id: who.store_id, is_default: true } });
    // Initial stock only enters what the same import creates (u6-22).
    const job = await createRun(
      who,
      'inventory_adjustments',
      [
        { sku: `B-${tag}`, quantity: 10, unit_cost: 10, location: first.code },
        { sku: `B-${tag}`, quantity: 10, unit_cost: 20, location: second.code },
      ],
      'initial_stock',
      [{ name: `Base ${tag}`, sku: `B-${tag}`, base_price: 100, cost_price: 5 }],
    );
    realCosting();
    expect(await load(who, job)).toBe('completed');
    const product = await db().products.findFirstOrThrow({ where: { store_id: who.store_id, sku: `B-${tag}` } });
    const cost = async () => Number((await db().products.findUniqueOrThrow({ where: { id: product.id } })).cost_price);
    expect(await cost()).not.toBe(5);
    const items = await db().import_run_items.findMany({ where: { run_id: job.run_id, entity: 'inventory_adjustments' }, orderBy: { id: 'asc' } });
    expect(items).toHaveLength(2);
    const chosen: ImportRevertRequest = { scope: 'items', item_ids: [Number(items[0].id)] };
    // One item reads the costs of the columns it wrote, also what the others wrote on them, and of no more.
    await db().import_run_effects.create({
      data: {
        run_id: job.run_id, store_id: who.store_id, organization_id: who.organization_id, item_id: items[1].id,
        kind: 'cost_price_change', ref_table: 'products', ref_id: 2_000_000_000, value_before: 1, value_after: 1, compensated_by_ref_id: 1,
      },
    });
    const probe = await PosteriorActivityProbe.open([{ ...items[0], id: Number(items[0].id) } as any], { tx: db(), now: new Date() });
    const read = async (list?: number[]) =>
      (await probe!.loadCostEffects(list?.map((i) => ({ id: Number(items[i].id) }) as any)))
        .filter((e) => e.ref_table === 'products')
        .map((e) => [e.item_id, e.ref_id]);
    const chain = items.map((i: any) => [Number(i.id), product.id]);
    expect(await read([0])).toEqual(chain);
    expect(await read([1])).toEqual([...chain, [Number(items[1].id), 2_000_000_000]]);
    expect(await read()).toEqual(await read([1]));
    expect(await read([])).toEqual([]);
    // A preview already has the effects of what is left: it answers the same as the database, also of what was undone.
    const sameAsRead = async () => {
      const run = (await store.loadRun(db(), who.store_id, job.run_id)) as any;
      const data = await inStore(who, () => engine.planData(db(), run));
      const live = [...data.live, ...data.unavailable];
      const shared = new PosteriorProbeShared();
      shared.know(live.map((i) => i.id), data.effects);
      const [known, fresh] = await Promise.all([shared, undefined].map((s) => PosteriorActivityProbe.open(live, { tx: db(), now: new Date(), shared: s })));
      let costs = 0;
      for (const list of [live, ...live.map((i) => [i])]) {
        expect(await known!.loadEffects(list)).toEqual(await fresh!.loadEffects(list));
        const expected = await fresh!.loadCostEffects(list);
        expect(await known!.loadCostEffects(list)).toEqual(expected);
        costs += expected.length;
      }
      return costs;
    };
    expect(await sameAsRead()).toBeGreaterThan(0);
    // One already undone: its costs are not among the live ones, and still count for the other.
    await db().import_run_items.update({ where: { id: items[0].id }, data: { revert_status: 'reverted' } });
    expect(await sameAsRead()).toBeGreaterThan(0);
    await db().import_run_items.update({ where: { id: items[0].id }, data: { revert_status: 'pending' } });
    expect((await preview(who, job, chosen)).preview).toMatchObject({
      to_revert: 2, blocked_total: 0, dragged: [{ target: 'inventory_adjustments', count: 1 }],
    });
    expect(await undo(who, job, chosen)).toBe('partially_reverted');
    expect((await itemsOf(job)).map((i) => [i.entity, i.revert_status])).toEqual([
      ['products', 'pending'], ['inventory_adjustments', 'reverted'], ['inventory_adjustments', 'reverted'],
    ]);
    expect(await cost()).toBe(5);
  });

  describe('a size added to a product that was already in the store (§5.3.1)', () => {
    async function added(who: SpecStore) {
      const tag = uid();
      const old = await db().products.create({
        data: { store_id: who.store_id, name: `Camiseta ${tag}`, slug: `camiseta-${tag}`, sku: `T-${tag}`, base_price: 100, cost_price: 5, state: 'active', track_inventory: true },
      });
      const job = await createRun(
        who,
        'products',
        [{ parent_sku: `T-${tag}`, sku: `T-${tag}-XL`, variant_size: 'XL', base_price: 13_000, cost_price: 4_100, stock_quantity: 6 }],
        'upsert',
      );
      realCosting();
      expect(await load(who, job)).toBe('completed');
      const size = await db().product_variants.findFirstOrThrow({ where: { sku: `T-${tag}-XL` } });
      expect(size.product_id).toBe(old.id);
      const stock = async () =>
        Number((await db().stock_levels.aggregate({ where: { product_variant_id: size.id }, _sum: { quantity_on_hand: true } }))._sum.quantity_on_hand ?? 0);
      expect(await stock()).toBe(6);
      const sizeItem = async () => (await itemsOf(job)).find((i) => i.entity === 'product_variants');
      return { job, old, size, stock, sizeItem };
    }
    const ZEROED = { revert_status: 'blocked', revert_reason: 'used_downstream', revert_message: 'imports.revert.products.variant_zeroed' };

    it('the undo leaves it in 0 and says «XL quedó en 0»', async () => {
      const who = await createStore('T');
      const { job, old, size, stock, sizeItem } = await added(who);
      expect((await preview(who, job)).preview).toMatchObject({
        to_revert: 1, blocked_total: 1, blocked: [expect.objectContaining({ revert_reason: 'used_downstream' })],
      });
      expect(await undo(who, job)).toBe('partially_reverted');
      expect(await stock()).toBe(0);
      expect(await db().product_variants.count({ where: { id: size.id } })).toBe(1);
      expect(await db().products.findUnique({ where: { id: old.id } })).toMatchObject({ state: 'active' });
      expect(await sizeItem()).toMatchObject(ZEROED);
      const zeroed = { label: `${old.name} · XL`, message: 'XL quedó en 0; elimínala desde el producto si ya no la necesitas' };
      expect((await preview(who, job)).preview.blocked_records).toEqual([expect.objectContaining(zeroed)]);
      // The compensating adjustment, which its screen opens.
      const view = await inStore(who, () => service.latest(job.public_id));
      const out = await db().inventory_adjustments.findFirstOrThrow({ where: { product_variant_id: size.id }, orderBy: { id: 'desc' } });
      expect(view?.documents).toContainEqual({ kind: 'adjustment', total: 1, first: [{ id: out.id, number: null }] });
      // Trying again neither moves stock nor loses the text.
      await undo(who, job, { scope: 'all', retry: 'blocked' });
      expect(await stock()).toBe(0);
      expect(await sizeItem()).toMatchObject(ZEROED);
    });

    it('the product and its other sizes in the same file go back to their data; only the new size stays, in 0 (u6-qa2 P3)', async () => {
      const who = await createStore('P');
      const tag = uid();
      const sku = `T-${tag}`;
      const old = await db().products.create({
        data: { store_id: who.store_id, name: 'Camiseta', slug: `camiseta-${tag}`, sku, base_price: 30_000, cost_price: 4_100, state: 'active', track_inventory: true },
      });
      const small = await db().product_variants.create({ data: { product_id: old.id, sku: `${sku}-S`, name: 'Camiseta S', attributes: { Talla: 'S' }, price_override: 30_000 } });
      const job = await createRun(
        who,
        'products',
        [
          { sku, name: 'Camiseta', base_price: 33_000 },
          { parent_sku: sku, sku: `${sku}-S`, name: 'Camiseta S', variant_size: 'S', base_price: 33_000 },
          { parent_sku: sku, sku: `${sku}-XL`, name: 'Camiseta XL', variant_size: 'XL', base_price: 33_000, cost_price: 4_100, stock_quantity: 7 },
        ],
        'upsert',
      );
      realCosting();
      expect(await load(who, job)).toBe('completed');
      const prices = async () => [
        Number((await db().products.findUniqueOrThrow({ where: { id: old.id } })).base_price),
        Number((await db().product_variants.findUniqueOrThrow({ where: { id: small.id } })).price_override),
      ];
      expect(await prices()).toEqual([33_000, 33_000]);
      const { blocked_total, blocked } = (await preview(who, job)).preview;
      expect({ blocked_total, blocked: blocked.map((b) => [b.locator, b.label, b.revert_reason]) }).toEqual({
        blocked_total: 1, blocked: [[expect.any(String), expect.stringContaining('XL'), 'used_downstream']],
      });
      expect(await undo(who, job)).toBe('partially_reverted');
      expect(await prices()).toEqual([30_000, 30_000]);
      const size = await db().product_variants.findFirstOrThrow({ where: { sku: `${sku}-XL` } });
      const stock = await db().stock_levels.aggregate({ where: { product_variant_id: size.id }, _sum: { quantity_on_hand: true } });
      expect(Number(stock._sum.quantity_on_hand)).toBe(0);
      const held = (await itemsOf(job)).filter((i) => i.revert_status !== 'reverted');
      expect(held).toEqual([expect.objectContaining({ entity: 'product_variants', entity_id: size.id, ...ZEROED })]);
      // What the plan reads, without `before`/`after`: only a product whose state the file left alone lets go of its new size.
      const kept = async () => {
        const run = (await store.loadRun(db(), who.store_id, job.run_id)) as any;
        const item = ((await store.allItems(db(), run)) as any[]).find((i) => i.entity === 'products');
        return [item.before, item.after, item.state_kept];
      };
      expect(await kept()).toEqual([null, null, true]);
      await db().import_run_items.updateMany({
        where: { run_id: job.run_id, entity: 'products' },
        data: { before: { state: 'archived' }, after: { state: 'active' } },
      });
      expect(await kept()).toEqual([null, null, false]);
    });

    it('sold afterwards: neither its stock nor the size are touched', async () => {
      const who = await createStore('V');
      const { job, old, size, stock, sizeItem } = await added(who);
      const { id: location } = await db().inventory_locations.findFirstOrThrow({ where: { store_id: who.store_id, is_default: true } });
      await db().stock_levels.updateMany({ where: { product_variant_id: size.id }, data: { quantity_on_hand: 5, quantity_available: 5 } });
      await db().inventory_movements.create({
        data: {
          organization_id: who.organization_id, product_id: old.id, product_variant_id: size.id, from_location_id: location,
          quantity: 1, movement_type: 'sale', created_at: new Date(Date.now() + 1000),
        },
      });
      await undo(who, job);
      expect(await stock()).toBe(5);
      expect(await sizeItem()).toMatchObject({ ...ZEROED, revert_message: 'imports.revert.products.variant_used' });
      expect((await itemsOf(job)).find((i) => i.entity === 'inventory_adjustments')).toMatchObject({ revert_reason: 'stock_moved_after' });
    });
  });

  it('a store that asks for approval: requested, approved and tried again, the stock goes out once (SP21)', async () => {
    const who = await createStore('G');
    const tag = uid();
    const product = await db().products.create({
      data: { store_id: who.store_id, name: `Base ${tag}`, slug: `base-${tag}`, sku: `G-${tag}`, base_price: 100, cost_price: 5, state: 'active', track_inventory: true },
    });
    // A count of what the store already sells: initial stock only enters what the import creates (u6-22).
    const { id: location_id } = await db().inventory_locations.findFirstOrThrow({ where: { store_id: who.store_id, is_default: true } });
    await db().stock_levels.create({ data: { product_id: product.id, location_id, quantity_on_hand: 0, quantity_available: 0 } });
    const job = await createRun(who, 'inventory_adjustments', [{ sku: `G-${tag}`, quantity: 10 }], 'stock_count');
    realCosting();
    expect(await load(who, job)).toBe('completed');
    const stock = async () => {
      const levels = await db().stock_levels.findMany({ where: { product_id: product.id } });
      return levels.reduce((sum: number, l: any) => sum + Number(l.quantity_on_hand), 0);
    };
    expect(await stock()).toBe(10);

    await govern(who, tag);

    expect((await preview(who, job)).preview).toMatchObject({ to_revert: 0, blocked_total: 1, approval: { required: 1, requested: 0 } });
    expect(await undo(who, job)).toBe('completed');
    expect((await itemsOf(job)).map((i) => i.revert_reason)).toEqual(['approval_required']);
    expect(await inStore(who, () => service.requestApproval(job.public_id))).toMatchObject({ required: 1, pending: 1 });
    // Asked, not approved yet: still nothing goes out.
    expect(await undo(who, job, { scope: 'all', retry: 'blocked' })).toBe('completed');
    expect(await stock()).toBe(10);

    const gates = () => db().workflow_approval_gates.findMany({ where: { store_id: who.store_id } });
    expect(await gates()).toHaveLength(1);
    await db().workflow_approval_gates.updateMany({ where: { store_id: who.store_id }, data: { status: 'approved' } });
    expect((await preview(who, job, { scope: 'all', retry: 'blocked' })).preview).toMatchObject({ to_revert: 1, blocked_total: 0 });
    expect(await undo(who, job, { scope: 'all', retry: 'blocked' })).toBe('reverted');
    expect(await stock()).toBe(0);
    expect(await db().inventory_adjustments.count({ where: { product_id: product.id } })).toBe(2);
    expect((await gates()).map((g: any) => [g.status, g.consumed_at !== null])).toEqual([['approved', true]]);
    expect((await failure(undo(who, job))).getStatus()).toBe(409);
  });

  it('a rejected approval: who, why and the name of the product, for whoever looks; it does not wait any more (u5-22)', async () => {
    const who = await createStore('K');
    const tag = uid();
    const product = await db().products.create({
      data: { store_id: who.store_id, name: `Gorra ${tag}`, slug: `gorra-${tag}`, sku: `K-${tag}`, base_price: 100, cost_price: 5, state: 'active', track_inventory: true },
    });
    const { id: location_id } = await db().inventory_locations.findFirstOrThrow({ where: { store_id: who.store_id, is_default: true } });
    await db().stock_levels.create({ data: { product_id: product.id, location_id, quantity_on_hand: 0, quantity_available: 0 } });
    const job = await createRun(who, 'inventory_adjustments', [{ sku: `K-${tag}`, quantity: 10 }], 'stock_count');
    realCosting();
    expect(await load(who, job)).toBe('completed');
    await govern(who, tag);
    await inStore(who, () => service.requestApproval(job.public_id));
    await undo(who, job);
    const latest = (as: SpecStore = who) => inStore(as, () => service.latest(job.public_id));
    expect((await latest())?.so_far).toEqual([expect.objectContaining({ approval: 1, blocked: 0 })]);

    // Somebody of the store says no.
    const gate = await db().workflow_approval_gates.findFirstOrThrow({ where: { store_id: who.store_id } });
    const version = await db().workflow_versions.findFirstOrThrow({ where: { store_id: who.store_id } });
    const boss = await db().users.create({
      data: { organization_id: who.organization_id, username: `marta-${tag}`, email: `marta-${tag}@harness.test`.toLowerCase(), first_name: 'Marta', last_name: 'Ruiz', password: 'not-a-real-hash' },
    });
    const tenant = { store_id: who.store_id, organization_id: who.organization_id };
    const instance = await db().workflow_instances.create({
      data: { ...tenant, definition_id: gate.definition_id, version_id: version.id, reference: `F-${tag}`.slice(0, 30), title: 'Ajuste', status: 'completed', current_stage_key: 'fin', stage_entered_at: new Date(), started_by_type: 'system' },
    });
    const event = (seq: number, type: string, actor: object, payload: object) =>
      db().workflow_instance_events.create({ data: { store_id: who.store_id, instance_id: instance.id, seq, type, ...actor, payload } });
    await event(1, 'task_completed', { actor_type: 'user', actor_id: who.user_id }, { outcome: 'approve', comment: 'Por mí, sí' });
    await event(2, 'task_completed', { actor_type: 'user', actor_id: boss.id }, { outcome: 'reject', comment: 'El conteo ya se cerró' });
    await event(3, 'stage_entered', { actor_type: 'system' }, {});
    await db().workflow_approval_gates.update({ where: { id: gate.id }, data: { status: 'rejected', reason: 'El conteo ya se cerró', instance_id: instance.id } });

    const seen = (await preview(who, job)).preview;
    expect(seen.approval).toMatchObject({ required: 1, rejected: 1, rejections: [{ by: 'Marta Ruiz', reason: 'El conteo ya se cerró', count: 1 }] });
    expect(seen.blocked_records).toEqual([
      expect.objectContaining({ label: `Gorra ${tag}`, message: 'Rechazada por Marta Ruiz: El conteo ya se cerró' }),
    ]);
    expect(seen.records).toEqual([expect.objectContaining({ approval: 0, blocked: 1 })]);
    // Another person of the store did not ask for it, sees the same, and could still ask on their own.
    const colleague = { ...who, user_id: boss.id };
    expect((await latest(colleague))?.so_far).toEqual([expect.objectContaining({ approval: 0, blocked: 1 })]);
    const theirs = (await preview(colleague, job)).preview;
    expect(theirs.blocked_records).toEqual(seen.blocked_records);
    expect(theirs.records).toEqual(seen.records);
    expect(theirs.approval).toEqual({
      required: 1, requested: 0, approved: 0, rejected: 0, pending: 0, unrequested: 1, rejections: seen.approval?.rejections,
    });
    // Closed by an automatic step after somebody said yes: that person is not who rejected it, nor is their comment the reason.
    const said = async (...answers: object[]) => {
      await db().workflow_instance_events.deleteMany({ where: { instance_id: instance.id } });
      for (const [k, payload] of answers.entries()) await event(k + 1, 'task_completed', { actor_type: 'user', actor_id: boss.id }, payload);
      await event(answers.length + 1, 'transitioned', { actor_type: 'system' }, { outcome: 'rejected' });
      return (await preview(who, job)).preview.approval?.rejections;
    };
    await db().workflow_approval_gates.update({ where: { id: gate.id }, data: { reason: null } });
    expect(await said({ outcome: 'approve', comment: 'Por mí, sí' })).toEqual([{ by: null, reason: null, count: 1 }]);
    expect(await said({ outcome: 'reject', comment: 'No' }, { outcome: 'submit' })).toEqual([{ by: null, reason: null, count: 1 }]);
    expect(await said({ outcome: 'approve' }, { outcome: 'reject', comment: 'El conteo ya se cerró' })).toEqual([
      { by: 'Marta Ruiz', reason: 'El conteo ya se cerró', count: 1 },
    ]);
    await db().workflow_approval_gates.update({ where: { id: gate.id }, data: { reason: 'El conteo ya se cerró' } });

    // Sold since, with the window still open: it does not go back to waiting, for either of them.
    await db().stock_levels.updateMany({ where: { product_id: product.id }, data: { quantity_on_hand: 4 } });
    const rejected = [[`Gorra ${tag}`, 'Rechazada por Marta Ruiz: El conteo ya se cerró']];
    for (const as of [who, colleague]) {
      expect((await latest(as))?.so_far).toEqual([expect.objectContaining({ approval: 0, blocked: 1 })]);
      expect(await reasonsInFile(as, job)).toEqual(rejected);
    }
    // Eight days later the file still says who and why.
    await db().import_runs.update({ where: { id: job.run_id }, data: { undo_until: new Date(Date.now() - HOUR) } });
    expect(await reasonsInFile(who, job)).toEqual(rejected);
    expect((await latest())?.so_far).toEqual([expect.objectContaining({ approval: 0, blocked: 1 })]);
    expect((await failure(latest(b))).getStatus()).toBe(404);
  });

  it('one person undoes and another asks for the approval: the rejection is found, and a new request reopens the wait', async () => {
    const who = await createStore('L');
    const tag = uid();
    const rows = products(tag);
    const job = await createRun(who, 'products', rows);
    realCosting();
    expect(await load(who, job)).toBe('completed');
    await govern(who, tag);
    await undo(who, job);
    const other = await db().users.create({
      data: { organization_id: who.organization_id, username: `luis-${tag}`, email: `luis-${tag}@harness.test`.toLowerCase(), first_name: 'Luis', last_name: 'Mora', password: 'not-a-real-hash' },
    });
    const colleague = { ...who, user_id: other.id };
    await inStore(colleague, () => service.requestApproval(job.public_id));
    const gates = await db().workflow_approval_gates.findMany({ where: { store_id: who.store_id }, orderBy: { id: 'asc' } });
    // Two products and a size; one of the three is rejected.
    expect(gates).toHaveLength(3);
    const states = async () => (await inStore(who, () => service.latest(job.public_id)))?.so_far?.find((r) => r.target === 'products');
    expect(await states()).toMatchObject({ approval: 3, blocked: 0 });
    await db().workflow_approval_gates.update({ where: { id: gates[0].id }, data: { status: 'rejected', reason: 'No se toca' } });
    expect(await states()).toMatchObject({ approval: 2, blocked: 1 });
    expect((await reasonsInFile(who, job)).filter(([, reason]) => reason === 'La aprobación fue rechazada: No se toca')).toHaveLength(1);
    expect((await preview(who, job)).preview.records).toEqual(expect.arrayContaining([expect.objectContaining({ target: 'products', approval: 2, blocked: 1 })]));

    // The one who undid asks too: theirs is open, so it waits again.
    await inStore(who, () => service.requestApproval(job.public_id));
    expect(await states()).toMatchObject({ approval: 3, blocked: 0 });
  });

  it('a preview, «Listo» and the approvals of a large import are read together: as many reads for 30 products as for 3 (u5-22)', async () => {
    const who = await createStore('N');
    realCosting();
    const many = (n: number): Data[] => {
      const tag = uid();
      return Array.from({ length: n }, (_, k) => ({ name: `Taza ${tag} ${k}`, sku: `T-${tag}-${k}`, base_price: 100, cost_price: 40, stock_quantity: 5 }));
    };
    const jobs: ImportApplyJobData[] = [];
    for (const n of [3, 30]) {
      jobs.push(await createRun(who, 'products', many(n)));
      expect(await load(who, jobs[jobs.length - 1])).toBe('completed');
    }
    await govern(who, uid());
    /** Reads of `fn` over the unscoped client. */
    const readsOf = async (fn: (client: any) => Promise<unknown>): Promise<number> => {
      let reads = 0;
      const counted = (target: any): any =>
        new Proxy(target, {
          get: (from, key) => {
            const value = from[key];
            if (typeof value === 'function') {
              return (...args: unknown[]) => {
                reads += 1;
                return value.apply(from, args);
              };
            }
            return value && typeof value === 'object' && typeof key === 'string' && !/^[$_]/.test(key) ? counted(value) : value;
          },
        });
      await fn(counted(db()));
      return reads;
    };
    const seen: number[] = [];
    const listo: number[] = [];
    const asked: number[] = [];
    for (const job of jobs) {
      const whole = (await store.loadRun(db(), who.store_id, job.run_id)) as any;
      seen.push(await inStore(who, () => readsOf(async (client) => {
        const data = await engine.planData(client, whole);
        const { scope } = engine.plan(data, { scope: 'all' });
        const base = { revert_public_id: randomUUID(), now: new Date(), kept_item_ids: [], shared: new PosteriorProbeShared() };
        await engine.probe(whole, scope, base, true, client);
      })));
      await undo(who, job);
      await inStore(who, () => service.requestApproval(job.public_id));
      const ids = (await db().import_run_items.findMany({ where: { run_id: job.run_id, entity: 'inventory_adjustments' }, select: { id: true } })).map((i: any) => Number(i.id));
      const gate = await db().workflow_approval_gates.findFirstOrThrow({ where: { store_id: who.store_id, status: 'pending' }, orderBy: { id: 'desc' } });
      await db().workflow_approval_gates.update({ where: { id: gate.id }, data: { status: 'rejected', reason: 'No' } });
      const run = (await store.loadRun(db(), who.store_id, job.run_id)) as any;
      const items = ids.map((id: number) => ({ id, target: 'inventory_adjustments' as const }));
      listo.push(await inStore(who, () => readsOf((client) => engine.outcome(client, run))));
      asked.push(await inStore(who, () => readsOf(async (client) => {
        expect((await engine.approvals(client, run, items)).counts).toMatchObject({ requested: ids.length, rejected: 1 });
      })));
    }
    expect(seen[1]).toBe(seen[0]);
    expect(listo[1]).toBe(listo[0]);
    expect(asked[1]).toBe(asked[0]);
  });

  it('two adjustments of one product and warehouse: one round of approvals is enough to undo both', async () => {
    const who = await createStore('H');
    const tag = uid();
    const product = await db().products.create({
      data: { store_id: who.store_id, name: `Doble ${tag}`, slug: `doble-${tag}`, sku: `D-${tag}`, base_price: 100, cost_price: 5, state: 'active', track_inventory: true },
    });
    const { id: location_id } = await db().inventory_locations.findFirstOrThrow({ where: { store_id: who.store_id, is_default: true } });
    await db().stock_levels.create({ data: { product_id: product.id, location_id, quantity_on_hand: 0, quantity_available: 0 } });
    // Two sheets: inside one, the repeated SKU is rejected.
    const job = await createRun(who, 'inventory_adjustments', [{ sku: `D-${tag}`, quantity: 15 }], 'stock_count', [{ sku: `D-${tag}`, quantity: 10 }], 'inventory_adjustments');
    realCosting();
    expect(await load(who, job)).toBe('completed');
    const stock = async () => Number((await db().stock_levels.findFirstOrThrow({ where: { product_id: product.id } })).quantity_on_hand);
    expect([await stock(), (await itemsOf(job)).length]).toEqual([15, 2]);
    await govern(who, tag);

    expect((await preview(who, job)).preview).toMatchObject({ to_revert: 0, blocked_total: 2, approval: { required: 2, requested: 0 } });
    await inStore(who, () => service.requestApproval(job.public_id));
    const gates = () => db().workflow_approval_gates.findMany({ where: { store_id: who.store_id }, orderBy: { id: 'asc' } });
    expect(await gates()).toHaveLength(2);
    // Only one is approved: the preview says it without asking again.
    await db().workflow_approval_gates.update({ where: { id: (await gates())[0].id }, data: { status: 'approved' } });
    expect((await preview(who, job)).preview.approval).toMatchObject({ requested: 2, approved: 1, pending: 1 });
    await db().workflow_approval_gates.updateMany({ where: { store_id: who.store_id }, data: { status: 'approved' } });
    expect((await preview(who, job)).preview).toMatchObject({ to_revert: 2, blocked_total: 0 });
    expect(await undo(who, job)).toBe('reverted');
    expect(await stock()).toBe(0);
    expect(await gates()).toHaveLength(2);
  });

  describe('members: a new one, and two who already were customers (§9.5)', () => {
    async function roster() {
      const [ana, beto, caro] = customers(uid());
      expect(await load(a, await createRun(a, 'customers', [beto, caro]))).toBe('completed');
      const [monthly, yearly] = [`Mensual ${uid()}`, `Anual ${uid()}`];
      const member = (row: Data, plan_name: string): Data => ({
        full_name: `${row.first_name} ${row.last_name}`,
        document_type: row.document_type,
        document_number: row.document_number,
        email: row.email,
        plan_name,
        price: '80000',
      });
      const job = await createRun(a, 'memberships', [member(ana, monthly), member(beto, monthly), member(caro, yearly)]);
      expect(await load(a, job)).toBe('completed');
      const items = async (): Promise<any[]> => {
        const found = await db().import_run_items.findMany({ where: { run_id: job.run_id }, orderBy: { id: 'asc' } });
        const users = await db().users.findMany({ where: { email: { in: [ana, beto, caro].map((r) => r.email) } } });
        const plans = await db().membership_plans.findMany({ where: { name: { in: [monthly, yearly] } } });
        const members = await db().memberships.findMany({ where: { plan_id: { in: plans.map((p: any) => p.id) } } });
        const person = (id: number) => ['Ana', 'Beto', 'Caro'][[ana, beto, caro].findIndex((r) => r.email === users.find((u: any) => u.id === id)?.email)];
        return found.map((i: any) => ({
          id: Number(i.id),
          entity_id: i.entity_id,
          status: i.revert_status,
          name: i.entity === 'membership_plans'
            ? `plan ${plans.find((p: any) => p.id === i.entity_id)?.name === monthly ? 'mensual' : 'anual'}`
            : i.entity === 'memberships'
              ? `socio ${person(members.find((m: any) => m.id === i.entity_id)?.customer_id)}`
              : `cliente ${person(i.entity_id)}`,
        }));
      };
      const pick = async (name: string) => (await items()).find((i) => i.name === name);
      const undone = async () => (await items()).filter((i) => i.status === 'reverted').map((i) => i.name).sort();
      expect((await items()).map((i) => i.name).sort()).toEqual(
        ['cliente Ana', 'plan anual', 'plan mensual', 'socio Ana', 'socio Beto', 'socio Caro'],
      );
      return { job, items, pick, undone };
    }

    it('undoing the row of one leaves the others and their plan', async () => {
      const { job, pick, undone } = await roster();
      const request: ImportRevertRequest = { scope: 'items', item_ids: [(await pick('socio Ana')).id] };
      expect((await preview(a, job, request)).preview).toMatchObject({ to_revert: 2, blocked_total: 0, dragged: [] });
      expect(await undo(a, job, request)).toBe('partially_reverted');
      expect(await undone()).toEqual(['cliente Ana', 'socio Ana']);
    });

    it('undoing one plan takes its members only', async () => {
      const { job, pick, undone } = await roster();
      await undo(a, job, { scope: 'items', item_ids: [(await pick('plan anual')).id] });
      expect(await undone()).toEqual(['plan anual', 'socio Caro']);
    });

    it('a membership edited afterwards keeps its plan, not the other plan nor the other customer', async () => {
      const { job, items, pick, undone } = await roster();
      await db().memberships.update({ where: { id: (await pick('socio Beto')).entity_id }, data: { notes: 'Editada a mano' } });
      expect((await preview(a, job)).preview).toMatchObject({ to_revert: 4, blocked_total: 2 });
      expect(await undo(a, job)).toBe('partially_reverted');
      expect(await undone()).toEqual(['cliente Ana', 'plan anual', 'socio Ana', 'socio Caro']);
      expect((await items()).filter((i) => i.status === 'blocked').map((i) => i.name).sort()).toEqual(['plan mensual', 'socio Beto']);
    });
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

  it('«Continuar» after an undo that stopped: the bar of the load is not hidden by the failed one of the undo', async () => {
    const job = await createRun(a, 'suppliers', suppliers(uid()));
    const bar = (stage: string, status: string) => ({ stage, phase: stage, status, unit: 'rows', done: 0, total: 3 }) as any;
    await db().import_runs.update({ where: { id: job.run_id }, data: { status: 'applying' } });
    const saved = await new ImportApplyRepository().saveProgress(
      db(), a.store_id, job.run_id, 'applying', [bar('reading', 'done'), bar('revert', 'failed')], bar('apply', 'running'),
    );
    expect(saved.map((s) => s.stage)).toEqual(['reading', 'apply']);
    expect((await runOf(job)).stage_progress).toEqual(saved);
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

  /**
   * Como dueño de una tienda, quiero que «Deshacer» termine aunque otra tienda
   * esté cargando su contabilidad, sin que un producto quede a medias.
   */
  it('a transaction that expired (P2028), before or after its commit, is repeated and each product goes out once (u5-37, u5-38)', async () => {
    const tag = uid();
    const rows: Data[] = [1, 2].map((n) => ({ name: `Producto ${tag} ${n}`, sku: `P-${tag}-${n}`, base_price: 10_000, cost_price: 4_000, stock_quantity: 5 }));
    const job = await createRun(a, 'products', rows);
    expect(await load(a, job)).toBe('completed');
    const expired = () => Object.assign(new Error('Transaction already closed: a query cannot be executed on an expired transaction.'), { code: 'P2028' });
    const tx = (engine as any).tx as PrismaImportRevertTransactions;
    const serializable = tx.serializable.bind(tx);
    let calls = 0;
    jest.spyOn(tx, 'serializable').mockImplementation(async (fn: any, options: any) => {
      calls += 1;
      const call = calls;
      const out = await serializable(async (client: any) => {
        const done = await fn(client);
        // Everything of the product is written when the time ends.
        if (call === 1) throw expired();
        return done;
      }, options);
      // The answer of a commit that did happen is lost.
      if (call === 2) throw expired();
      return out;
    });
    expect(await undo(a, job)).toBe('reverted');
    expect(calls).toBe(3);
    const items = await itemsOf(job);
    expect(items.map((i) => i.revert_status)).toEqual(items.map(() => 'reverted'));
    expect(await shown(a, 'products', rows)).toBe(0);
    const saved = await db().products.findMany({ where: { store_id: a.store_id, sku: { in: rows.map((r) => r.sku) } }, include: { stock_levels: true } });
    expect(saved.map((p: any) => p.stock_levels.reduce((n: number, s: any) => n + Number(s.quantity_on_hand), 0))).toEqual([0, 0]);
    // The stock in and the stock out of each one, once.
    expect(await db().inventory_adjustments.count({ where: { product_id: { in: saved.map((p: any) => p.id) } } })).toBe(4);
  });

  /**
   * Como dueño de una tienda que cargó miles de productos, quiero que «Deshacer»
   * los quite de a varios, para que termine a tiempo y deje lo mismo que uno por uno.
   */
  it('several products in one transaction leave the same as one by one, also when one of them fails or was sold (u5-38)', async () => {
    const products = registry.require('products') as unknown as ImportRevertHandler;
    const revert = products.revert.bind(products);
    const run = async (together: boolean, sold: boolean, fails: boolean) => {
      const who = await createStore(together ? 'juntos' : 'uno');
      const tag = uid();
      const rows: Data[] = Array.from({ length: 12 }, (_, i) => ({ name: `Producto ${tag} ${i}`, sku: `T-${tag}-${i}`, base_price: 10_000, cost_price: 4_000 + i, stock_quantity: 5 }));
      const job = await createRun(who, 'products', rows);
      expect(await load(who, job)).toBe('completed');
      const saved = async () => {
        const found = await db().products.findMany({ where: { store_id: who.store_id }, include: { stock_levels: true } });
        return rows.map((row) => found.find((p: any) => p.sku === row.sku));
      };
      const before = await saved();
      const ids = before.map((p) => p.id);
      const adjustments = async () =>
        (await db().inventory_adjustments.findMany({ where: { product_id: { in: ids } }, orderBy: { id: 'asc' } })) as { id: number; product_id: number; quantity_change: number }[];
      const entriesOf = async (states?: string[]) =>
        (await db().accounting_entries.findMany({ where: { store_id: who.store_id, ...(states ? { status: { in: states } } : {}) }, orderBy: { id: 'asc' } })) as any[];
      for (let i = 0; i < 100 && (await entriesOf(['posted'])).length < rows.length; i += 1) await new Promise((r) => setTimeout(r, 100));
      const loaded = await adjustments();
      // Somebody sold one of the third product.
      if (sold) {
        await db().inventory_movements.create({
          data: { organization_id: who.organization_id, product_id: ids[2], from_location_id: before[2].stock_levels[0].location_id, quantity: 1, movement_type: 'sale', user_id: who.user_id },
        });
      }
      const spies = [
        ...(together ? [] : [jest.spyOn(engine, 'revertTogether').mockResolvedValue(null)]),
        jest.spyOn(products, 'revert').mockImplementation(async (items, effects, ctx) => {
          if (fails && items.some((i) => i.entity_id === ids[7])) throw new Error('boom');
          return revert(items, effects, ctx);
        }),
      ];
      const transactions = (engine as any).tx as PrismaImportRevertTransactions;
      const inTx = transactions.serializable.bind(transactions);
      let headers = 0;
      const serializable = jest.spyOn(transactions, 'serializable').mockImplementation((body, options) =>
        inTx((tx) => {
          const counted = new Proxy(tx, {
            get: (target, key) => {
              const value: unknown = Reflect.get(target, key, target);
              if (typeof value !== 'function') return value;
              return (...args: unknown[]): unknown => {
                if (key === '$queryRaw' && (args[0] as { strings?: string[] }).strings?.join('').includes('r."split_group_id"::text AS split_group_id')) headers += 1;
                return (value as (...a: unknown[]) => unknown).apply(target, args);
              };
            },
          });
          return body(counted);
        }, options),
      );
      const status = await undo(who, job);
      const calls = serializable.mock.calls.length;
      [...spies, serializable].forEach((spy) => spy.mockRestore());
      const entries = await entriesOf();
      return {
        calls,
        headers,
        left: {
          status,
          items: (await itemsOf(job)).map((i) => [i.entity, i.entity === 'products' ? ids.indexOf(i.entity_id) : null, i.revert_status, i.revert_reason, i.revert_message]),
          products: (await saved()).map((p) => [p.state, Number(p.stock_quantity), String(p.cost_price), p.stock_levels.map((l: any) => [Number(l.quantity_on_hand), String(l.cost_per_unit)])]),
          adjustments: (await adjustments()).slice(loaded.length).map((x) => [ids.indexOf(x.product_id), x.quantity_change]).sort(([x], [y]) => x - y),
          entries: entries.map((e) => [e.source_type, e.status, String(e.total_debit), String(e.total_credit)]).sort(),
          numbers: new Set(entries.map((e) => e.entry_number)).size === entries.length,
        },
      };
    };
    const clean = await run(true, false, false);
    // Five records at most in each one: two products with their stock (u6-12).
    expect(clean.calls).toBe(6);
    // The run is read once in each one, not once per handler and per record.
    expect(clean.headers).toBe(6);
    expect(clean.left.status).toBe('reverted');
    expect(clean.left.adjustments).toHaveLength(12);
    expect(clean.left).toEqual((await run(false, false, false)).left);

    const mixed = await run(true, true, true);
    expect(mixed.left.items.filter(([, , status]) => status !== 'reverted').map(([entity, n, status]) => [entity, n, status])).toEqual(
      expect.arrayContaining([['products', 2, 'blocked'], ['products', 7, 'failed']]),
    );
    expect(mixed.left.adjustments).toHaveLength(10);
    expect(mixed.left).toEqual((await run(false, true, true)).left);
  });

  it('a P2028 that repeats leaves the item failed, asking to try again, and nothing half undone', async () => {
    const rows = suppliers(uid()).slice(0, 1);
    const job = await createRun(a, 'suppliers', rows);
    expect(await load(a, job)).toBe('completed');
    const tx = (engine as any).tx as PrismaImportRevertTransactions;
    const spy = jest.spyOn(tx, 'serializable').mockRejectedValue(Object.assign(new Error('expired'), { code: 'P2028' }));
    jest.spyOn((engine as any).clock, 'sleep').mockResolvedValue(undefined);
    await undo(a, job);
    expect(spy).toHaveBeenCalledTimes(4);
    expect(await itemsOf(job)).toEqual([expect.objectContaining({ revert_status: 'failed', revert_message: 'imports.revert.failed.retries_exhausted' })]);
    expect(await shown(a, 'suppliers', rows)).toBe(1);
  });

  it('an opening balance is one record with its whole entry: its undo has the time of an accounting table (u5-37)', () => {
    const unit = (target: ImportTargetKey) => ({ kind: 'item' as const, items: [{ target }] as never });
    expect(importRevertTxOptions(unit('opening_balances'))).toEqual(IMPORT_LIMITS.tx.accountingTable);
    expect(importRevertTxOptions(unit('products'))).toEqual(IMPORT_LIMITS.tx.revertItem);
  });

  it('the query after a conflict somebody caught is recognised as retryable (25P02 in a model query)', async () => {
    const { store_id } = a;
    const seen = await failure(
      new PrismaImportRevertTransactions(prisma).serializable(async (tx) => {
        await tx.$executeRawUnsafe('SELECT 1/0').catch(() => undefined);
        await tx.products.findFirst({ where: { store_id } });
      }, { timeout: 5_000, maxWait: 5_000 }),
    );
    expect(isRevertSerializationFailure(seen)).toBe(true);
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

    it('each adapter says what its records use, and never reads another store (§9.5)', async () => {
      await withTwoStores(async (h) => {
        const { store_id } = h.a;
        const run = await h.createRun(h.a);
        const add = async (table: string, values: Record<string, any>) => (await h.insert(table, values)) as number;
        const dish = await add('products', { store_id, name: 'Plato' });
        const cheese = await add('products', { store_id, name: 'Queso' });
        const size = await add('product_variants', { product_id: dish, sku: `S-${uid()}` });
        const tier = await add('price_tiers', { store_id, name: 'Mayorista' });
        const recipe = await add('recipes', { store_id, product_id: dish, product_variant_id: size });
        await add('recipe_items', { recipe_id: recipe, component_product_id: cheese, quantity: 1 });
        const menu = await add('menus', { store_id, name: 'Carta' });
        const section = await add('menu_sections', { store_id, menu_id: menu, name: 'Entradas' });
        const plan = await add('membership_plans', { store_id, code: `P-${uid()}`, name: 'Mensual' });
        const station = await add('service_stations', { store_id, name: 'Silla 1' });
        await h.insert('service_station_services', { store_id, station_id: station, product_id: dish });
        const records: [ImportTargetKey, number, [string, number][]][] = [
          ['price_tier_overrides', await add('product_price_tier_overrides', { product_id: dish, variant_id: size, price_tier_id: tier }), [['products', dish], ['product_variants', size]]],
          ['price_tier_overrides', await add('product_price_tier_overrides', { product_id: cheese, price_tier_id: tier }), [['products', cheese]]],
          ['recipes', recipe, [['products', dish], ['products', cheese], ['product_variants', size]]],
          ['menu_items', await add('menu_section_items', { menu_section_id: section, product_id: dish }), [['products', dish]]],
          ['memberships', await add('memberships', { store_id, customer_id: h.a.user_id, plan_id: plan }), [['customers', h.a.user_id], ['membership_plans', plan]]],
          ['services', dish, [['service_stations', station]]],
          ['services', cheese, [['service_stations', 0]]],
        ];
        // Most of them live in modules out of this graph: the declaration only needs the key.
        // Memberships are registered behind a wrapper: asked as the engine does.
        const adapters: Partial<Record<ImportTargetKey, any>> = {
          price_tier_overrides: PriceTierOverridesImportTarget.prototype,
          recipes: RecipesImportTargetAdapter.prototype,
          menu_items: MenuItemsImportTargetAdapter.prototype,
          memberships: engine.handler('memberships'),
          services: ServicesImportTargetAdapter.prototype,
        };
        const none: Partial<Record<ImportTargetKey, [string, number][]>> = {
          memberships: [['customers', 0], ['membership_plans', 0]],
          services: [['service_stations', 0]],
        };
        const text = (list: [string, number][]) => list.map(([entity, id]) => `${entity}:${id}`).sort();
        for (const [target, entity_id, uses] of records) {
          const id = await item(h, run, { entity: target, entity_id });
          const row = (await store.liveItems(h.tx, await rowOf(h, run), { ids: [id] }))[0];
          const read = async (items: unknown[]) =>
            text(
              (await adapters[target].revertReferences.call(target === 'memberships' ? adapters[target] : { key: target }, items, { tx: h.tx })).map((r: any) => [r.entity, r.entity_id]),
            );
          expect([target, await read([row])]).toEqual([target, text(uses)]);
          expect([target, await read([{ ...row, store_id: h.b.store_id }])]).toEqual([target, text(none[target] ?? [['products', 0]])]);
        }
      });
    });

    it('a variant points to its product; what an earlier undo blocked goes back to pending, what this one decided does not', async () => {
      await withTwoStores(async (h) => {
        const run = await h.createRun(h.a);
        const product = (await h.insert('products', { store_id: h.a.store_id, name: 'Camisa' })) as number;
        const variant = (await h.insert('product_variants', { product_id: product, sku: `V-${uid()}` })) as number;
        const undoOf = () =>
          h.insert('import_reverts', { run_id: run.id, store_id: run.store_id, organization_id: run.organization_id, user_id: h.a.user_id, scope: 'all' }) as Promise<number>;
        const [earlier, current] = [await undoOf(), await undoOf()];
        const held = { revert_status: 'blocked', revert_reason: 'used_downstream', revert_message: 'imports.revert.blocked.used_downstream' };
        const ids = [
          await item(h, run, { entity: 'product_variants', entity_id: variant, ...held, revert_id: earlier }),
          await item(h, run, { entity_id: 1, ...held, revert_id: current }),
          await item(h, run, { entity_id: 2, revert_status: 'reverted', reverted_at: new Date(), revert_id: earlier }),
        ];
        const row = await rowOf(h, run);
        const [first] = await store.liveItems(h.tx, row, { ids: [ids[0]] });
        expect(await store.references(h.tx, row, [first])).toEqual([{ item_id: ids[0], entity: 'products', entity_id: product }]);
        const states = async () =>
          (await h.tx.$queryRawUnsafe<{ s: string }[]>(`SELECT revert_status || ':' || COALESCE(revert_reason, '-') AS s FROM import_run_items WHERE run_id = $1 ORDER BY id`, run.id)).map((r) => r.s);
        await store.reopenItems(h.tx, { ...row, store_id: h.b.store_id }, ids, null);
        expect((await states())[0]).toBe('blocked:used_downstream');
        await store.reopenItems(h.tx, row, ids, current);
        expect(await states()).toEqual(['pending:-', 'blocked:used_downstream', 'reverted:-']);
      });
    });

    it('names, documents and rejections never leave the store of the run (u5-22)', async () => {
      await withTwoStores(async (h) => {
        const own = await h.createRun(h.a);
        const run = await rowOf(h, own);
        const row: Record<string, { product: number; size: number; adjustment: number; entry: number }> = {};
        for (const [key, s] of [['a', h.a], ['b', h.b]] as const) {
          const { store_id, organization_id } = s;
          const tag = `u522-${key}-${uid()}`;
          const product = (await h.insert('products', { store_id, name: `Camiseta ${key}`, slug: tag, base_price: 1 })) as number;
          const size = (await h.insert('product_variants', { product_id: product, sku: tag, attributes: { Talla: 'XL' } })) as number;
          const location = await h.insert('inventory_locations', { organization_id, store_id, name: tag, code: tag.slice(0, 20), type: 'store' });
          const adjustment = (await h.insert('inventory_adjustments', {
            organization_id, product_id: product, location_id: location, adjustment_type: 'count_variance',
            quantity_before: 1, quantity_after: 0, quantity_change: -1,
          })) as number;
          const period = await h.insert('fiscal_periods', { organization_id, name: tag, start_date: new Date(), end_date: new Date() });
          const entry = (await h.insert('accounting_entries', { organization_id, store_id, fiscal_period_id: period, entry_number: tag.slice(0, 50) })) as number;
          row[key] = { product, size, adjustment, entry };
          const at = await item(h, own, { entity: 'inventory_adjustments', entity_id: adjustment, revert_status: 'reverted' });
          const effect = { store_id: own.store_id, organization_id: own.organization_id, run_id: own.id, item_id: at, ref_id: 1 };
          await h.insert('import_run_effects', { ...effect, kind: 'inventory_adjustment', ref_table: 'inventory_adjustments', compensated_by_ref_id: adjustment });
          await h.insert('import_run_effects', { ...effect, kind: 'accounting_entry', ref_table: 'accounting_entries', compensated_by_ref_id: entry });
        }
        const names = await store.names(h.tx, run, [row.a.product, row.b.product], [row.a.size, row.b.size]);
        expect([[...names.products], [...names.sizes]]).toEqual([[[row.a.product, 'Camiseta a']], [[row.a.size, 'XL']]]);
        const documents = await store.documents(h.tx, run, ['adjustment', 'entry']);
        expect(documents.map((d) => [d.kind, d.total, d.first.map((f) => f.id)])).toEqual([
          ['adjustment', 1, [row.a.adjustment]],
          ['entry', 1, [row.a.entry]],
        ]);
        expect(documents[1].first[0].number).toContain('u522-a');
        expect(await store.documents(h.tx, run, ['entry'])).toHaveLength(1);
        // u5-06: before undoing, only the posted ones, and whether their reversal keeps the date.
        const both = { ids: [row.a.entry, row.b.entry], adjustments: [] as number[] };
        expect(await store.entries(h.tx, run, both)).toBeNull();
        await h.tx.accounting_entries.updateMany({ where: { id: { in: both.ids } }, data: { status: 'posted' } });
        expect(await store.entries(h.tx, run, both)).toEqual({
          total: 1,
          first: [{ id: row.a.entry, number: documents[1].first[0].number }],
          same_date: true,
        });
        // The entry a stock adjustment booked, found by the adjustment; one the organization booked in another store counts without its name.
        const { organization_id, store_id } = h.a;
        const { id: location } = await h.tx.inventory_locations.findFirstOrThrow({ where: { organization_id, store_id } });
        const stock: { adjustment: number; entry: number }[] = [];
        const sibling = (await h.insert('stores', { organization_id, name: 'Hermana', slug: `h-${uid()}` })) as number;
        const open = await h.tx.accounting_entries.findUniqueOrThrow({ where: { id: row.a.entry } });
        for (const of of [store_id, sibling]) {
          const adjustment = (await h.insert('inventory_adjustments', {
            organization_id, product_id: row.a.product, location_id: location, adjustment_type: 'initial_load',
            quantity_before: 0, quantity_after: 1, quantity_change: 1,
          })) as number;
          const entry = (await h.insert('accounting_entries', {
            organization_id, store_id: of, fiscal_period_id: open.fiscal_period_id, entry_number: `st-${uid()}`.slice(0, 50),
            status: 'posted', source_type: 'inventory.adjusted', source_id: adjustment,
          })) as number;
          stock.push({ adjustment, entry });
        }
        // An entry of another source with the same number is not the one of the adjustment.
        await h.insert('accounting_entries', {
          organization_id, store_id, fiscal_period_id: open.fiscal_period_id, entry_number: `ot-${uid()}`.slice(0, 50),
          status: 'posted', source_type: 'expense.approved', source_id: stock[0].adjustment,
        });
        const withStock = await store.entries(h.tx, run, { ids: both.ids, adjustments: stock.map((s) => s.adjustment) });
        expect([withStock?.total, withStock?.first.map((f) => f.id), withStock?.same_date]).toEqual([3, [row.a.entry, stock[0].entry], true]);
        expect(await store.entries(h.tx, run, { ids: [], adjustments: [stock[1].adjustment] })).toEqual({ total: 1, first: [], same_date: true });
        const foreign = await rowOf(h, await h.createRun(h.b));
        expect(await store.entries(h.tx, foreign, { ids: [], adjustments: stock.map((s) => s.adjustment) })).toBeNull();
        const { fiscal_period_id } = await h.tx.accounting_entries.findUniqueOrThrow({ where: { id: row.a.entry } });
        await h.tx.fiscal_periods.update({ where: { id: fiscal_period_id }, data: { status: 'closed' } });
        expect((await store.entries(h.tx, run, both))?.same_date).toBe(false);
        expect([...(await store.rejections(h.tx, run, [2_000_000_000]))]).toEqual([]);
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
