/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('./import-apply.fakes-spec').bullmqDouble());

import * as fs from 'fs';
import * as path from 'path';
import type { TestingModule } from '@nestjs/testing';
import type { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { RequestContextService } from '@common/context/request-context.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { SuppliersBulkImportHandler } from '../../bulk-import/handlers/suppliers-bulk-import.handler';
import { InventoryAdjustmentsService } from '../../inventory/adjustments/inventory-adjustments.service';
import { ImportRetentionService } from '../cleanup/import-retention.service';
import type { ImportTransactionOptions } from '../contracts/import-decisions';
import type { ImportTargetKey } from '../contracts/imports-contract';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { PrismaImportRevertInterruptedPages } from '../revert/import-revert-interrupted';
import { ImportRunControlService } from '../runs/import-run-control.service';
import { FakeRedis, FixedPermissions, ManualSignals } from './import-apply.fakes-spec';
import { bulkImportApp } from './import-apply.module.fakes-spec';
import { ImportApplyLockService } from './import-apply-lock.service';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from './import-apply.providers';
import { ImportApplyReconciler } from './import-apply.reconciler';
import { ImportApplyRepository, type ImportApplyDb } from './import-apply.repository';
import { ImportApplyRunner } from './import-apply.runner';
import type { ImportApplyHandler, ImportApplyJobData } from './import-apply.types';

/**
 * u6-26 · continuar una carga interrumpida sin duplicar ni perder
 * (odd/tasks/importador-universal.md §13.2, §13.4; D21, R6; S6, S12, S27).
 *
 * Como dueño de una tienda, quiero que si el servidor se cae a mitad de la
 * carga y pulso «Continuar», lo que ya se había creado salga como creado y
 * con su inventario, para no encontrar nada repetido ni un «Ya existe» sobre
 * algo que acabo de subir.
 *
 * Pasos en pantalla: Importar → subir el archivo → Cargar → el servidor se
 * cae → la importación queda «Incompleta» → «Continuar» → el resumen dice
 * los mismos creados que el archivo y ningún «Ya existe».
 *
 * The REAL `BulkImportModule` graph, runner and reconciler over a disposable
 * Postgres. The worker dies for real: from the cut on, its connection writes
 * nothing more, not even the state of the run. Every writer commits on its
 * own, so rows stay, with unique tags, in the disposable database.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_db_test \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/apply/import-apply.interrupted.postgres.spec.ts
 */

type Data = Record<string, unknown>;
interface SpecStore {
  organization_id: number;
  store_id: number;
  user_id: number;
}
interface SpecTable {
  target: ImportTargetKey;
  rows: Data[];
}
/** Where the worker dies, in the order a page goes through them. */
type Cut = 'mark' | 'catalogue' | 'writer' | 'commit';

const JOB = 'import-apply-u626';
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

class WorkerKilled extends Error {
  constructor() {
    super('worker killed');
  }
}

/** The connection of a worker that dies at `cut` of page number `page`. */
class DyingTransactions extends PrismaImportApplyTransactions {
  private dead = false;
  private dieNext = false;
  private pages = 0;
  private reached = false;

  constructor(
    prisma: StorePrismaService,
    private readonly cut: Cut,
    private readonly page: number,
  ) {
    super(prisma);
  }

  /** The page of the cut has begun: its mark is being saved. */
  marked(): void {
    this.pages += 1;
    if (this.pages === this.page) this.reach('mark');
  }

  /** The step just ended inside its transaction. */
  reach(step: Cut): void {
    if (step === this.cut && this.pages === this.page) this.reached = true;
  }

  private die(): never {
    this.dead = true;
    throw new WorkerKilled();
  }

  override base(): ImportApplyDb {
    if (this.dead) throw new WorkerKilled();
    return super.base();
  }

  override async run<T>(fn: (tx: ImportApplyDb) => Promise<T>, options: ImportTransactionOptions): Promise<T> {
    if (this.dead) throw new WorkerKilled();
    if (this.dieNext) this.die();
    const result = await super.run(async (tx) => {
      const out = await fn(tx);
      // Nothing of the page transaction is kept.
      if (this.reached && (this.cut === 'writer' || this.cut === 'commit')) this.die();
      return out;
    }, options);
    // The mark and the categories are committed; the page never opens.
    if (this.reached) this.dieNext = true;
    return result;
  }
}

describeDestructiveE2E('u6-26 · a load cut in the middle goes on without repeating nor losing anything (Postgres)', () => {
  jest.setTimeout(180_000);

  let app: TestingModule;
  let prisma: StorePrismaService;
  let registry: ImportTargetRegistry;
  let a: SpecStore;
  let b: SpecStore;

  const db = () => prisma.withoutScope() as any;
  const inStore = <T>(store: SpecStore, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated({ ...store, is_super_admin: false, is_owner: true, permissions: [] } as any, fn);

  async function createStore(label: string): Promise<SpecStore> {
    const tag = `${label}-${uid()}`.toLowerCase();
    const org = await db().organizations.create({ data: { name: `Org ${tag}`, slug: `org-${tag}`, email: `org-${tag}@harness.test` } });
    const store = await db().stores.create({
      data: { organization_id: org.id, name: `Store ${tag}`, slug: `store-${tag}`, tax_id: `9${Date.now()}`.slice(0, 9) },
    });
    const user = await db().users.create({
      data: { organization_id: org.id, username: `owner-${tag}`, email: `owner-${tag}@harness.test`, first_name: 'Dueño', last_name: label, password: 'not-a-real-hash' },
    });
    await db().store_users.create({ data: { store_id: store.id, user_id: user.id } });
    await db().inventory_locations.create({
      data: { organization_id: org.id, store_id: store.id, name: `Bodega ${tag}`, code: `B-${tag}`, type: 'store', is_active: true, is_default: true },
    });
    const out = { organization_id: org.id, store_id: store.id, user_id: user.id };
    await inStore(out, () =>
      new DefaultChartOfAccountsSeederService(app.get(GlobalPrismaService, { strict: false }), app.get(FiscalScopeService, { strict: false })).seed({
        organization_id: org.id,
        store_id: store.id,
      }),
    );
    return out;
  }

  async function createRun(store: SpecStore, tables: SpecTable[]): Promise<ImportApplyJobData> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await db().import_runs.create({
      data: { ...tenant, user_id: store.user_id, number: ++sequence, status: 'queued', apply_job_id: JOB, confirmed_revision: 0 },
    });
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'carga.xlsx', sha256: 'a'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    for (const [t, { target, rows }] of tables.entries()) {
      const table = await db().import_tables.create({
        data: {
          ...tenant,
          run_id: run.id,
          source_id: source.id,
          table_key: `s${t + 1}`,
          target_key: target,
          movement: 'create',
          status: 'ready',
          column_map: target === 'products' ? [{ column_index: 0, header: 'Cantidad', field: 'stock_quantity', movement: 'initial_stock' }] : [],
        },
      });
      await db().import_staging_rows.createMany({
        data: rows.map((data, i) => ({
          ...tenant,
          run_id: run.id,
          table_id: table.id,
          row_ref: `${source.id}:s${t + 1}:${i + 1}`,
          row_number: i + 1,
          group_key: `${source.id}:s${t + 1}:${i + 1}`,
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
      user_id: store.user_id,
      roles: ['owner'],
      permissions: [],
      request_id: `import-run-${run.public_id}`,
      kind: 'confirm',
      queued_attempts: 0,
      enqueued_at: new Date().toISOString(),
    } as ImportApplyJobData;
  }

  const handlerOf = (key: ImportTargetKey) => registry.require(key) as unknown as ImportApplyHandler;

  /** What the person who loads may do now. */
  let granted: readonly string[] | 'all' = 'all';
  afterEach(() => void (granted = 'all'));

  const execute = (store: SpecStore, job: ImportApplyJobData, tx = new PrismaImportApplyTransactions(prisma), repo = new ImportApplyRepository(), clock = new SystemImportApplyClock()) =>
    inStore(store, () =>
      new ImportApplyRunner(
        repo,
        new ImportApplyLockService(new FakeRedis() as any),
        registry,
        tx,
        new FixedPermissions(granted),
        new ManualSignals(),
        clock,
      ).execute(job, JOB),
    );

  /**
   * The worker dies at `cut` of page `page` of `target`; the run stays
   * `applying`. With `written`, the writer only got to that many rows.
   */
  async function kill(store: SpecStore, job: ImportApplyJobData, target: ImportTargetKey, cut: Cut, page = 1, written?: number): Promise<void> {
    const tx = new DyingTransactions(prisma, cut, page);
    const repo = new ImportApplyRepository();
    const save = repo.saveTable.bind(repo);
    repo.saveTable = async (client, storeId, runId, tableId, data) => {
      await save(client, storeId, runId, tableId, data);
      if (data.page_mark && !data.cursor) tx.marked();
      if (data.cursor) tx.reach('commit');
    };
    const handler = handlerOf(target);
    const spies = (['prepareReferences', 'applyPage'] as const).flatMap((method) => {
      const real = handler[method]?.bind(handler) as ((...args: any[]) => Promise<any>) | undefined;
      if (!real) return [];
      return [
        jest.spyOn(handler, method as any).mockImplementation(async (...args: any[]) => {
          const out = await (method === 'applyPage' ? real(args[0].slice(0, written), ...args.slice(1)) : real(...args));
          tx.reach(method === 'applyPage' ? 'writer' : 'catalogue');
          return out;
        }),
      ];
    });
    await expect(execute(store, job, tx, repo)).rejects.toThrow('worker killed');
    spies.forEach((spy) => spy.mockRestore());
    expect(await runOf(job)).toMatchObject({ status: 'applying' });
  }

  /** What the reconciler does with the dead load. */
  const reconcile = async (store: SpecStore, job: ImportApplyJobData) => {
    const reconciler = new ImportApplyReconciler(
      new PrismaImportApplyTransactions(prisma),
      new ImportApplyRepository(),
      new ImportApplyLockService(new FakeRedis() as any),
      { state: async () => null, deadlineAt: async () => null } as any,
      new FakeRedis() as any,
      registry,
      {} as any,
    );
    return inStore(store, async () => reconciler.reconcileLoad(await runOf(job), new Date()));
  };

  /** «Continuar». */
  async function goOn(store: SpecStore, job: ImportApplyJobData) {
    await db().import_runs.update({ where: { id: job.run_id }, data: { status: 'queued', apply_job_id: JOB } });
    return execute(store, job);
  }

  const runOf = (job: ImportApplyJobData): Promise<any> => db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } });
  const itemsOf = (job: ImportApplyJobData, entity?: string): Promise<any[]> =>
    db().import_run_items.findMany({ where: { run_id: job.run_id, ...(entity ? { entity } : {}) }, orderBy: { id: 'asc' } });
  const rowsOf = (job: ImportApplyJobData): Promise<any[]> =>
    db().import_staging_rows.findMany({ where: { run_id: job.run_id }, orderBy: { id: 'asc' } });
  const markOf = async (job: ImportApplyJobData) =>
    (await db().import_tables.findMany({ where: { run_id: job.run_id }, orderBy: { id: 'asc' } })).map((t: any) => t.page_mark);
  const errorsOf = async (job: ImportApplyJobData): Promise<Record<number, string>> =>
    Object.fromEntries((await rowsOf(job)).filter((r) => r.status === 'error').map((r) => [r.row_number, r.errors.at(-1).message]));
  const REVIEW = 'Revisa este registro: la carga se interrumpió mientras se guardaba';

  const productsOf = (store: SpecStore, rows: Data[]): Promise<any[]> =>
    db().products.findMany({
      where: { store_id: store.store_id, sku: { in: rows.map((r) => r.sku as string) } },
      include: { product_variants: true, stock_levels: true, product_categories: true },
      orderBy: { sku: 'asc' },
    });
  const customersOf = (store: SpecStore, last: string): Promise<any[]> =>
    db().users.findMany({
      where: { OR: [{ last_name: { equals: last, mode: 'insensitive' } }, { legal_name: { contains: last } }], store_users: { some: { store_id: store.store_id } } },
      include: { addresses: true },
      orderBy: { id: 'asc' },
    });

  /** What the person sees of a load: the same whether it was cut or not. */
  async function summary(job: ImportApplyJobData) {
    const items = await itemsOf(job);
    const run = await runOf(job);
    const table = (await rowsOf(job)).map((r) => ({
      row: r.row_number,
      status: r.status,
      action: r.action,
      matched_by: r.matched_by,
      codes: (r.errors ?? []).map((e: any) => `${e.code}:${e.reason ?? ''}`),
    }));
    const refs = new Map((await rowsOf(job)).map((r) => [r.row_ref, `${r.table_id - (items[0]?.table_id ?? 0n)}:${r.row_number}`]));
    return {
      status: run.status,
      counters: run.counters,
      rows: table,
      items: items.map((i) => `${i.entity} ${i.action} ${i.undo_mode} ${i.movement} ${refs.get(i.row_ref)}`).sort(),
      captured: items
        .filter((i) => i.after)
        .map((i) => `${i.entity} ${refs.get(i.row_ref)} ${i.after_hash ? 'hash' : 'none'} ${Object.keys(i.after).sort().join(',')}`)
        .sort(),
    };
  }

  /** Five products with categories and brand, two of them with variants. */
  const catalogue = (tag = uid()): Data[] => {
    const product = (n: number, extra: Data = {}): Data => ({
      name: `PRODUCTO ${tag} n.º ${n}`,
      sku: `P-${tag}-${n}`,
      barcode: `77${digits()}`,
      base_price: '12.500',
      cost_price: 4_000 + n,
      stock_quantity: 5 + n,
      category_names: `Categoría ${tag} ${n % 2}, General ${tag}`,
      brand_name: `Marca ${tag}`,
      description: `Descripción ${n}`,
      ...extra,
    });
    const variant = (n: number, size: string, quantity: number): Data => ({
      parent_sku: `P-${tag}-${n}`,
      sku: `P-${tag}-${n}-${size}`,
      variant_size: size,
      base_price: 13_000,
      cost_price: 4_100,
      stock_quantity: quantity,
    });
    return [
      product(1),
      product(2, { stock_quantity: null }),
      variant(2, 'S', 3),
      variant(2, 'M', 4),
      product(3, { cost_price: '4000.555', track_inventory: 'Sí', weight: '1.5' }),
      product(4, { is_on_sale: 'Sí', sale_price: 9_000 }),
      product(5, { stock_quantity: null }),
      variant(5, 'S', 6),
    ];
  };

  const checkProducts = async (store: SpecStore, rows: Data[]) => {
    const heads = rows.filter((r) => !r.parent_sku);
    const saved = await productsOf(store, heads);
    expect(saved).toHaveLength(heads.length);
    for (const product of saved) {
      const own = rows.filter((r) => r.sku === product.sku || r.parent_sku === product.sku);
      const wanted = own.reduce((sum, r) => sum + Number(r.stock_quantity ?? 0), 0);
      expect(product.stock_levels.reduce((sum: number, s: any) => sum + Number(s.quantity_on_hand), 0)).toBe(wanted);
      expect(product.product_variants).toHaveLength(own.length - 1);
      expect(product.product_categories).toHaveLength(2);
      const loaded = await db().inventory_adjustments.count({ where: { product_id: product.id } });
      expect(loaded).toBe(own.filter((r) => r.stock_quantity).length);
    }
    const tag = String(heads[0].sku).split('-')[1];
    expect(await db().categories.count({ where: { store_id: store.store_id, name: { contains: tag } } })).toBe(3);
    expect(await db().brands.count({ where: { store_id: store.store_id, name: { contains: tag } } })).toBe(1);
  };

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
  });

  /** Small pages, so a cut in the second one stays cheap. */
  const pageSize = (target: ImportTargetKey, rows: number) => Object.assign(handlerOf(target), { maxRowsPerPage: rows });
  const sizes = new Map<ImportTargetKey, number | undefined>();
  beforeEach(() => {
    for (const target of ['products', 'customers', 'suppliers'] as const) sizes.set(target, handlerOf(target).maxRowsPerPage);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    for (const [target, rows] of sizes) Object.assign(handlerOf(target), { maxRowsPerPage: rows });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await app?.close();
  });

  // ─── The four cuts ────────────────────────────────────────────────────────

  describe.each<Cut>(['mark', 'catalogue', 'writer', 'commit'])('products, cut after «%s»', (cut) => {
    it.each([1, 2])('in page %i: every product, variant and stock once, as in a load nobody cut', async (page) => {
      pageSize('products', 5);
      const tag = uid();
      const rows = catalogue(tag);
      const job = await createRun(a, [{ target: 'products', rows }]);
      await kill(a, job, 'products', cut, page);
      const mark = (await markOf(job))[0];
      expect(Object.keys(mark).sort()).toEqual(['at', 'keyless', 'last_row_id', 'missing']);
      expect(mark.missing).toHaveLength(page === 1 ? 5 : 3);
      // What the writer had saved is in the store, without its items.
      const before = await productsOf(a, rows);
      expect(before).toHaveLength((page === 1 ? 0 : 3) + (cut === 'writer' || cut === 'commit' ? (page === 1 ? 3 : 2) : 0));

      expect(await reconcile(a, job)).toBe('partial');
      expect((await runOf(job)).undo_until).not.toBeNull();
      expect(await goOn(a, job)).toBe('completed');

      await checkProducts(a, rows);
      expect(await markOf(job)).toEqual([null]);
      // The records are the ones of the first attempt.
      const after = await productsOf(a, rows);
      expect(before.every((p) => after.some((q) => q.id === p.id))).toBe(true);
      const done = await summary(job);
      expect(done.counters).toMatchObject({ created: rows.length, errors: 0 });
      expect(done.rows.every((r) => r.matched_by === null && r.status === 'valid')).toBe(true);

      // Same file in another store, never cut: the same result, and each store keeps its own.
      const control = await createRun(b, [{ target: 'products', rows }]);
      expect(await execute(b, control)).toBe('completed');
      expect(done).toEqual(await summary(control));
      await checkProducts(b, rows);
      await checkProducts(a, rows);
    });
  });

  const people = (tag: string): Data[] => [
    { first_name: 'ANA', last_name: tag, document_type: 'CC', document_number: digits(), email: `ana-${tag}@Harness.test`, phone: '+57 300 111 2233' },
    { first_name: 'Berta', last_name: tag, email: `berta-${tag}@harness.test` },
    { first_name: 'Carlos', last_name: tag, document_type: 'CC', document_number: digits(), address_line_1: 'Calle 1 # 2-3', city: 'Bogotá' },
    { legal_name: `Empresa ${tag} S.A.S.`, last_name: tag, person_type: 'JURIDICA', document_type: 'nit', document_number: `9${digits().slice(-8)}` },
    // Neither document nor email.
    { first_name: 'Diana', last_name: tag, phone: '3001112244' },
    { full_name: `eva ${tag}` },
    { first_name: 'Diana', last_name: tag, phone: '3001112255' },
  ];
  const companies = (tag: string): Data[] => [
    { name: `Proveedor ${tag} Uno`, code: `U-${tag}`, tax_id: `900.${digits().slice(-6, -3)}.${digits().slice(-3)}`, phone: '601 555 1234', email: `Uno-${tag}@harness.test`, document_type: 'nit', website: 'https://Uno.test', payment_terms: '30 días', currency: 'cop', notes: 'Entrega los  lunes', bank_name: 'Bancolombia', bank_account_number: '123-456' },
    { name: `PROVEEDOR ${tag} dos`, code: `D-${tag}`, contact_person: 'Luis', address_line1: 'Carrera 7', city: 'Cali' },
    { name: `Proveedor ${tag} Tres`, code: `T-${tag}` },
    { name: `Proveedor ${tag} Cuatro`, code: `C-${tag}`, lead_time_days: '5' },
  ];

  describe.each<Cut>(['mark', 'writer', 'commit'])('customers and suppliers, cut after «%s»', (cut) => {
    it.each([1, 2])('customers, page %i: none repeated and none «Ya existe», with or without a document', async (page) => {
      pageSize('customers', 5);
      const tag = `cli${uid()}`;
      const rows = people(tag);
      const job = await createRun(a, [{ target: 'customers', rows }]);
      await kill(a, job, 'customers', cut, page);
      expect((await markOf(job))[0].keyless).toHaveLength(page === 1 ? 1 : 2);
      const before = await customersOf(a, tag);
      expect(await reconcile(a, job)).toBe('partial');
      expect(await goOn(a, job)).toBe('completed');

      const after = await customersOf(a, tag);
      expect(after).toHaveLength(7);
      expect(before.every((p) => after.some((q) => q.id === p.id))).toBe(true);
      expect(after.find((p) => p.first_name === 'Carlos').addresses).toHaveLength(1);
      const done = await summary(job);
      expect(done.counters).toMatchObject({ created: 7, errors: 0 });
      expect(done.items).toHaveLength(7);
      expect(done.items.every((i) => i.startsWith('customers created best_effort'))).toBe(true);
      expect(done.rows.every((r) => r.matched_by === null && r.status === 'valid')).toBe(true);
    });

    it.each([1, 2])('suppliers, page %i: none repeated and none «Ya existe»', async (page) => {
      pageSize('suppliers', 2);
      const tag = uid();
      const rows = companies(tag);
      const job = await createRun(a, [{ target: 'suppliers', rows }]);
      await kill(a, job, 'suppliers', cut, page);
      expect(await reconcile(a, job)).toBe('partial');
      expect(await goOn(a, job)).toBe('completed');
      expect(await db().suppliers.count({ where: { organization_id: a.organization_id, code: { endsWith: tag } } })).toBe(4);
      const done = await summary(job);
      expect(done.counters).toMatchObject({ created: 4, errors: 0 });
      expect(done.items).toHaveLength(4);
      expect(done.rows.every((r) => r.matched_by === null && r.status === 'valid')).toBe(true);
    });
  });

  // ─── What the writers save their own way ──────────────────────────────────

  it('products whose cells the writer saves in another way are adopted: the same as a load nobody cut', async () => {
    const tag = uid();
    for (const store of [a, b]) {
      await db().categories.create({ data: { store_id: store.store_id, name: `Aseo Hogar ${tag}`, slug: `aseo-hogar-${tag}`.toLowerCase(), state: 'active' } });
      await db().tax_categories.create({ data: { store_id: store.store_id, organization_id: store.organization_id, name: `INC 8% ${tag}`, tax_type: 'inc' } });
    }
    const product = (n: number, extra: Data): Data => ({ name: `Raro ${tag} ${n}`, sku: `R-${tag}-${n}`, base_price: 10_000, ...extra });
    const rows = [
      product(1, { weight: '0', stock_quantity: 3 }),
      product(2, { product_type: 'Servicio', track_inventory: 'Sí', weight: '2' }),
      product(3, { category_names: `Ropa ${tag}, ropa ${tag}`, stock_quantity: 2 }),
      product(4, { category_names: `Aseo-Hogar ${tag}` }),
      product(5, { tax_category_names: `inc 8 ${tag}, INC 8% ${tag}` }),
      product(6, { product_type: 'simple', sale_price: '0', description: 'Dos  espacios' }),
      product(7, { variant_size: 'S;M', category_names: `Ropa ${tag}` }),
      product(8, { brand_name: `mi MARCA ${tag}`, barcode: ` 78${digits()} ` }),
    ];
    const control = await createRun(b, [{ target: 'products', rows }]);
    expect(await execute(b, control)).toBe('completed');
    const job = await createRun(a, [{ target: 'products', rows }]);
    await kill(a, job, 'products', 'writer');
    await reconcile(a, job);
    expect(await goOn(a, job)).toBe('completed');
    expect(await errorsOf(job)).toEqual({});
    const done = await summary(job);
    expect(done.counters).toMatchObject({ created: rows.length, errors: 0 });
    expect(done).toEqual(await summary(control));
    const saved = await productsOf(a, rows);
    expect(saved).toHaveLength(rows.length);
    expect(saved.map((p) => p.stock_levels.reduce((n: number, s: any) => n + Number(s.quantity_on_hand), 0))).toEqual([3, 0, 2, 0, 0, 0, 0, 0]);
  });

  it('suppliers and customers whose cells the writer saves in another way are adopted too', async () => {
    const tag = uid();
    const suppliers: Data[] = [
      { name: `Raro ${tag} Uno`, code: `R1-${tag}`, lead_time_days: '5,0', supplier_category: 'Bienes', person_type: 'Persona jurídica', bank_account_type: 'Ahorros', state: 'Activo' },
      { name: `Raro ${tag} Dos`, code: `R2-${tag}`, lead_time_days: '5 días', address_line1: 'Carrera  7', city: 'Cali', country_code: 'co' },
    ];
    const customers: Data[] = [
      { full_name: `gloria maría ${tag}`, document_type: 'cc', document_number: `10.${digits().slice(-6, -3)}.${digits().slice(-3)}` },
      { legal_name: `Taller ${tag}`, phone: '300 111 2233' },
    ];
    for (const [target, rows] of [['suppliers', suppliers], ['customers', customers]] as const) {
      const control = await createRun(b, [{ target, rows }]);
      await execute(b, control);
      const job = await createRun(a, [{ target, rows }]);
      await kill(a, job, target, 'writer');
      await reconcile(a, job);
      expect(await goOn(a, job)).toBe('completed');
      expect(await errorsOf(job)).toEqual({});
      const done = await summary(job);
      expect(done.counters).toMatchObject({ created: rows.length, errors: 0 });
      expect(done).toEqual(await summary(control));
    }
  });

  it('a supplier whose address changed since is an error of its row', async () => {
    const tag = uid();
    const job = await createRun(a, [{ target: 'suppliers', rows: companies(tag) }]);
    await kill(a, job, 'suppliers', 'writer');
    const saved = await db().suppliers.findFirstOrThrow({ where: { organization_id: a.organization_id, code: `D-${tag}` } });
    await db().addresses.update({ where: { id: saved.address_id }, data: { address_line1: 'Otra calle' } });
    await reconcile(a, job);
    await goOn(a, job);
    expect(await errorsOf(job)).toEqual({ 2: REVIEW });
    expect(await itemsOf(job, 'suppliers')).toHaveLength(3);
  });

  // ─── The writer cut halfway ───────────────────────────────────────────────

  it('products, cut with some of them written: those are adopted and the rest created', async () => {
    const rows = catalogue();
    const job = await createRun(a, [{ target: 'products', rows }]);
    // The first two products, with the variants of the second.
    await kill(a, job, 'products', 'writer', 1, 4);
    const before = await productsOf(a, rows);
    expect(before).toHaveLength(2);
    await reconcile(a, job);
    expect(await goOn(a, job)).toBe('completed');
    await checkProducts(a, rows);
    expect((await productsOf(a, rows)).map((p) => p.id)).toEqual(expect.arrayContaining(before.map((p) => p.id)));
    const control = await createRun(b, [{ target: 'products', rows }]);
    await execute(b, control);
    expect(await summary(job)).toEqual(await summary(control));
  });

  it('customers and suppliers, cut with some of them written: two that look alike are both created', async () => {
    const tag = `mitad${uid()}`;
    const nit = `900.${digits().slice(-6, -3)}.${digits().slice(-3)}`;
    const loads: [ImportTargetKey, Data[]][] = [
      ['customers', [{ first_name: 'Diana', last_name: tag, phone: '3001112244' }, { first_name: 'Diana', last_name: tag, phone: '3001112255' }]],
      ['suppliers', [{ name: `Sede uno ${tag}`, code: `S1-${tag}`, tax_id: nit }, { name: `Sede dos ${tag}`, code: `S2-${tag}`, tax_id: nit }]],
    ];
    for (const [target, rows] of loads) {
      const job = await createRun(a, [{ target, rows }]);
      await kill(a, job, target, 'writer', 1, 1);
      await reconcile(a, job);
      expect(await goOn(a, job)).toBe('completed');
      expect(await errorsOf(job)).toEqual({});
      expect((await runOf(job)).counters).toMatchObject({ created: 2, errors: 0 });
      expect(await itemsOf(job, target)).toHaveLength(2);
    }
    expect(await customersOf(a, tag)).toHaveLength(2);
    expect(await db().suppliers.count({ where: { organization_id: a.organization_id, tax_id: nit } })).toBe(2);
  });

  // ─── What cannot be recognised ────────────────────────────────────────────

  /** A customer of the store as a person (or the dying writer) creates it. */
  const addCustomer = async (store: SpecStore, data: Data) => {
    const role = await db().roles.findFirstOrThrow({ where: { name: 'customer', is_system_role: true, organization_id: null } });
    return db().users.create({
      data: {
        organization_id: store.organization_id,
        username: `c-${uid()}`,
        password: 'not-a-real-hash',
        last_name: '-',
        ...data,
        user_roles: { create: { role_id: role.id } },
        store_users: { create: { store_id: store.store_id } },
      } as any,
    });
  };

  it('two customers fit a row without document nor email: the row is an error and nothing else is created', async () => {
    const tag = `dos${uid()}`;
    const job = await createRun(a, [{ target: 'customers', rows: [{ first_name: 'Gloria', last_name: tag, phone: '3009998877' }, { first_name: 'Hugo', last_name: tag }] }]);
    await kill(a, job, 'customers', 'writer');
    await addCustomer(a, { first_name: 'Gloria', last_name: tag, phone: '300 999 8877' });
    await reconcile(a, job);
    expect(await goOn(a, job)).toBe('completed');
    expect(await errorsOf(job)).toEqual({ 1: REVIEW });
    expect(await customersOf(a, tag)).toHaveLength(3);
    expect(await itemsOf(job)).toHaveLength(1);
    expect((await rowsOf(job)).every((r) => r.matched_by === null)).toBe(true);
  });

  it('a customer someone creates by hand hours later is not taken as created by the load', async () => {
    const tag = `tarde${uid()}`;
    const job = await createRun(a, [{ target: 'customers', rows: [{ first_name: 'Inés', last_name: tag }] }]);
    await kill(a, job, 'customers', 'mark');
    await addCustomer(a, { first_name: 'Inés', last_name: tag, created_at: new Date(Date.now() + 3 * 3_600_000) });
    await reconcile(a, job);
    await goOn(a, job);
    expect(await errorsOf(job)).toEqual({ 1: REVIEW });
    expect(await itemsOf(job)).toHaveLength(0);
    expect(await customersOf(a, tag)).toHaveLength(1);
  });

  it('a record half-written or changed since is an error of its row, never «Ya existe» nor taken as created', async () => {
    const rows = catalogue();
    const job = await createRun(a, [{ target: 'products', rows }]);
    await kill(a, job, 'products', 'writer');
    const [first, second, third] = await productsOf(a, rows);
    await db().products.update({ where: { id: first.id }, data: { base_price: 1 } });
    await db().product_variants.delete({ where: { id: second.product_variants[0].id } });
    await db().product_categories.deleteMany({ where: { product_id: third.id } });
    await reconcile(a, job);
    expect(await goOn(a, job)).toBe('completed');
    // Rows 2 to 4 are one product.
    expect(await errorsOf(job)).toEqual({ 1: REVIEW, 2: REVIEW, 3: REVIEW, 4: REVIEW, 5: REVIEW });
    expect(await itemsOf(job, 'products')).toHaveLength(2);
    expect((await rowsOf(job)).every((r) => r.matched_by === null)).toBe(true);
    expect((await runOf(job)).counters).toMatchObject({ created: 3, errors: 5 });
    expect((await productsOf(a, rows))[0].stock_levels.reduce((n: number, s: any) => n + Number(s.quantity_on_hand), 0)).toBe(0);
  });

  it('a customer without the address of its row, and one that changed, are errors of their rows', async () => {
    const tag = `medio${uid()}`;
    const job = await createRun(a, [{ target: 'customers', rows: people(tag) }]);
    await kill(a, job, 'customers', 'writer');
    const saved = await customersOf(a, tag);
    await db().addresses.deleteMany({ where: { user_id: saved.find((p) => p.first_name === 'Carlos').id } });
    await db().users.update({ where: { id: saved.find((p) => p.first_name === 'Ana').id }, data: { phone: '3000000000' } });
    await reconcile(a, job);
    await goOn(a, job);
    expect(await errorsOf(job)).toEqual({ 1: REVIEW, 3: REVIEW });
    expect(await customersOf(a, tag)).toHaveLength(7);
    expect(await itemsOf(job)).toHaveLength(5);
  });

  it('a record another import created is not taken, nor one of another store', async () => {
    const tag = uid();
    const rows = companies(tag);
    const job = await createRun(a, [{ target: 'suppliers', rows }]);
    await kill(a, job, 'suppliers', 'mark');
    const other = await createRun(a, [{ target: 'suppliers', rows: rows.slice(0, 1) }]);
    expect(await execute(a, other)).toBe('completed');
    const foreign = await createRun(b, [{ target: 'suppliers', rows: rows.slice(1, 2) }]);
    expect(await execute(b, foreign)).toBe('completed');
    await reconcile(a, job);
    await goOn(a, job);
    expect(await errorsOf(job)).toEqual({ 1: REVIEW });
    const items = await itemsOf(job, 'suppliers');
    expect(items).toHaveLength(3);
    const own = await db().suppliers.findMany({ where: { id: { in: items.map((i) => i.entity_id) } } });
    expect(own.every((s: any) => s.organization_id === a.organization_id)).toBe(true);
  });

  it('the same file loaded again before «Continuar»: customers without document nor email are not repeated', async () => {
    const tag = `otra${uid()}`;
    const rows: Data[] = [{ first_name: 'Olga', last_name: tag, phone: '3001112266' }, { first_name: 'Pedro', last_name: tag }];
    const job = await createRun(a, [{ target: 'customers', rows }]);
    await kill(a, job, 'customers', 'mark');
    await reconcile(a, job);
    const again = await createRun(a, [{ target: 'customers', rows }]);
    expect(await execute(a, again)).toBe('completed');
    expect(await customersOf(a, tag)).toHaveLength(2);
    await goOn(a, job);
    expect(await customersOf(a, tag)).toHaveLength(2);
    expect(await errorsOf(job)).toEqual({ 1: REVIEW, 2: REVIEW });
    expect(await itemsOf(job)).toHaveLength(0);
  });

  it('variants added to a product an earlier sheet of the same load created come out as created', async () => {
    const tag = uid();
    const head: Data = { name: `Base ${tag}`, sku: `B-${tag}`, base_price: 1_000 };
    const variants = ['S', 'M'].map((size, i) => ({ parent_sku: head.sku, sku: `B-${tag}-${size}`, variant_size: size, base_price: 1_000, stock_quantity: i + 2 }));
    const run = async (store: SpecStore, cut: boolean) => {
      const job = await createRun(store, [{ target: 'products', rows: [head] }, { target: 'products', rows: variants }]);
      if (cut) {
        await kill(store, job, 'products', 'writer', 2);
        expect(await reconcile(store, job)).toBe('partial');
        expect(await goOn(store, job)).toBe('completed');
      } else expect(await execute(store, job)).toBe('completed');
      return summary(job);
    };
    const cut = await run(a, true);
    expect(cut).toEqual(await run(b, false));
    expect(cut.counters).toMatchObject({ created: 3, errors: 0 });
    const [saved] = await productsOf(a, [head]);
    expect(saved.stock_levels.reduce((n: number, s: any) => n + Number(s.quantity_on_hand), 0)).toBe(5);
  });

  // ─── What «Continuar» compares and keeps (u6-17) ──────────────────────────

  it('a variant whose size, or whose name, someone changed before «Continuar» asks for a review', async () => {
    const rows = [1, 2, 3].flatMap((): Data[] => {
      const tag = uid();
      return [
        { name: `Bota ${tag}`, sku: `BT-${tag}`, base_price: 1_000 },
        { parent_sku: `BT-${tag}`, sku: `BT-${tag}-40`, variant_size: '40', base_price: 1_000 },
      ];
    });
    const job = await createRun(a, [{ target: 'products', rows }]);
    await kill(a, job, 'products', 'writer');
    const variant = (row: number) => db().product_variants.findFirstOrThrow({ where: { sku: rows[row].sku, products: { store_id: a.store_id } } });
    await db().product_variants.update({ where: { id: (await variant(1)).id }, data: { attributes: { Talla: '41' } } });
    await db().product_variants.update({ where: { id: (await variant(3)).id }, data: { name: 'Otra bota' } });
    await reconcile(a, job);
    expect(await goOn(a, job)).toBe('completed');
    expect(await errorsOf(job)).toEqual({ 1: REVIEW, 2: REVIEW, 3: REVIEW, 4: REVIEW });
    expect((await itemsOf(job, 'products')).map((i) => i.action)).toEqual(['created']);
  });

  it('a customer whose person type, permission or city someone changed before «Continuar» asks for a review', async () => {
    const tag = `cambia${uid()}`;
    const rows: Data[] = ['Uno', 'Dos', 'Tres', 'Cuatro'].map((first_name) => ({
      first_name, last_name: tag, document_type: 'CC', document_number: digits(), person_type: 'NATURAL', contact_consent: 'Sí', address_line_1: 'Calle 1 # 2-3', city: 'Bogotá',
    }));
    const job = await createRun(a, [{ target: 'customers', rows }]);
    await kill(a, job, 'customers', 'writer');
    const saved = await customersOf(a, tag);
    const of = (name: string) => saved.find((p) => p.first_name === name);
    expect(saved).toHaveLength(4);
    await db().users.update({ where: { id: of('Uno').id }, data: { person_type: 'JURIDICA' } });
    await db().store_users.updateMany({ where: { user_id: of('Dos').id }, data: { whatsapp_consent: 'opted_out' } });
    await db().addresses.updateMany({ where: { user_id: of('Tres').id }, data: { city: 'Cali' } });
    await reconcile(a, job);
    expect(await goOn(a, job)).toBe('completed');
    expect(await errorsOf(job)).toEqual({ 1: REVIEW, 2: REVIEW, 3: REVIEW });
    expect((await itemsOf(job)).map((i) => i.entity_id)).toEqual([of('Cuatro').id]);
  });

  it('a row that only adds another address to a customer of an earlier page comes out as updated, cut or not', async () => {
    pageSize('customers', 1);
    const tag = `sede${uid()}`;
    const base = { first_name: 'Sara', last_name: tag, document_type: 'CC', document_number: digits() };
    const rows: Data[] = [{ ...base, address_line_1: 'Calle 1 # 2-3', city: 'Bogotá' }, { ...base, address_line_1: 'Carrera 9 # 8-7', city: 'Cali' }];
    const run = async (store: SpecStore, cut: boolean) => {
      const job = await createRun(store, [{ target: 'customers', rows }]);
      if (cut) {
        await kill(store, job, 'customers', 'writer', 2);
        await reconcile(store, job);
        expect(await goOn(store, job)).toBe('completed');
      } else expect(await execute(store, job)).toBe('completed');
      const [saved, ...others] = await customersOf(store, tag);
      expect(others).toEqual([]);
      expect(saved.addresses.map((address: any) => address.city).sort()).toEqual(['Bogotá', 'Cali']);
      return (await runOf(job)).counters;
    };
    const cut = await run(a, true);
    expect(cut).toEqual(await run(b, false));
    expect(cut).toMatchObject({ created: 1, updated: 1, skipped: 0, errors: 0 });
  });

  it('two rows of one page that bring two addresses of one new customer: both are saved, cut or not (u5-23)', async () => {
    const tag = `dos${uid()}`;
    const base = { first_name: 'Sara', last_name: tag, document_type: 'CC', document_number: digits() };
    const rows: Data[] = [{ ...base, address_line_1: 'Calle 1 # 2-3', city: 'Bogotá' }, { ...base, address_line_1: 'Carrera 9 # 8-7', city: 'Cali' }];
    for (const [store, cut] of [[a, true], [b, false]] as const) {
      const job = await createRun(store, [{ target: 'customers', rows }]);
      if (cut) {
        await kill(store, job, 'customers', 'writer', 1);
        await reconcile(store, job);
        expect(await goOn(store, job)).toBe('completed');
      } else expect(await execute(store, job)).toBe('completed');
      const [saved, ...others] = await customersOf(store, tag);
      expect(others).toEqual([]);
      expect(saved.addresses.map((address: any) => address.city).sort()).toEqual(['Bogotá', 'Cali']);
      expect((await runOf(job)).counters).toMatchObject({ created: 1, updated: 1, skipped: 0, errors: 0 });
    }
  });

  it('an update cut after the writer keeps in `before` what the product said, not what the first attempt left', async () => {
    const tag = uid();
    const product = await db().products.create({
      data: { store_id: a.store_id, name: `Vieja ${tag}`, slug: `vieja-${tag}`.toLowerCase(), sku: `V-${tag}`, base_price: 1_000, cost_price: 400, state: 'active' },
    });
    const variant = await db().product_variants.create({ data: { product_id: product.id, sku: `V-${tag}-S`, name: 'S', attributes: { Talla: 'S' }, price_override: 1_100 } });
    const rows: Data[] = [
      { name: `Nueva ${tag}`, sku: `V-${tag}`, base_price: 2_000 },
      { parent_sku: `V-${tag}`, sku: `V-${tag}-S`, variant_size: 'S', base_price: 2_100 },
      { parent_sku: `V-${tag}`, sku: `V-${tag}-M`, variant_size: 'M', base_price: 2_200 },
    ];
    const job = await createRun(a, [{ target: 'products', rows }]);
    await db().import_tables.updateMany({ where: { run_id: job.run_id }, data: { movement: 'upsert' } });
    const [first] = await rowsOf(job);
    await db().import_staging_rows.updateMany({ where: { run_id: job.run_id }, data: { action: 'update', existing_id: product.id, group_key: first.group_key } });
    await kill(a, job, 'products', 'writer');
    expect(Number((await db().products.findUnique({ where: { id: product.id } })).base_price)).toBe(2_000);
    expect((await markOf(job))[0].originals.products[product.id]).toMatchObject({ name: `Vieja ${tag}` });
    await reconcile(a, job);
    expect(await goOn(a, job)).toBe('completed');
    const [item] = await itemsOf(job, 'products');
    expect(item).toMatchObject({ action: 'updated', entity_id: product.id, before: { name: `Vieja ${tag}` }, after: { name: `Nueva ${tag}` } });
    expect(Number(item.before.base_price)).toBe(1_000);
    const variants = await itemsOf(job, 'product_variants');
    expect(variants.map((i) => [i.entity_id === variant.id, i.action, i.before && Number(i.before.price_override)])).toEqual([
      [true, 'updated', 1_100],
      [false, 'created', null],
    ]);
    expect(await markOf(job)).toEqual([null]);
  });

  it('cut twice, and a page that fails on its own is tried again: still one of each', async () => {
    const rows = catalogue();
    const job = await createRun(a, [{ target: 'products', rows }]);
    await kill(a, job, 'products', 'writer');
    await reconcile(a, job);
    await db().import_runs.update({ where: { id: job.run_id }, data: { status: 'queued', apply_job_id: JOB } });
    await kill(a, job, 'products', 'commit');
    expect((await markOf(job))[0].at).toHaveLength(2);
    await reconcile(a, job);
    // This time the connection drops after the writer: the runner goes on by itself.
    const clock = jest.spyOn(SystemImportApplyClock.prototype, 'sleep').mockResolvedValue(undefined);
    let drops = 1;
    const real = ImportApplyRepository.prototype.addCounters;
    jest.spyOn(ImportApplyRepository.prototype, 'addCounters').mockImplementation(async function (this: any, ...args: any[]) {
      if (drops-- > 0) throw Object.assign(new Error('Connection terminated'), { code: 'P1017' });
      return (real as any).apply(this, args);
    });
    expect(await goOn(a, job)).toBe('completed');
    expect(clock).toHaveBeenCalledTimes(1);
    await checkProducts(a, rows);
    expect((await runOf(job)).counters).toMatchObject({ created: rows.length, errors: 0 });
    expect(await itemsOf(job, 'products')).toHaveLength(5);
  });

  // ─── What counts as applied ───────────────────────────────────────────────

  it('a cut that only left categories is «partial», never ready', async () => {
    const rows = catalogue();
    const job = await createRun(a, [{ target: 'products', rows }]);
    await kill(a, job, 'products', 'catalogue');
    expect(await productsOf(a, rows)).toHaveLength(0);
    expect(await itemsOf(job, 'categories')).toHaveLength(3);
    expect(await reconcile(a, job)).toBe('partial');
    expect(await runOf(job)).toMatchObject({ status: 'partial', completed_at: expect.any(Date), undo_until: expect.any(Date) });
  });

  it('the writer rejects every product after the categories: the load ends and can be undone', async () => {
    const rows = catalogue();
    const job = await createRun(a, [{ target: 'products', rows }]);
    jest.spyOn(handlerOf('products'), 'applyPage').mockImplementation(async (page) =>
      page.map((row) => ({ row_id: BigInt(row.id), status: 'error', error: { code: 'writer_failed', message: 'no' } })) as any,
    );
    expect(await execute(a, job)).toBe('completed');
    expect(await itemsOf(job, 'categories')).toHaveLength(3);
    expect(await runOf(job)).toMatchObject({ status: 'completed', failure_code: null, completed_at: expect.any(Date), undo_until: expect.any(Date) });
  });

  it('a target that cannot recognise its records does not write the page again', async () => {
    const handler = handlerOf('customers') as any;
    const tag = `sin${uid()}`;
    const job = await createRun(a, [{ target: 'customers', rows: [{ first_name: 'Olga', last_name: tag }] }]);
    await kill(a, job, 'customers', 'writer');
    await reconcile(a, job);
    const adopt = handler.adoptCreated;
    handler.adoptCreated = undefined;
    try {
      await goOn(a, job);
    } finally {
      delete handler.adoptCreated;
    }
    expect(handler.adoptCreated).toBe(adopt);
    expect(await errorsOf(job)).toEqual({ 1: REVIEW });
    expect(await customersOf(a, tag)).toHaveLength(1);
  });

  // ─── Pages of another size (u6-33) ────────────────────────────────────────

  describe('a load that started with pages of 100 goes on with pages of 50', () => {
    const goods = (n: number, tag = uid()): Data[] =>
      Array.from({ length: n }, (_, i) => ({ name: `Página ${tag} ${i + 1}`, sku: `G-${tag}-${i + 1}`, base_price: 9_000, cost_price: 4_000, stock_quantity: 5 }));
    const stockOf = async (rows: Data[]) =>
      (await productsOf(a, rows)).map((p) => p.stock_levels.reduce((sum: number, s: any) => sum + Number(s.quantity_on_hand), 0));
    /** Cut as the version with pages of 100 left it: the 100 products written, none with its item. */
    async function cutPageOf100(rows: Data[]) {
      const job = await createRun(a, [{ target: 'products', rows }]);
      const real = ImportApplyRepository.prototype.pageGroups;
      const old = jest.spyOn(ImportApplyRepository.prototype, 'pageGroups').mockImplementation(function (this: any, ...args: any[]) {
        return (real as any).apply(this, [...args.slice(0, 5), 100]);
      });
      await kill(a, job, 'products', 'writer');
      old.mockRestore();
      expect((await markOf(job))[0].missing).toHaveLength(100);
      expect(await productsOf(a, rows)).toHaveLength(100);
      expect(await reconcile(a, job)).toBe('partial');
      return job;
    }

    it('«Continuar»: 150 products, once each, all with their stock', async () => {
      const rows = goods(150);
      const job = await cutPageOf100(rows);
      const before = (await productsOf(a, rows)).map((p) => p.id);
      expect(await goOn(a, job)).toBe('completed');
      expect(await stockOf(rows)).toEqual(rows.map(() => 5));
      const saved = (await productsOf(a, rows)).map((p) => p.id);
      expect(saved).toEqual(expect.arrayContaining(before));
      expect((await itemsOf(job, 'products')).map((i) => i.entity_id).sort()).toEqual([...saved].sort());
      expect(await db().inventory_adjustments.count({ where: { product_id: { in: saved } } })).toBe(150);
      expect(await errorsOf(job)).toEqual({});
      expect(await markOf(job)).toEqual([null]);
      expect((await runOf(job)).counters).toMatchObject({ created: 150, errors: 0 });
    });

    it('cut again after the first 50: what is left of the page is recognised as «Deshacer» does', async () => {
      const rows = goods(100);
      const job = await cutPageOf100(rows);
      await db().import_runs.update({ where: { id: job.run_id }, data: { status: 'queued', apply_job_id: JOB } });
      // Nothing is left for the writer (all of it is adopted): the cut falls on the commit of page 2.
      await kill(a, job, 'products', 'commit', 2);
      expect((await markOf(job))[0].missing).toHaveLength(50);
      expect(await itemsOf(job, 'products')).toHaveLength(50);
      expect(await reconcile(a, job)).toBe('partial');

      const pages = new PrismaImportRevertInterruptedPages(new ImportApplyRepository(), registry);
      const seen = await inStore(a, () => db().$transaction((tx: any) => pages.adopt(tx, job, { settle: true, now: new Date() }), { timeout: 60_000 }));
      expect(seen).toEqual({ adopted: 50, unrecognised: 0, gone: 0, notices: [] });
      const saved = (await productsOf(a, rows)).map((p) => p.id);
      expect((await itemsOf(job, 'products')).map((i) => i.entity_id).sort()).toEqual([...saved].sort());
      expect((await stockOf(rows)).reduce((sum, n) => sum + n, 0)).toBe(250);
    });
  });

  // ─── The windows around the page ──────────────────────────────────────────

  it('a supplier someone creates between the check and the writer is «Ya existe», not a second one', async () => {
    const tag = uid();
    const rows = companies(tag);
    const job = await createRun(a, [{ target: 'suppliers', rows }]);
    const repo = new ImportApplyRepository();
    const tx = new PrismaImportApplyTransactions(prisma);
    const run = tx.run.bind(tx);
    let marked = false;
    const save = repo.saveTable.bind(repo);
    repo.saveTable = async (client, storeId, runId, tableId, data) => {
      await save(client, storeId, runId, tableId, data);
      if (data.page_mark) marked = true;
    };
    tx.run = async (fn, options) => {
      const out = await run(fn, options);
      if (marked) {
        marked = false;
        // Same NIT with another code: nothing else would stop it.
        await db().suppliers.create({ data: { organization_id: a.organization_id, store_id: a.store_id, name: `Otro ${tag}`, code: `X-${tag}`, tax_id: rows[0].tax_id } });
      }
      return out;
    };
    expect(await execute(a, job, tx, repo)).toBe('completed');
    const [first, ...rest] = await rowsOf(job);
    expect(first).toMatchObject({ action: 'skip', status: 'warning', matched_by: 'nit' });
    expect(rest.every((r) => r.status === 'valid')).toBe(true);
    expect(await db().suppliers.count({ where: { organization_id: a.organization_id, tax_id: rows[0].tax_id } })).toBe(1);
    expect(await itemsOf(job, 'suppliers')).toHaveLength(3);
  });

  it('products another operation holds do not stretch the page past its 15 s: they stay without stock and say so', async () => {
    const tag = uid();
    const rows = Array.from({ length: 12 }, (_, i) => ({ name: `Ocupado ${tag} ${i}`, sku: `O-${tag}-${i}`, base_price: 1_000, stock_quantity: 2 }));
    const job = await createRun(a, [{ target: 'products', rows }]);
    const service = app.get(InventoryAdjustmentsService, { strict: false });
    const real = service.createAdjustmentInTransaction.bind(service);
    let free: () => void = () => undefined;
    let sale: Promise<unknown> | undefined;
    jest.spyOn(service, 'createAdjustmentInTransaction').mockImplementation(async (...args: any[]) => {
      const lock = 'SELECT "id" FROM "products" WHERE "store_id" = $1 AND "sku" LIKE $2 AND "sku" <> $3 ORDER BY "id" FOR UPDATE';
      if (!sale) {
        // A long sale takes every product but the first.
        await new Promise<void>((locked, failed) => {
          sale = db().$transaction(
            async (other: any) => {
              await other.$queryRawUnsafe(lock, a.store_id, `O-${tag}-%`, rows[0].sku);
              locked();
              await new Promise<void>((resolve) => (free = resolve));
            },
            { timeout: 120_000 },
          );
          sale?.catch(failed);
        });
      }
      const tx = args.find((arg) => arg?.$executeRawUnsafe);
      const dto = args.find((arg) => arg && typeof arg === 'object' && 'product_id' in arg);
      await tx.$queryRawUnsafe('SELECT "id" FROM "products" WHERE "id" = $1 FOR UPDATE', dto.product_id);
      return (real as any)(...args);
    });
    const started = Date.now();
    try {
      expect(await execute(a, job)).toBe('completed');
    } finally {
      free();
      await sale;
    }
    // The page and, once it commits, the four rounds for what is still held (u5-37, u5-32): each one under its 15 s.
    expect(Date.now() - started).toBeLessThan(5 * 15_000);
    const notices = (await rowsOf(job)).map((r) => ((r.errors as any[]) ?? []).map((e) => e.reason));
    expect(notices).toEqual([[], ...Array.from({ length: 11 }, () => ['stock_busy'])]);
    expect(await itemsOf(job, 'products')).toHaveLength(12);
    expect(await itemsOf(job, 'inventory_adjustments')).toHaveLength(1);
  });

  it('many short waits do not add up past the 15 s of the page either: what did not fit goes in right after it (u5-37)', async () => {
    const tag = uid();
    const rows = Array.from({ length: 12 }, (_, i) => ({ name: `Lento ${tag} ${i}`, sku: `L-${tag}-${i}`, base_price: 1_000, stock_quantity: 2 }));
    const job = await createRun(a, [{ target: 'products', rows }]);
    const service = app.get(InventoryAdjustmentsService, { strict: false });
    const real = service.createAdjustmentInTransaction.bind(service);
    // Each wait is under the limit of one lock; the twelve take 18 s.
    jest.spyOn(service, 'createAdjustmentInTransaction').mockImplementation(async (...args: any[]) => {
      await args.find((arg) => arg?.$executeRawUnsafe).$queryRawUnsafe('SELECT 1 AS ok FROM pg_sleep(1.5)');
      return (real as any)(...args);
    });
    const started = Date.now();
    expect(await execute(a, job)).toBe('completed');
    // Past its 15 s the transaction would die and the whole page would be tried again: 15 s more.
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(await itemsOf(job, 'products')).toHaveLength(12);
    // Two transactions, none cut: the page and the stock it had no time for, each product once.
    const loaded = await itemsOf(job, 'inventory_adjustments');
    expect(loaded).toHaveLength(12);
    expect(new Set(loaded.map((item) => item.row_ref)).size).toBe(12);
    expect((await rowsOf(job)).flatMap((r) => (r.errors as any[]) ?? [])).toEqual([]);
  });

  /**
   * Como dueño de una tienda, quiero que si cargué a mano el inventario que
   * faltaba, «Continuar» no lo sume otra vez, aunque la hora del servidor que
   * hizo la carga vaya adelantada.
   */
  it('the server of the load is ahead: what somebody loads by hand right after the page is seen, and its stock does not go in twice (u5-38)', async () => {
    const tag = uid();
    const rows = [1, 2].map((i) => ({ name: `Reloj ${tag} ${i}`, sku: `R-${tag}-${i}`, base_price: 1_000, stock_quantity: 5 }));
    const job = await createRun(a, [{ target: 'products', rows }]);
    const other = await createRun(b, [{ target: 'products', rows }]);
    const service = app.get(InventoryAdjustmentsService, { strict: false });
    const busy = jest.spyOn(service, 'createAdjustmentInTransaction').mockRejectedValue(Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }));
    /** Five minutes ahead of everybody, the database too. */
    class AheadClock extends SystemImportApplyClock {
      override now(): number {
        return Date.now() + 5 * 60_000;
      }
    }
    for (const [store, load] of [[a, job], [b, other]] as const) {
      const repo = new ImportApplyRepository();
      const save = repo.saveTable.bind(repo);
      let page = false;
      repo.saveTable = async (client, storeId, runId, tableId, data) => {
        await save(client, storeId, runId, tableId, data);
        if (data.cursor) page = true;
      };
      /** The worker dies once its page is committed: the rounds for its stock never run. */
      class AfterPage extends PrismaImportApplyTransactions {
        override async run<T>(fn: (tx: ImportApplyDb) => Promise<T>, options: ImportTransactionOptions): Promise<T> {
          if (page) throw new WorkerKilled();
          return super.run(fn, options);
        }
      }
      await execute(store, load, new AfterPage(prisma), repo, new AheadClock()).catch(() => undefined);
    }
    busy.mockRestore();
    const reasons = async (load: ImportApplyJobData) => (await rowsOf(load)).map((r) => ((r.errors as any[]) ?? []).map((e) => e.reason));
    expect([await reasons(job), await reasons(other)]).toEqual([[['stock_busy'], ['stock_busy']], [['stock_busy'], ['stock_busy']]]);
    const stock = async (store: SpecStore) =>
      (await productsOf(store, rows)).map((p) => p.stock_levels.reduce((sum: number, s: any) => sum + Number(s.quantity_on_hand), 0));
    // Loaded by hand in A, and sold: it is all in its movements.
    const [byHand] = await productsOf(a, rows);
    await db().inventory_transactions.createMany({
      data: [['stock_in', 5], ['sale', -5]].map(([type, quantity_change]) => ({ organization_id: a.organization_id, product_id: byHand.id, type, quantity_change })) as any,
    });
    expect(await goOn(a, job)).toBe('completed');
    expect(await goOn(b, other)).toBe('completed');
    expect([await stock(a), await reasons(job)]).toEqual([[0, 5], [['stock_moved'], []]]);
    // The same file in the other store, where nobody touched anything.
    expect([await stock(b), await reasons(other)]).toEqual([[5, 5], [[], []]]);
  });

  // ─── Nobody presses «Continuar» (u6-32) ───────────────────────────────────

  /**
   * Como dueño de una tienda, quiero que una importación que se cortó y que
   * nunca continué se cierre diciendo todo lo que sí se creó, para que su
   * resumen coincida con mi catálogo.
   *
   * Pasos en pantalla: Importar → Cargar → el servidor se cae → la importación
   * queda «Incompleta» → pasan 7 días → el resumen dice cuántos se crearon y
   * cuáles quedaron sin existencias.
   */
  describe('nobody presses «Continuar» and the 7 days pass (u6-32)', () => {
    const DAY = 24 * 3_600_000;
    const at = (days: number) => new Date(Date.now() + days * DAY);

    const control = () => {
      const repo = new ImportApplyRepository();
      const pages = new PrismaImportRevertInterruptedPages(repo, registry);
      const none = {} as any;
      return new ImportRunControlService(none, new PrismaImportApplyTransactions(prisma), repo, none, none, none, none, pages, none, none);
    };
    /** The hourly pass, `days` from now, over every store. */
    const sweep = (days = 8) => {
      const owned = { get: (token: unknown) => (token === ImportRunControlService ? control() : { purgeUnused: async () => 0 }) };
      return new ImportRetentionService(prisma, owned as any).sweep(at(days));
    };
    const failuresOf = (summary: { errors: string[] }, job: ImportApplyJobData) => summary.errors.filter((e) => e.includes(job.public_id));

    /** A load cut in `page`, left `partial`. */
    async function abandoned(store: SpecStore, target: ImportTargetKey, rows: Data[], page = 1, written?: number) {
      const job = await createRun(store, [{ target, rows }]);
      await db().import_tables.updateMany({
        where: { run_id: job.run_id },
        data: { row_ledger: { received: rows.length, first_row: 1, last_row: rows.length, discarded: [] } },
      });
      await kill(store, job, target, 'writer', page, written);
      expect(await reconcile(store, job)).toBe('partial');
      return job;
    }
    const goods = (n: number, tag = uid()): Data[] =>
      Array.from({ length: n }, (_, i) => ({ name: `Artículo ${tag} ${i + 1}`, sku: `A-${tag}-${i + 1}`, base_price: 9_000, cost_price: 4_000, stock_quantity: 5 }));

    /** What the store has, counted apart from the import. */
    const books = async ({ store_id }: SpecStore) => ({
      products: await db().products.count({ where: { store_id } }),
      levels: Number((await db().stock_levels.aggregate({ where: { products: { store_id } }, _sum: { quantity_on_hand: true } }))._sum.quantity_on_hand),
      adjustments: await db().inventory_adjustments.count({ where: { products: { store_id } } }),
      entries: await db().accounting_entries.count({ where: { store_id } }),
    });
    const outcomesOf = async (job: ImportApplyJobData): Promise<[number, string, string | null][]> =>
      (await db().import_row_outcomes.findMany({ where: { run_id: job.run_id }, orderBy: { row_number: 'asc' } })).map((r: any) => [r.row_number, r.outcome, r.failure_code]);
    /** Everything the importer keeps of a run. */
    const kept = async (job: ImportApplyJobData): Promise<string> => {
      const parts = [await runOf(job), await rowsOf(job), await itemsOf(job), await markOf(job), await outcomesOf(job)];
      return JSON.stringify(parts, (_key, value) => (typeof value === 'bigint' ? String(value) : value));
    };
    /** The same with one close that failed: only its count is new (the alert of the third one, u6-23). */
    const oneFailure = (before: string): string => {
      const [run, ...rest] = JSON.parse(before);
      expect(run.context).toBeNull();
      return JSON.stringify([{ ...run, context: { auto_close_failures: { job: run.apply_job_id, count: 1 } } }, ...rest]);
    };
    const CLOSED = { status: 'completed', close_reason: 'auto_closed' };

    it('the count ends equal to the catalogue, and nothing is written in the store', async () => {
      pageSize('products', 10);
      const rows = goods(15);
      const job = await abandoned(a, 'products', rows, 2);
      // The defect: 15 products in the store, 10 in the count.
      expect(await productsOf(a, rows)).toHaveLength(15);
      expect((await runOf(job)).tally.total).toMatchObject({ received: 15, outcomes: { created: 10, pending: 5 }, created_without_stock: 0 });
      const other = await abandoned(b, 'products', goods(12), 2);
      await db().import_runs.update({ where: { id: other.run_id }, data: { undo_until: at(20) } });
      const before = { a: await books(a), b: await books(b), other: await kept(other) };

      expect(failuresOf(await sweep(), job)).toEqual([]);

      const run = await runOf(job);
      expect(run).toMatchObject({ ...CLOSED, counters: { created: 15, errors: 0 } });
      expect(run.tally.total).toMatchObject({ received: 15, outcomes: { created: 15, pending: 0, error: 0 }, created_without_stock: 5 });
      expect(run.tally.tables[0].stock_reasons).toEqual({ IMPORT_ROW_INTERRUPTED: 5 });
      expect(await outcomesOf(job)).toEqual(rows.map((_, i) => [i + 1, 'created', i < 10 ? null : 'stock_not_loaded']));
      const saved = await productsOf(a, rows);
      expect((await itemsOf(job, 'products')).map((i) => i.entity_id).sort()).toEqual(saved.map((p) => p.id).sort());
      expect(await markOf(job)).toEqual([null]);
      // The same pass deleted the rows once they had told what they left.
      expect(await rowsOf(job)).toEqual([]);
      // Neither the store nor the import of the other one changed.
      expect({ a: await books(a), b: await books(b), other: await kept(other) }).toEqual(before);
    });

    it('what the writer never reached is still «sin cargar», not created', async () => {
      const rows = goods(5);
      const job = await abandoned(a, 'products', rows, 1, 2);
      await sweep();
      expect(await runOf(job)).toMatchObject({ ...CLOSED, counters: { created: 2 } });
      expect((await outcomesOf(job)).map(([, outcome]) => outcome)).toEqual(['created', 'created', 'pending', 'pending', 'pending']);
      expect(await productsOf(a, rows)).toHaveLength(2);
    });

    it('a record the person changed, or that cannot be told apart, is left to check and never counted as created', async () => {
      const rows = goods(3);
      const job = await abandoned(a, 'products', rows);
      await db().products.updateMany({ where: { store_id: a.store_id, sku: rows[1].sku as string }, data: { base_price: 1 } });
      const tag = `cierre${uid()}`;
      const people = await abandoned(a, 'customers', [{ first_name: 'Gloria', last_name: tag, phone: '3009998877' }, { first_name: 'Hugo', last_name: tag }]);
      await addCustomer(a, { first_name: 'Gloria', last_name: tag, phone: '300 999 8877' });

      const summary = await sweep();

      expect([...failuresOf(summary, job), ...failuresOf(summary, people)]).toEqual([]);
      expect(await outcomesOf(job)).toEqual([[1, 'created', 'stock_not_loaded'], [2, 'error', 'IMPORT_ROW_INTERRUPTED'], [3, 'created', 'stock_not_loaded']]);
      expect(await runOf(job)).toMatchObject({ ...CLOSED, counters: { created: 2, errors: 1 } });
      expect(await itemsOf(job, 'products')).toHaveLength(2);
      expect(await outcomesOf(people)).toEqual([[1, 'error', 'IMPORT_ROW_INTERRUPTED'], [2, 'created', null]]);
      expect(await customersOf(a, tag)).toHaveLength(3);
    });

    it('if recognising fails nothing changes and the rows stay; the others go on and the next pass closes it', async () => {
      const rows = goods(3);
      const job = await abandoned(a, 'products', rows);
      const next = await abandoned(b, 'products', goods(2));
      const before = await kept(job);
      // It fails at the end, with its items already written.
      const real = ImportApplyRepository.prototype.addCounters;
      const spy = jest.spyOn(ImportApplyRepository.prototype, 'addCounters').mockImplementation(async function (this: any, ...args: any[]) {
        if (args[2] === job.run_id) throw new Error('sin conexión');
        return (real as any).apply(this, args);
      });

      expect(failuresOf(await sweep(), job)).toEqual([`close run=${job.public_id}: sin conexión`]);
      expect(await kept(job)).toBe(oneFailure(before));
      expect((await runOf(job)).status).toBe('partial');
      expect(await rowsOf(job)).toHaveLength(3);
      expect(await runOf(next)).toMatchObject({ ...CLOSED, counters: { created: 2 } });

      spy.mockRestore();
      expect(failuresOf(await sweep(), job)).toEqual([]);
      expect(await runOf(job)).toMatchObject({ ...CLOSED, counters: { created: 3 } });
      expect(await rowsOf(job)).toEqual([]);
    });

    /** Suppliers of the store with their address, and how many addresses it has. */
    const supplierBook = async ({ organization_id }: SpecStore) => ({
      suppliers: JSON.stringify(await db().suppliers.findMany({ where: { organization_id }, include: { addresses: true }, orderBy: { id: 'asc' } })),
      addresses: await db().addresses.count({ where: { organization_id } }),
    });

    it('suppliers: the ones the cut page created are recognised, half an address included, and nothing is written in the store (u5-23)', async () => {
      const tag = `prov${uid()}`;
      const rows = [
        ...companies(tag),
        { name: `Proveedor ${tag} Cinco`, code: `V-${tag}`, city: 'Medellín' },
        { name: `Proveedor ${tag} Seis`, code: `S-${tag}`, address_line1: 'Calle 9' },
      ];
      const job = await abandoned(a, 'suppliers', rows);
      const before = await supplierBook(a);

      expect(failuresOf(await sweep(), job)).toEqual([]);

      expect(await runOf(job)).toMatchObject({ ...CLOSED, counters: { created: 6, errors: 0 } });
      expect((await outcomesOf(job)).map(([, outcome]) => outcome)).toEqual(Array(6).fill('created'));
      expect(await itemsOf(job, 'suppliers')).toHaveLength(6);
      expect(await rowsOf(job)).toEqual([]);
      expect(await supplierBook(a)).toEqual(before);
    });

    it('suppliers: a read that fails while recognising leaves the import partial with its rows, and the next pass closes it (u5-23)', async () => {
      const rows = companies(`lee${uid()}`);
      const job = await abandoned(a, 'suppliers', rows);
      const [before, book] = [await kept(job), await supplierBook(a)];
      const spy = jest.spyOn(SuppliersBulkImportHandler.prototype, 'dryRun').mockRejectedValue(new Error('sin conexión'));

      expect(failuresOf(await sweep(), job)).toEqual([`close run=${job.public_id}: sin conexión`]);
      expect(spy).toHaveBeenCalled();
      expect(await kept(job)).toBe(oneFailure(before));
      expect((await runOf(job)).status).toBe('partial');
      expect(await rowsOf(job)).toHaveLength(4);

      spy.mockRestore();
      expect(failuresOf(await sweep(), job)).toEqual([]);
      expect(await runOf(job)).toMatchObject({ ...CLOSED, counters: { created: 4, errors: 0 } });
      expect(await supplierBook(a)).toEqual(book);
    });

    it('suppliers: what the writer rejects as a business rule is still left to check (u5-23)', async () => {
      const job = await abandoned(a, 'suppliers', companies(`neg${uid()}`));
      const spy = jest.spyOn(SuppliersBulkImportHandler.prototype, 'dryRun').mockRejectedValue(new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, 'No se puede'));
      expect(failuresOf(await sweep(), job)).toEqual([]);
      spy.mockRestore();
      expect((await outcomesOf(job)).map(([, outcome, code]) => [outcome, code])).toEqual(Array(4).fill(['error', 'IMPORT_ROW_INTERRUPTED']));
    });

    it('«Continuar» wins: the close that was waiting changes nothing, and the load ends whole with its stock', async () => {
      const rows = goods(4);
      const job = await abandoned(a, 'products', rows);
      const store = { id: job.run_id, store_id: a.store_id };
      let closing: Promise<boolean> = Promise.resolve(true);
      await db().$transaction(
        async (tx: any) => {
          await tx.import_runs.update({ where: { id: job.run_id }, data: { status: 'queued', apply_job_id: JOB } });
          closing = inStore(a, () => control().closePartial(store, 'auto_closed', at(8)));
          closing.catch(() => undefined);
          for (let i = 0; ; i++) {
            const [{ n }] = await db().$queryRawUnsafe(
              `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%UPDATE%import_runs%'`,
            );
            if (n > 0) break;
            if (i === 200) throw new Error('the close never waited for the run');
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        },
        { timeout: 60_000 },
      );
      expect(await closing).toBe(false);
      expect(await itemsOf(job)).toEqual([]);
      expect(await markOf(job)).not.toEqual([null]);

      expect(await execute(a, job)).toBe('completed');
      expect(await runOf(job)).toMatchObject({ close_reason: null, counters: { created: 4 }, tally: { total: { created_without_stock: 0 } } });
      expect((await productsOf(a, rows)).map((p) => Number(p.stock_levels[0].quantity_on_hand))).toEqual([5, 5, 5, 5]);
    });

    it('a table that ended as failed already left its rows to check: the close does not touch them', async () => {
      const job = await abandoned(a, 'products', goods(2));
      await db().import_tables.updateMany({ where: { run_id: job.run_id }, data: { status: 'failed' } });
      const [mark, outcomes, { counters }] = [await markOf(job), await outcomesOf(job), await runOf(job)];
      await sweep();
      expect(await runOf(job)).toMatchObject({ ...CLOSED, counters });
      expect(await outcomesOf(job)).toEqual(outcomes);
      expect(await markOf(job)).toEqual(mark);
      expect(await itemsOf(job)).toEqual([]);
    });

    /**
     * Como dueño, quiero que si una actualización de proveedores se cortó y
     * nunca la continué, el resumen diga cuáles alcanzaron a cambiar y no
     * quede guardado ningún dato personal de ellos.
     */
    describe('a page that only updates (u6-34)', () => {
      const before = (tag: string, i: number) => ({
        name: `Proveedor ${tag} ${i}`, code: `P${i}-${tag}`, tax_id: `90${digits().slice(-7)}`, document_type: 'NIT',
        email: `viejo-${i}-${tag}@harness.test`.toLowerCase(), phone: `601${digits().slice(-7)}`, bank_name: 'Banco Uno', bank_account_number: `11-${digits()}`,
      });
      /** `n` suppliers of the store and a file that changes them, cut with `written` of them changed. */
      async function cutUpdate(store: SpecStore, n: number, written?: number) {
        const tag = uid();
        const old: any[] = [];
        for (let i = 1; i <= n; i += 1) old.push(await db().suppliers.create({ data: { organization_id: store.organization_id, store_id: store.store_id, ...before(tag, i) } }));
        const rows: Data[] = old.map((s, i) => ({ code: s.code, name: s.name, email: `nuevo-${i}-${tag}@harness.test`.toLowerCase(), phone: `300${digits().slice(-7)}`, bank_account_number: `22-${digits()}` }));
        const job = await createRun(store, [{ target: 'suppliers', rows }]);
        await db().import_tables.updateMany({
          where: { run_id: job.run_id },
          data: { movement: 'upsert', row_ledger: { received: n, first_row: 1, last_row: n, discarded: [] } },
        });
        for (const [i, row] of (await rowsOf(job)).entries()) await db().import_staging_rows.update({ where: { id: row.id }, data: { action: 'update', existing_id: old[i].id } });
        await kill(store, job, 'suppliers', 'writer', 1, written);
        expect(await reconcile(store, job)).toBe('partial');
        const secrets = old.flatMap((s) => [s.tax_id, s.email, s.phone, s.bank_account_number]);
        return { job, old, rows, secrets };
      }
      const suppliersOf = (old: any[]): Promise<any[]> => db().suppliers.findMany({ where: { id: { in: old.map((s) => s.id) } }, orderBy: { id: 'asc' } });
      const leaked = async (job: ImportApplyJobData, secrets: string[]) => {
        const text = JSON.stringify(await markOf(job));
        return secrets.filter((value) => text.includes(value));
      };

      it('at the deadline the page is recognised and nothing personal stays in its mark', async () => {
        const { job, old, rows, secrets } = await cutUpdate(a, 4, 2);
        const other = await cutUpdate(b, 2);
        await db().import_runs.update({ where: { id: other.job.run_id }, data: { undo_until: at(20) } });
        expect(await leaked(job, secrets)).toEqual(secrets);
        const [stored, untouched] = [await suppliersOf(old), await kept(other.job)];

        expect(failuresOf(await sweep(), job)).toEqual([]);

        expect(await runOf(job)).toMatchObject({ ...CLOSED, counters: { created: 0, updated: 2, errors: 0 } });
        expect((await outcomesOf(job)).map(([, outcome]) => outcome)).toEqual(['updated', 'updated', 'pending', 'pending']);
        expect((await itemsOf(job)).map((i) => [i.entity, i.entity_id, i.action, i.before])).toEqual(old.slice(0, 2).map((s) => ['suppliers', s.id, 'updated', null]));
        expect(await leaked(job, [...secrets, ...rows.flatMap((r) => [r.email, r.phone, r.bank_account_number] as string[])])).toEqual([]);
        expect(JSON.stringify(await markOf(job))).not.toContain('originals');
        expect(await rowsOf(job)).toEqual([]);
        // The close writes nothing in the store, nor in the import of the other one.
        expect(await suppliersOf(old)).toEqual(stored);
        const now = JSON.parse(await kept(other.job));
        expect(now[3]).toEqual(JSON.parse(untouched)[3]);
        expect((await runOf(other.job)).status).toBe('partial');
      });

      it('closed before its deadline, the items say what each supplier was, so the undo gives it back', async () => {
        const { job, old, rows } = await cutUpdate(a, 3, 2);
        // Somebody changed the second one after the cut.
        await db().suppliers.update({ where: { id: old[1].id }, data: { phone: '6019999999' } });
        expect(await inStore(a, () => control().closePartial({ id: job.run_id, store_id: a.store_id }, 'auto_closed', at(8)))).toBe(true);
        const items = await itemsOf(job);
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
          entity: 'suppliers', entity_id: old[0].id, action: 'updated', undo_mode: 'best_effort', after_hash: expect.any(String),
          before: { email: old[0].email, phone: old[0].phone, bank_account_number: old[0].bank_account_number, tax_id: old[0].tax_id },
          after: { email: rows[0].email, phone: rows[0].phone, bank_account_number: rows[0].bank_account_number, tax_id: old[0].tax_id },
        });
        expect((await outcomesOf(job)).map(([, ...rest]) => rest)).toEqual([['updated', null], ['error', 'IMPORT_ROW_INTERRUPTED'], ['pending', null]]);
      });

      it('a supplier somebody turned off after the cut is not adopted: with no item, the undo cannot turn it on again (u3-22)', async () => {
        const { job, old } = await cutUpdate(a, 2, 2);
        await db().suppliers.update({ where: { id: old[1].id }, data: { state: 'inactive' } });
        expect(await inStore(a, () => control().closePartial({ id: job.run_id, store_id: a.store_id }, 'auto_closed', at(8)))).toBe(true);
        expect((await itemsOf(job)).map((i) => i.entity_id)).toEqual([old[0].id]);
        expect((await outcomesOf(job)).map(([, ...rest]) => rest)).toEqual([['updated', null], ['error', 'IMPORT_ROW_INTERRUPTED']]);
        expect((await suppliersOf(old)).map((s) => s.state)).toEqual(['active', 'inactive']);
      });

      it('within its deadline «Continuar» goes on as always: every supplier changes and `before` is the one of the first attempt', async () => {
        const { job, old, rows, secrets } = await cutUpdate(a, 3, 2);
        // Eight days after it was created it loses its headers; it can still be continued.
        await db().import_runs.update({ where: { id: job.run_id }, data: { created_at: at(-8), undo_until: at(2) } });
        expect(failuresOf(await sweep(0), job)).toEqual([]);
        expect(await leaked(job, secrets)).toEqual(secrets);
        expect(await goOn(a, job)).toBe('completed');
        expect((await suppliersOf(old)).map((s) => s.email)).toEqual(rows.map((r) => r.email));
        expect((await itemsOf(job)).map((i) => [i.entity_id, i.action, i.before.phone])).toEqual(old.map((s) => [s.id, 'updated', s.phone]));
        expect((await runOf(job)).counters).toMatchObject({ created: 0, updated: 3, errors: 0 });
        expect(await markOf(job)).toEqual([null]);
      });

      it('«Continuar» without the permission any more: the rows the page may have changed ask for a review, and the undo counts them (u6-29)', async () => {
        const { job, old, rows } = await cutUpdate(a, 3, 2);
        granted = ['store:imports:use'];
        await goOn(a, job);
        expect((await runOf(job)).counters).toMatchObject({ created: 0, updated: 0, errors: 3 });
        const { page_mark } = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id } });
        const marked = new Set<number>(page_mark.updates);
        expect(marked.size).toBeGreaterThanOrEqual(2);
        // The suppliers were in the store: the notice does not say they were being created.
        expect(Object.values(await errorsOf(job)).filter((message) => message === REVIEW)).toHaveLength(marked.size);
        expect(REVIEW).toContain('mientras se guardaba');
        for (const row of await rowsOf(job)) {
          const { code } = row.errors.at(-1);
          expect([row.row_number, code]).toEqual([row.row_number, marked.has(Number(row.id)) ? 'IMPORT_ROW_INTERRUPTED' : 'SYS_FORBIDDEN_001']);
        }
        const toCheck = await new PrismaImportRevertInterruptedPages(new ImportApplyRepository(), registry).toCheck(db(), a.store_id, job.run_id);
        expect(toCheck).toBe(marked.size);
        // The two the page changed stay changed: that is what the row asks to check.
        expect((await suppliersOf(old)).map((s, i) => s.email === rows[i].email)).toEqual([true, true, false]);
      });

      it('products: the ones the page changed come out as updated, and the variant it added as created', async () => {
        const tag = uid();
        const product = await db().products.create({
          data: { store_id: a.store_id, name: `Vieja ${tag}`, slug: `vieja-${tag}`.toLowerCase(), sku: `V-${tag}`, base_price: 1_000, cost_price: 400, state: 'active' },
        });
        const still = await db().products.create({
          data: { store_id: a.store_id, name: `Quieta ${tag}`, slug: `quieta-${tag}`.toLowerCase(), sku: `Q-${tag}`, base_price: 1_000, state: 'active' },
        });
        const rows: Data[] = [
          { name: `Nueva ${tag}`, sku: `V-${tag}`, base_price: 2_000 },
          { parent_sku: `V-${tag}`, sku: `V-${tag}-M`, variant_size: 'M', base_price: 2_200 },
          { name: `Movida ${tag}`, sku: `Q-${tag}`, base_price: 3_000 },
        ];
        const job = await createRun(a, [{ target: 'products', rows }]);
        await db().import_tables.updateMany({ where: { run_id: job.run_id }, data: { movement: 'upsert', row_ledger: { received: 3, first_row: 1, last_row: 3, discarded: [] } } });
        const [first, second, third] = await rowsOf(job);
        await db().import_staging_rows.updateMany({ where: { id: { in: [first.id, second.id] } }, data: { action: 'update', existing_id: product.id, group_key: first.group_key } });
        await db().import_staging_rows.updateMany({ where: { id: third.id }, data: { action: 'update', existing_id: still.id } });
        await kill(a, job, 'products', 'writer', 1, 2);
        expect(await reconcile(a, job)).toBe('partial');
        expect(await inStore(a, () => control().closePartial({ id: job.run_id, store_id: a.store_id }, 'auto_closed', at(8)))).toBe(true);
        expect((await outcomesOf(job)).map(([, outcome]) => outcome)).toEqual(['updated', 'created', 'pending']);
        const [item] = await itemsOf(job, 'products');
        expect(item).toMatchObject({ action: 'updated', entity_id: product.id, before: { name: `Vieja ${tag}` }, after: { name: `Nueva ${tag}` } });
        expect((await itemsOf(job, 'product_variants')).map((i) => i.action)).toEqual(['created']);
      });

      describe('the tax of the products of a cut page (u2-14)', () => {
        const TAX = 'tax_not_approved';
        /** All the load asks for (the sheet has a stock column), without approving taxes. */
        const LOADS = ['store:imports:use', 'store:products:create', 'store:products:update', 'store:inventory:adjustments:create'];
        async function taxed(store: SpecStore) {
          const settings = { fiscal_data: { tax_regime: 'COMUN', tax_responsibilities: ['O-48'] } };
          await db().store_settings.upsert({ where: { store_id: store.store_id }, create: { store_id: store.store_id, settings }, update: { settings } });
          const tag = uid();
          const make = (name: string, tax_type: string, rate: number) =>
            db().tax_categories.create({
              data: { store_id: store.store_id, organization_id: store.organization_id, name: `${name} ${tag}`, tax_type, tax_rates: { create: { store_id: store.store_id, name, rate } } },
            });
          return { inc: await make('INC', 'inc', 0.08), iva: await make('IVA', 'iva', 0.19) };
        }
        /** Products with INC, excluded of IVA, and a sheet that gives each a new price (or the one it has) and the IVA; cut after the writer. */
        async function cutTaxes(store: SpecStore, n: number, permissions: typeof granted, { price = 2_000, cut = 'writer' as Cut } = {}) {
          const { inc, iva } = await taxed(store);
          const tag = uid();
          const old: any[] = [];
          for (let i = 1; i <= n; i += 1) {
            old.push(
              await db().products.create({
                data: {
                  store_id: store.store_id, name: `Con impuesto ${tag} ${i}`, slug: `imp-${tag}-${i}`.toLowerCase(), sku: `I-${tag}-${i}`, base_price: 1_000, state: 'active',
                  iva_excluded: true, product_tax_assignments: { create: { tax_category_id: inc.id, is_inclusive: true } },
                },
              }),
            );
          }
          const job = await createRun(store, [{ target: 'products', rows: old.map((p) => ({ name: p.name, sku: p.sku, base_price: price, tax_category_names: iva.name })) }]);
          await db().import_tables.updateMany({ where: { run_id: job.run_id }, data: { movement: 'upsert', row_ledger: { received: n, first_row: 1, last_row: n, discarded: [] } } });
          for (const [i, row] of (await rowsOf(job)).entries()) await db().import_staging_rows.update({ where: { id: row.id }, data: { action: 'update', existing_id: old[i].id } });
          granted = permissions;
          await kill(store, job, 'products', cut);
          expect(await reconcile(store, job)).toBe('partial');
          return { job, old, inc, iva };
        }
        const close = (store: SpecStore, job: ImportApplyJobData) =>
          inStore(store, () => control().closePartial({ id: job.run_id, store_id: store.store_id }, 'auto_closed', at(8)));
        const taxOf = async (id: number) => {
          const found = await db().products.findUniqueOrThrow({ where: { id }, include: { product_tax_assignments: true } });
          return [Number(found.base_price), found.iva_excluded, found.product_tax_assignments.map((t: any) => t.tax_category_id)];
        };
        const noticed = async (job: ImportApplyJobData) => (await runOf(job)).tally.total.loaded_with_notice ?? 0;
        /** The notices the close writes, before the staging goes. */
        const watchNotices = () => {
          const spy = jest.spyOn(ImportApplyRepository.prototype, 'addRowNotices');
          return () => spy.mock.calls.flatMap(([, storeId, , notices]) => notices.filter(({ issue }) => issue.code === TAX).map(({ row_id, issue }) => [storeId, row_id, issue.message]));
        };

        it('without the permission: adopted as updated, with the same notice the page nobody cut leaves', async () => {
          const { job, old, inc } = await cutTaxes(a, 2, LOADS);
          const other = await cutTaxes(b, 1, LOADS);
          const [first, second] = await rowsOf(job);
          // «Revisar» had already told the second one: it is not said twice.
          await db().import_staging_rows.update({ where: { id: second.id }, data: { errors: [{ code: TAX, severity: 'warning', message: 'ya' }] } });
          const said = watchNotices();
          expect(await close(a, job)).toBe(true);
          expect((await outcomesOf(job)).map(([, outcome]) => outcome)).toEqual(['updated', 'updated']);
          expect(await Promise.all(old.map((p) => taxOf(p.id)))).toEqual(old.map(() => [2_000, true, [inc.id]]));
          expect(said()).toEqual([[a.store_id, Number(first.id), 'El impuesto no cambió: lo aprueba el dueño o el contador']]);
          expect(await noticed(job)).toBe(2);
          expect([(await runOf(other.job)).status, (await rowsOf(other.job)).flatMap((r) => r.errors ?? [])]).toEqual(['partial', []]);
        });

        it('with the permission the tax did change, and nothing says otherwise', async () => {
          const { job, old, iva } = await cutTaxes(a, 1, 'all');
          const said = watchNotices();
          expect(await close(a, job)).toBe(true);
          expect((await outcomesOf(job)).map(([, outcome]) => outcome)).toEqual(['updated']);
          expect(await taxOf(old[0].id)).toEqual([2_000, false, [iva.id]]);
          expect([said(), await noticed(job)]).toEqual([[], 0]);
        });

        it('only the tax changed and the page was cut before writing: not loaded, and never «lo aprueba el dueño» to who approves it', async () => {
          const { job, old, inc } = await cutTaxes(a, 2, 'all', { price: 1_000, cut: 'mark' });
          // «Revisar» had told the second one that its tax would stay: that one is known.
          const [, second] = await rowsOf(job);
          await db().import_staging_rows.update({ where: { id: second.id }, data: { errors: [{ code: TAX, severity: 'warning', message: 'ya' }] } });
          const said = watchNotices();
          expect(await close(a, job)).toBe(true);
          expect((await outcomesOf(job)).map(([, outcome]) => outcome)).toEqual(['pending', 'unchanged']);
          expect(await Promise.all(old.map((p) => taxOf(p.id)))).toEqual(old.map(() => [1_000, true, [inc.id]]));
          expect([said(), await noticed(job)]).toEqual([[], 1]);
        });

        it('somebody changed «Excluido de IVA» after the cut: that product is left to check, never adopted', async () => {
          const { job, old } = await cutTaxes(a, 2, LOADS);
          await db().products.update({ where: { id: old[1].id }, data: { iva_excluded: false } });
          expect(await close(a, job)).toBe(true);
          expect((await outcomesOf(job)).map(([, ...rest]) => rest)).toEqual([['updated', null], ['error', 'IMPORT_ROW_INTERRUPTED']]);
          expect((await itemsOf(job, 'products')).map((i) => i.entity_id)).toEqual([old[0].id]);
        });
      });
    });
  });
});
