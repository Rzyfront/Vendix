/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('./import-apply.fakes-spec').bullmqDouble());
/** `true`: the stock is written query by query, as before u5-38. */
const mockOneByOne = { on: false };
jest.mock('../../inventory/shared/helpers/stock-batch.helper', () => {
  const real = jest.requireActual('../../inventory/shared/helpers/stock-batch.helper');
  return { ...real, runStockBatch: (tx: any, work: any) => (mockOneByOne.on ? work() : real.runStockBatch(tx, work)) };
});
jest.mock('../adapters/import-fixed-reads', () => {
  const real = jest.requireActual('../adapters/import-fixed-reads');
  return { ...real, rememberFixedReads: (tx: any) => (mockOneByOne.on ? tx : real.rememberFixedReads(tx)) };
});

import * as fs from 'fs';
import * as path from 'path';
import { Client } from 'pg';
import type { TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { Prisma } from '@prisma/client';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { RequestContextService } from '@common/context/request-context.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { InventoryAdjustmentsService } from '../../inventory/adjustments/inventory-adjustments.service';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import { InventoryTransactionsService } from '../../inventory/transactions/inventory-transactions.service';
import type { ImportTransactionOptions } from '../contracts/import-decisions';
import type { MovementKind } from '../contracts/imports-contract';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { FakeRedis, FixedPermissions, ManualSignals } from './import-apply.fakes-spec';
import { bulkImportApp } from './import-apply.module.fakes-spec';
import { ImportApplyLockService } from './import-apply-lock.service';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from './import-apply.providers';
import { ImportApplyRepository, type ImportApplyDb } from './import-apply.repository';
import { ImportApplyRunner } from './import-apply.runner';
import type { ImportApplyHandler, ImportApplyJobData } from './import-apply.types';

/**
 * u6-25 · la carga crea categorías y marcas, y mete el inventario
 * (odd/tasks/importador-universal.md §3.5, §4.2, §5.3.1, §5.3.2, §5.4; D9, D21).
 *
 * Como dueño de una tienda nueva, quiero subir mi Excel de productos con sus
 * categorías, su marca y su «Cantidad» y que al cargar quede todo listo, para
 * vender el mismo día sin crear categorías a mano ni contar el inventario.
 *
 * Pasos en pantalla: Importar → subir el Excel → Revisar («La columna
 * Cantidad es inventario inicial») → Cargar. Productos muestra los 50, en
 * Categorías están las 5 nuevas, cada producto tiene su existencia y en
 * Contabilidad hay un asiento por producto con costo.
 *
 * The REAL `BulkImportModule` graph (products writer, stock writer, events
 * and automatic entries) and the real runner over a disposable Postgres.
 * Every writer commits on its own connection, so rows stay, with unique tags,
 * in the disposable database. Doubles: Redis, queues and permissions.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_db_test \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/apply/import-apply.products.postgres.spec.ts
 */

type Data = Record<string, unknown>;
interface SpecStore {
  organization_id: number;
  store_id: number;
  user_id: number;
}
interface RunOptions {
  /** Movement of «Cantidad» (`null` = nobody chose it). */
  quantity?: MovementKind | null;
  /** Rows the preview left with an error, by index. */
  errors?: number[];
}

const JOB = 'import-apply-u625';
/** 107 with u5-38, 119 reading each fixed row again and 123 with one insert per effect, as before. */
const QUERIES_PER_PRODUCT = 110;
const PARTIAL_INDEXES: string[] =
  fs
    .readFileSync(
      path.resolve(__dirname, '../../../../../prisma/migrations/20270315090000_import_gateway_tables_v2/migration.sql'),
      'utf8',
    )
    .match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? [];

/**
 * The unique numbers of the entries live only in the migrations: without them
 * two entries written at once would repeat a number and still count as two.
 */
const ENTRY_NUMBER_INDEXES: string[] =
  fs
    .readFileSync(
      path.resolve(__dirname, '../../../../../prisma/migrations/20270306090100_drop_legacy_org_unique_indexes/migration.sql'),
      'utf8',
    )
    .match(/CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_[^"]*number[^"]*"[^;]*;/g) ?? [];

const TAG = `${process.pid}${Date.now().toString(36)}`;
let sequence = 0;
const uid = (): string => `${TAG}${++sequence}`;

describeDestructiveE2E('u6-25 · products, catalogue and stock through the real runner (Postgres)', () => {
  jest.setTimeout(180_000);

  let app: TestingModule;
  let prisma: StorePrismaService;
  let registry: ImportTargetRegistry;
  let runner: ImportApplyRunner;
  let signals: ManualSignals;
  let a: SpecStore;
  let b: SpecStore;
  /** Undoes what a test changed on the database itself. */
  let restore: (() => Promise<unknown>) | undefined;

  const db = () => prisma.withoutScope() as any;

  async function createStore(label: string): Promise<SpecStore> {
    const tag = `${label}-${uid()}`.toLowerCase();
    const org = await db().organizations.create({
      data: { name: `Org ${tag}`, slug: `org-${tag}`, email: `org-${tag}@harness.test` },
    });
    const store = await db().stores.create({
      data: { organization_id: org.id, name: `Store ${tag}`, slug: `store-${tag}`, tax_id: `9${Date.now()}`.slice(0, 9) },
    });
    const user = await db().users.create({
      data: {
        organization_id: org.id,
        username: `owner-${tag}`,
        email: `owner-${tag}@harness.test`,
        first_name: 'Dueño',
        last_name: label,
        password: 'not-a-real-hash',
      },
    });
    await db().store_users.create({ data: { store_id: store.id, user_id: user.id } });
    await db().inventory_locations.create({
      data: {
        organization_id: org.id,
        store_id: store.id,
        name: `Bodega ${tag}`,
        code: `B-${tag}`,
        type: 'store',
        is_active: true,
        is_default: true,
      },
    });
    const out = { organization_id: org.id, store_id: store.id, user_id: user.id };
    await inStore(out, () =>
      new DefaultChartOfAccountsSeederService(
        app.get(GlobalPrismaService, { strict: false }),
        app.get(FiscalScopeService, { strict: false }),
      ).seed({ organization_id: org.id, store_id: store.id }),
    );
    return out;
  }

  const inStore = <T>(store: SpecStore, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated({ ...store, is_super_admin: false, is_owner: true, permissions: [] } as any, fn);

  /** A confirmed run of one Products table, as «Cargar» leaves it. */
  async function createRun(store: SpecStore, rows: Data[], options: RunOptions = {}): Promise<ImportApplyJobData> {
    const quantity = options.quantity === undefined ? 'initial_stock' : options.quantity;
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await db().import_runs.create({
      data: { ...tenant, user_id: store.user_id, number: ++sequence, status: 'queued', apply_job_id: JOB, confirmed_revision: 0 },
    });
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'productos.xlsx', sha256: 'a'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    const table = await db().import_tables.create({
      data: {
        ...tenant,
        run_id: run.id,
        source_id: source.id,
        table_key: 's1',
        target_key: 'products',
        movement: 'create',
        status: 'ready',
        column_map: [
          { column_index: 0, header: 'Nombre', field: 'name' },
          { column_index: 1, header: 'Cantidad', field: 'stock_quantity', ...(quantity ? { movement: quantity } : {}) },
        ],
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
        status: options.errors?.includes(i) ? 'error' : 'valid',
        data: data as Prisma.InputJsonValue,
      })),
    });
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

  const execute = (store: SpecStore, job: ImportApplyJobData) => inStore(store, () => runner.execute(job, JOB));

  const load = async (store: SpecStore, rows: Data[], options?: RunOptions): Promise<ImportApplyJobData> => {
    const job = await createRun(store, rows, options);
    expect(await execute(store, job)).toBe('completed');
    return job;
  };

  /** «Continuar»: the same run goes back to the queue. */
  const requeue = (job: ImportApplyJobData) =>
    db().import_runs.update({ where: { id: job.run_id }, data: { status: 'queued', apply_job_id: JOB } });

  const itemsOf = (job: ImportApplyJobData, entity?: string): Promise<any[]> =>
    db().import_run_items.findMany({ where: { run_id: job.run_id, ...(entity ? { entity } : {}) }, orderBy: { id: 'asc' } });
  const rowsOf = (job: ImportApplyJobData): Promise<any[]> =>
    db().import_staging_rows.findMany({ where: { run_id: job.run_id }, orderBy: { id: 'asc' } });
  const effectsOf = (job: ImportApplyJobData, where: Data = {}): Promise<any[]> =>
    db().import_run_effects.findMany({ where: { run_id: job.run_id, ...where } });
  const adjustmentIds = async (job: ImportApplyJobData): Promise<number[]> =>
    (await itemsOf(job, 'inventory_adjustments')).map((i) => i.entity_id);
  /** Notices `stock_not_loaded` by row number. */
  const noticesOf = async (job: ImportApplyJobData): Promise<Record<number, any>> =>
    Object.fromEntries(
      (await rowsOf(job)).flatMap((r) =>
        ((r.errors as any[]) ?? []).filter((e) => e.code === 'stock_not_loaded').map((e) => [r.row_number, e]),
      ),
    );

  /** Entries of the run, once the listeners of its events are done. */
  async function entriesOf(store: SpecStore, job: ImportApplyJobData, expected: number): Promise<any[]> {
    const source_id = { in: await adjustmentIds(job) };
    const read = () =>
      db().accounting_entries.findMany({
        where: { organization_id: store.organization_id, source_type: 'inventory.adjusted', source_id },
        include: { accounting_entry_lines: { orderBy: { id: 'asc' } } },
        orderBy: { id: 'asc' },
      });
    for (let i = 0; i < 100; i += 1) {
      if ((await read()).length >= expected) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // One beat more: a repeated event would show up here.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const entries = await read();
    expect(new Set(entries.map((e: any) => e.entry_number)).size).toBe(entries.length);
    return entries;
  }

  const products = (n: number, extra: (i: number) => Data = () => ({})): Data[] => {
    const tag = uid();
    return Array.from({ length: n }, (_, i) => ({
      name: `Producto ${tag} ${i + 1}`,
      sku: `P-${tag}-${i + 1}`,
      base_price: 10_000 + i,
      cost_price: 4_000,
      stock_quantity: 5 + (i % 3),
      ...extra(i),
    }));
  };

  const productsOf = (store: SpecStore, rows: Data[]): Promise<any[]> =>
    db().products.findMany({
      where: { store_id: store.store_id, sku: { in: rows.map((r) => r.sku as string) } },
      // Without an order, two equal catalogs may come back different.
      orderBy: { id: 'asc' },
      include: { product_variants: { orderBy: { id: 'asc' } }, stock_levels: { orderBy: { id: 'asc' } }, product_categories: true },
    });

  const handlerOf = (key: 'products' | 'inventory_adjustments') => registry.require(key) as unknown as ImportApplyHandler;

  beforeAll(async () => {
    assertDisposableDatabase();
    ({ app } = await bulkImportApp());
    prisma = app.get(StorePrismaService, { strict: false });
    registry = app.get(ImportTargetRegistry, { strict: false });
    expect(ENTRY_NUMBER_INDEXES).toHaveLength(2);
    for (const sql of [...PARTIAL_INDEXES, ...ENTRY_NUMBER_INDEXES]) await db().$executeRawUnsafe(sql);
    a = await createStore('A');
    b = await createStore('B');
  });

  const runnerWith = (clock: SystemImportApplyClock, transactions = new PrismaImportApplyTransactions(prisma)) =>
    new ImportApplyRunner(
      new ImportApplyRepository(),
      new ImportApplyLockService(new FakeRedis() as any),
      registry,
      transactions,
      new FixedPermissions('all'),
      signals,
      clock,
    );

  beforeEach(() => {
    signals = new ManualSignals();
    runner = runnerWith(new SystemImportApplyClock());
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await restore?.();
    restore = undefined;
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await app?.close();
  });

  it('50 products with 5 new categories and «Cantidad»: 50 products, 5 categories, 50 stocks and 50 entries, none left to emit', async () => {
    const tag = uid();
    const rows = products(50, (i) => ({ category_names: `Categoría ${tag} ${(i % 5) + 1}`, brand_name: `Marca ${tag}` }));
    const job = await load(a, rows);

    const saved = await productsOf(a, rows);
    expect(saved).toHaveLength(50);
    const categories = await db().categories.findMany({ where: { name: { startsWith: `Categoría ${tag}` } } });
    expect(categories).toHaveLength(5);
    expect(categories.every((c: any) => c.store_id === a.store_id)).toBe(true);
    expect(await db().brands.count({ where: { store_id: a.store_id, name: `Marca ${tag}` } })).toBe(1);
    expect(saved.every((p) => p.product_categories.length === 1 && p.brand_id !== null)).toBe(true);
    for (const row of rows) {
      const product = saved.find((p) => p.sku === row.sku);
      expect(product.stock_levels.reduce((sum: number, s: any) => sum + Number(s.quantity_on_hand), 0)).toBe(row.stock_quantity);
    }

    const by = (entity: string) => itemsOf(job, entity);
    expect(await by('products')).toHaveLength(50);
    expect(await by('categories')).toHaveLength(5);
    expect(await by('brands')).toHaveLength(1);
    const stock = await by('inventory_adjustments');
    expect(stock).toHaveLength(50);
    const table = await db().import_tables.findFirst({ where: { run_id: job.run_id } });
    const refs = new Map((await rowsOf(job)).map((r) => [r.row_ref, r]));
    expect(stock.every((i) => i.action === 'stock_set' && i.movement === 'initial_stock' && i.table_id === table.id)).toBe(true);
    expect(stock.every((i) => refs.has(i.row_ref) && i.group_key === i.row_ref)).toBe(true);
    // The undo guard reads these three as the adapter captured them.
    expect((await by('products')).every((i) => i.action === 'created' && i.before === null && i.after && i.after_hash)).toBe(true);

    // Already there when the load ends: neither the reconciler nor the retry queue writes them.
    expect(await db().accounting_entries.count({ where: { source_type: 'inventory.adjusted', source_id: { in: stock.map((i) => i.entity_id) } } })).toBe(50);
    expect(await db().accounting_entry_failures.count({ where: { organization_id: a.organization_id } })).toBe(0);
    const entries = await entriesOf(a, job, 50);
    expect(entries).toHaveLength(50);
    expect(new Set(entries.map((e) => e.source_id)).size).toBe(50);
    expect(entries.every((e) => e.store_id === a.store_id && Number(e.total_debit) === Number(e.total_credit))).toBe(true);
    expect(await effectsOf(job, { ref_status: 'emit_pending' })).toHaveLength(0);
    expect(await noticesOf(job)).toEqual({});

    const run = await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } });
    expect(run.counters).toMatchObject({ created: 50, errors: 0 });
    expect(await db().products.count({ where: { store_id: b.store_id } })).toBe(0);
  });

  it('100 products with stock go in two pages of 50 (u6-33)', async () => {
    const rows = products(100);
    const job = await load(a, rows);
    expect(await productsOf(a, rows)).toHaveLength(100);
    expect(await itemsOf(job, 'inventory_adjustments')).toHaveLength(100);
    const table = await db().import_tables.findFirst({ where: { run_id: job.run_id } });
    expect(table.apply_cursor.pages_done).toBe(2);
    expect(await entriesOf(a, job, 100)).toHaveLength(100);
  });

  describe('what is the same for the whole page is read once (u5-38)', () => {
    afterEach(() => void (mockOneByOne.on = false));

    /** Every query that reaches Postgres while `work` runs. */
    async function queriesOf(work: () => Promise<unknown>): Promise<string[]> {
      const seen: string[] = [];
      const real = Client.prototype.query;
      const spy = jest.spyOn(Client.prototype, 'query').mockImplementation(function (this: unknown, ...args: any[]) {
        seen.push(typeof args[0] === 'string' ? args[0] : String(args[0]?.text ?? ''));
        return (real as any).apply(this, args);
      } as any);
      await work();
      spy.mockRestore();
      return seen;
    }
    const reading = (queries: string[], table: string): number =>
      queries.filter((sql) => new RegExp(`^SELECT[\\s\\S]*?FROM "public"\\."${table}"`).test(sql)).length;

    it('50 products with stock: the queries per product are bounded', async () => {
      const measured = async (oneByOne: boolean): Promise<string[]> => {
        const rows = products(50);
        mockOneByOne.on = oneByOne;
        const queries = await queriesOf(() => load(a, rows));
        expect(await productsOf(a, rows)).toHaveLength(50);
        return queries;
      };
      const before = await measured(true);
      const queries = await measured(false);
      const each = (value: number): number => Math.round((value / 50) * 10) / 10;
      const fixed = ['stores', 'inventory_locations', 'store_settings', 'organization_settings', 'organizations', 'accounting_entities', 'users'];
      const count = (list: string[]) => ({ all: each(list.length), ...Object.fromEntries(fixed.map((table) => [table, each(reading(list, table))])) });
      if (process.env.U538_QUERIES) {
        fs.writeFileSync(process.env.U538_QUERIES, [count(before), count(queries)].map((c) => JSON.stringify(c)).concat(queries.map((sql) => sql.replace(/\s+/g, ' '))).join('\n'));
      }
      expect(count(before).all).toBeGreaterThan(QUERIES_PER_PRODUCT);
      expect(count(queries).all).toBeLessThanOrEqual(QUERIES_PER_PRODUCT);
    });

    /** What the load left of each product, without ids nor hours. */
    async function written(store: SpecStore, job: ImportApplyJobData, rows: Data[]): Promise<unknown> {
      const saved = await productsOf(store, rows);
      const variants = new Map(saved.flatMap((p) => p.product_variants.map((v: any) => [v.id, String(v.sku).split('-').at(-1)])));
      const plain = (row: any): Data =>
        Object.fromEntries(
          Object.entries(row).flatMap(([key, value]): [string, unknown][] => {
            if (/(^id|_id|_at|_date|last_updated|slug|^sku|^name|source_module)$/.test(key) && key !== 'product_variant_id') return [];
            if (key === 'product_variant_id') return [[key, variants.get(value as number) ?? null]];
            return [[key, value instanceof Prisma.Decimal ? value.toString() : value]];
          }),
        );
      const order = new Map(rows.map((row, i) => [row.sku, i]));
      saved.sort((x, y) => order.get(x.sku)! - order.get(y.sku)!);
      const withCost = (await effectsOf(job)).filter((effect) => effect.kind === 'accounting_entry' && Number(effect.amount) !== 0);
      const entries = await entriesOf(store, job, withCost.length);
      expect(entries).toHaveLength(withCost.length);
      expect(entries.length).toBeGreaterThan(8);
      const effects = await effectsOf(job);
      const out: unknown[] = [];
      for (const { product_variants, stock_levels, product_categories, ...product } of saved) {
        const where = { where: { product_id: product.id }, orderBy: { id: 'asc' } };
        const adjustments = await db().inventory_adjustments.findMany(where);
        const ids = adjustments.map((adjustment: any) => adjustment.id);
        out.push({
          product: plain(product),
          variants: product_variants.map(plain),
          levels: [...stock_levels].sort((x: any, y: any) => (x.product_variant_id ?? 0) - (y.product_variant_id ?? 0)).map(plain),
          adjustments: adjustments.map(plain),
          movements: (await db().inventory_movements.findMany(where)).map(plain),
          kardex: (await db().inventory_transactions.findMany(where)).map(plain),
          layers: (await db().inventory_cost_layers.findMany(where)).map(plain),
          valuations: (await db().inventory_valuation_snapshots.findMany(where)).map(plain),
          linked: (await db().inventory_valuation_snapshots.findMany(where)).every((s: any) => s.source_id !== null && s.accounting_entity_id !== null),
          effects: effects
            .filter((effect) => effect.product_id === product.id)
            .map((effect) => [effect.kind, effect.ref_table, variants.get(effect.variant_id) ?? null, String(effect.qty), String(effect.amount), String(effect.value_before), String(effect.value_after), effect.ref_status])
            .sort(),
          entries: entries
            .filter((entry) => ids.includes(entry.source_id))
            .map((entry) => [String(entry.total_debit), String(entry.total_credit), entry.status, entry.accounting_entry_lines.map((l: any) => [String(l.debit_amount), String(l.credit_amount)]).sort()]),
        });
      }
      return out;
    }

    it('writes the same as reading one by one: products, variants, stock, movements, costs and entries', async () => {
      const file = (): Data[] => {
        const rows = products(12, (i) => (i % 4 === 0 ? { cost_price: null } : {}));
        const parent = uid();
        const base = { name: `Camisa ${parent}`, sku: `P-${parent}-0`, base_price: 20_000, cost_price: 9_000 };
        return [
          ...rows,
          { ...base },
          ...['S', 'M'].map((size, i) => ({ ...base, sku: `P-${parent}-${size}`, parent_sku: base.sku, variant_size: size, stock_quantity: 4 + i })),
        ];
      };
      const run = async (oneByOne: boolean) => {
        const store = await createStore(oneByOne ? 'before' : 'now');
        const rows = file();
        mockOneByOne.on = oneByOne;
        const job = await load(store, rows);
        const out = await written(store, job, rows);
        mockOneByOne.on = false;
        return out;
      };
      const before = await run(true);
      expect(await run(false)).toEqual(before);
      expect(before).toHaveLength(13);
    });

    it('a row the writer refuses takes nothing of the rows around it', async () => {
      const rows = products(5);
      const real = InventoryTransactionsService.prototype.createTransaction;
      const bad = rows[2].sku;
      jest.spyOn(InventoryTransactionsService.prototype, 'createTransaction').mockImplementation(async function (this: InventoryTransactionsService, data, tx) {
        const product = await (tx as any).products.findUnique({ where: { id: data.productId }, select: { sku: true } });
        if (product.sku === bad) throw new BadRequestException('no se puede');
        return real.call(this, data, tx);
      });
      const job = await load(a, rows);
      const saved = await productsOf(a, rows);
      expect(saved.map((p) => p.stock_quantity)).toEqual(saved.map((p) => (p.sku === bad ? 0 : rows.find((r) => r.sku === p.sku)!.stock_quantity)));
      const moves = await db().inventory_movements.groupBy({ by: ['product_id'], where: { product_id: { in: saved.map((p) => p.id) } }, _count: true });
      expect(moves).toHaveLength(4);
      expect(moves.every((m: any) => m._count === 1)).toBe(true);
      expect(Object.keys(await noticesOf(job))).toEqual(['3']);
    });
  });

  it('several pages with stock: every product has its stock and its own entry', async () => {
    const rows = products(230);
    const job = await load(a, rows);
    expect(await itemsOf(job, 'products')).toHaveLength(230);
    expect(await itemsOf(job, 'inventory_adjustments')).toHaveLength(230);
    expect(await entriesOf(a, job, 230)).toHaveLength(230);
    expect((await db().import_tables.findFirst({ where: { run_id: job.run_id } })).apply_cursor.pages_done).toBe(5);
  });

  it('a file that mixes «SKU Padre» with repeated names loads the products of the preview, page after page', async () => {
    const [shirt, cap, boot, ...rest] = products(130);
    const rows = [
      { ...shirt, sku: `${shirt.sku}-S`, variant_size: 'S' },
      { ...shirt, sku: `${shirt.sku}-M`, variant_size: 'M' },
      { ...cap, variant_size: 'S;M' },
      ...rest,
      boot,
      { parent_sku: boot.sku, sku: `${boot.sku}-40`, variant_size: '40', stock_quantity: 3 },
    ];
    const job = await createRun(a, rows);
    // «Revisar» groups the whole table; only the last page has a `parent_sku`.
    const staged = (await rowsOf(job)).map((r) => ({ ...r, id: Number(r.id) }));
    const preview = (await inStore(a, () => (handlerOf('products') as any).previewTree(staged))) as { node: { sku: string; variants: { sku: string }[] } }[];
    expect(await execute(a, job)).toBe('completed');
    const shape = (list: { sku: string; variants: { sku: string }[] }[]) =>
      list.map((p) => `${p.sku}: ${p.variants.map((v) => v.sku).sort().join(',')}`).sort();
    const saved = await productsOf(a, preview.map((g) => ({ sku: g.node.sku })));
    // The second shirt has its own SKU: another product, never silently a
    // variant of the first nor a rejected row.
    expect((await rowsOf(job)).filter((r) => r.status === 'error')).toEqual([]);
    const expected = preview.map((g) => g.node);
    expect(shape(saved.map((p) => ({ sku: p.sku, variants: p.product_variants })))).toEqual(shape(expected));
    expect(saved.filter((p) => p.product_variants.length > 0).map((p) => p.sku)).toEqual([boot.sku]);
    expect(await itemsOf(job, 'inventory_adjustments')).toHaveLength(rows.length - 1);
  });

  it('a new SKU under a name already in use is created, in the store and in the same file', async () => {
    const [saved, second, third] = products(3);
    await load(a, [saved]);
    const job = await load(a, [{ ...second, name: saved.name }, { ...third, name: saved.name }]);
    expect((await rowsOf(job)).map((r) => r.status)).toEqual(['valid', 'valid']);
    const all = await productsOf(a, [saved, second, third]);
    expect(all.map((p) => p.name)).toEqual([saved.name, saved.name, saved.name]);
    const slugOf = (row: Data) => all.find((p) => p.sku === row.sku).slug as string;
    expect(slugOf(second)).toBe(`${slugOf(saved)}-${(second.sku as string).toLowerCase()}`);
    expect(slugOf(third)).toBe(`${slugOf(saved)}-${(third.sku as string).toLowerCase()}`);
    expect(await itemsOf(job, 'inventory_adjustments')).toHaveLength(2);
  });

  it('a variant with an error does not change the shape of its product', async () => {
    const [shirt, parent] = products(2);
    const rows = [
      // One row per size under one name; the second one has an error.
      { ...shirt, variant_size: 'S' },
      { ...shirt, sku: `${shirt.sku}-M`, variant_size: 'M' },
      // Parent and its only variant, which has an error.
      parent,
      { parent_sku: undefined, row_type: 'variante', sku: `${parent.sku}-U`, variant_size: 'U', stock_quantity: 2 },
    ];
    const job = await load(a, rows, { errors: [1, 3] });
    const saved = await productsOf(a, [shirt, parent]);
    const variantsOf = (sku: unknown) => saved.find((p) => p.sku === sku).product_variants.map((v: any) => v.sku);
    expect(variantsOf(shirt.sku)).toEqual([`${shirt.sku}-S`]);
    expect(variantsOf(parent.sku)).toEqual([]);
    // The quantity of the parent is not its stock: it has a variant to load.
    expect(Object.entries(await noticesOf(job)).map(([n, e]) => [n, e.reason])).toEqual([['3', 'variants_without_quantity']]);
    expect(await itemsOf(job, 'inventory_adjustments')).toHaveLength(1);
  });

  it('a size whose name repeats in another product is still a variant when that row is on another page or has an error', async () => {
    const [far, near, ...rest] = products(130);
    const rows = [
      { ...far, name: `Camisón ${far.name}`, variant_size: 'S' },
      { ...near, variant_size: 'S' },
      { ...near, sku: `${near.sku}-B` },
      ...rest,
      // Same name for the tree (accents, case and spaces do not count), no size.
      { ...far, name: `CAMISON  ${far.name}`, sku: `${far.sku}-B` },
    ];
    const job = await createRun(a, rows, { errors: [2] });
    const staged = (await rowsOf(job)).map((r) => ({ ...r, id: Number(r.id) }));
    const preview = (await inStore(a, () => (handlerOf('products') as any).previewTree(staged))) as { node: { sku: string; variants: { sku: string }[] } }[];
    expect(await execute(a, job)).toBe('completed');
    const saved = await productsOf(a, [far, near]);
    for (const { sku } of [far, near]) {
      const expected = preview.find((g) => g.node.sku === sku)!.node.variants.map((v) => v.sku);
      expect(expected).toEqual([`${sku}-S`]);
      const product = saved.find((p) => p.sku === sku);
      expect(product.product_variants.map((v: any) => v.sku)).toEqual(expected);
      const stock = product.stock_levels.filter((s: any) => Number(s.quantity_on_hand) > 0);
      expect(stock.map((s: any) => s.product_variant_id)).toEqual([product.product_variants[0].id]);
    }
  });

  it('10,000 rows Postgres has no statistics of yet: fixing the groups and finding every page stays fast', async () => {
    await db().$executeRawUnsafe('ALTER TABLE "import_staging_rows" SET (autovacuum_enabled = false)');
    restore = () => db().$executeRawUnsafe('ALTER TABLE "import_staging_rows" RESET (autovacuum_enabled)');
    const tag = uid();
    const job = await createRun(a, Array.from({ length: 10_000 }, (_, i) => ({ sku: `V-${tag}-${i}` })));
    const repo = new ImportApplyRepository();
    const table = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id } });
    const ids = (await rowsOf(job)).map((r) => ({ id: Number(r.id), ref: r.row_ref }));
    const started = Date.now();
    // Groups of 4 rows.
    const keys = ids.map((r, i) => ({ row_id: r.id, group_key: ids[i - (i % 4)].ref }));
    for (let i = 0; i < keys.length; i += 500) {
      await repo.saveGroupKeys(db(), a.store_id, job.run_id, table.id, keys.slice(i, i + 500));
    }
    const grouped = Date.now() - started;
    const seen: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      const page = await repo.pageGroups(db(), a.store_id, job.run_id, table.id, cursor, 100);
      if (!page) break;
      seen.push(...page.rows.map((r) => r.id));
      cursor = page.last_row_id;
      pages += 1;
      expect(page.last).toBe(pages === 100);
    }
    const walked = Date.now() - started - grouped;
    expect(await repo.countPassed(db(), a.store_id, job.run_id, [{ id: table.id, last_row_id: String(ids[4_996].id) }])).toBe(5_000);
    const counted = Date.now() - started - grouped - walked;
    expect(pages).toBe(100);
    expect(seen).toEqual(ids.map((r) => r.id));
    console.log(`10,000 rows: groups ${grouped} ms · 100 pages ${walked} ms · passed ${counted} ms`);
    expect(Math.max(grouped, walked, counted)).toBeLessThan(15_000);
  });

  it('a cut between the commit of a page and its events: they are emitted once when the load resumes', async () => {
    const rows = products(3);
    const job = await createRun(a, rows);
    const stock = handlerOf('inventory_adjustments');
    const cut = jest.spyOn(stock, 'afterCommit' as any).mockRejectedValue(new Error('worker killed'));
    expect(await execute(a, job)).toBe('completed');
    expect(await effectsOf(job, { ref_status: 'emit_pending' })).toHaveLength(3);
    expect(await entriesOf(a, job, 0)).toHaveLength(0);

    cut.mockRestore();
    await requeue(job);
    await execute(a, job);
    expect(await entriesOf(a, job, 3)).toHaveLength(3);
    expect(await effectsOf(job, { ref_status: 'emit_pending' })).toHaveLength(0);

    await requeue(job);
    await execute(a, job);
    expect(await entriesOf(a, job, 3)).toHaveLength(3);
    expect(await adjustmentIds(job)).toHaveLength(3);
  });

  describe('the load stops while it registers the entries of a page (u5-51)', () => {
    /** Emissions of the stock at the same time, and what a slow one leaves running. */
    function slowEntries(ms = 250) {
      const stock = handlerOf('inventory_adjustments') as any;
      const real = stock.afterCommit.bind(stock);
      const seen = { now: 0, most: 0, calls: 0 };
      const spy = jest.spyOn(stock, 'afterCommit').mockImplementation(async (...args: unknown[]) => {
        seen.calls += 1;
        seen.now += 1;
        seen.most = Math.max(seen.most, seen.now);
        try {
          await new Promise((resolve) => setTimeout(resolve, ms));
          return await real(...args);
        } finally {
          seen.now -= 1;
        }
      });
      return { seen, spy };
    }
    /** `then` runs instead of the second page of products. */
    function atSecondPage(then: () => unknown, writes: boolean) {
      const handler = handlerOf('products') as any;
      const real = handler.applyPage.bind(handler);
      let pages = 0;
      return jest.spyOn(handler, 'applyPage').mockImplementation(async (...args: unknown[]) => {
        pages += 1;
        if (pages === 2) await then();
        if (pages === 2 && !writes) throw new Error('la página se cortó');
        return real(...args);
      });
    }
    async function oneEntryEach(job: ImportApplyJobData, adjustments: number) {
      const ids = await adjustmentIds(job);
      expect(ids).toHaveLength(adjustments);
      const entries = await entriesOf(a, job, adjustments);
      expect(entries.map((e) => e.source_id).sort((x, y) => x - y)).toEqual([...ids].sort((x, y) => x - y));
      expect(await effectsOf(job, { ref_status: 'emit_pending' })).toHaveLength(0);
    }

    it('cut: its worker dies with the entries of a page still going out; «Continuar» leaves one per adjustment', async () => {
      class Mortal extends PrismaImportApplyTransactions {
        dead = false;
        override base(): ImportApplyDb {
          if (this.dead) throw new Error('worker killed');
          return super.base();
        }
        override async run<T>(fn: (tx: ImportApplyDb) => Promise<T>, options: ImportTransactionOptions): Promise<T> {
          if (this.dead) throw new Error('worker killed');
          return super.run(fn, options);
        }
      }
      const tx = new Mortal(prisma);
      runner = runnerWith(new SystemImportApplyClock(), tx);
      const { seen, spy } = slowEntries();
      const page = atSecondPage(() => {
        // The entries of the first page are going out at this moment.
        expect(seen.now).toBe(1);
        tx.dead = true;
      }, false);
      const rows = products(120);
      const job = await createRun(a, rows);
      await expect(execute(a, job)).rejects.toThrow('worker killed');
      expect(seen.now).toBe(0);
      expect((await adjustmentIds(job)).length).toBe(50);

      page.mockRestore();
      spy.mockRestore();
      runner = runnerWith(new SystemImportApplyClock());
      await requeue(job);
      expect(await execute(a, job)).toBe('completed');
      await oneEntryEach(job, 120);
    });

    it('stopped by the person: the job waits for the entries it began, and going on repeats none', async () => {
      const { seen } = slowEntries();
      const rows = products(120);
      const job = await createRun(a, rows);
      const page = atSecondPage(() => {
        expect(seen.now).toBe(1);
        signals.cancelled.add(job.public_id);
      }, true);
      await execute(a, job);
      expect(seen.now).toBe(0);
      expect((await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } })).status).toBe('partial');
      await oneEntryEach(job, 100);

      page.mockRestore();
      signals.cancelled.clear();
      await requeue(job);
      expect(await execute(a, job)).toBe('completed');
      expect(seen.most).toBe(1);
      await oneEntryEach(job, 120);
    });

    it('a page that fails while the entries of the one before go out: the load stops, waits for them, and going on repeats none', async () => {
      const { seen } = slowEntries();
      const page = atSecondPage(() => expect(seen.now).toBe(1), false);
      const rows = products(120);
      const job = await createRun(a, rows);
      expect(await execute(a, job)).toBe('partial');
      expect(seen.now).toBe(0);
      await oneEntryEach(job, 50);

      page.mockRestore();
      await requeue(job);
      expect(await execute(a, job)).toBe('completed');
      expect(seen.most).toBe(1);
      await oneEntryEach(job, 120);
    });

    it('stock that goes in after its page: its entries wait for the ones of the page, never two at once', async () => {
      const { seen } = slowEntries();
      const stock = handlerOf('inventory_adjustments') as any;
      const real = stock.applyPage.bind(stock);
      let left = 1;
      // One row of the first page finds its product busy.
      jest.spyOn(stock, 'applyPage').mockImplementation(async (...args: unknown[]) => {
        if (left > 0) {
          left -= 1;
          throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
        }
        return real(...args);
      });
      const rows = products(60);
      const job = await load(a, rows);
      expect(seen.calls).toBeGreaterThan(2);
      expect(seen.most).toBe(1);
      expect(await noticesOf(job)).toEqual({});
      await oneEntryEach(job, 60);
    });
  });

  it('a «S;M;L» cell with a quantity creates the product with its variants and says its stock was not loaded', async () => {
    const [shirt, cap] = products(2);
    const rows = [{ ...shirt, variant_size: 'S;M;L', stock_quantity: 9 }, cap];
    const job = await createRun(a, rows);
    await db().import_tables.updateMany({
      where: { run_id: job.run_id },
      data: { row_ledger: { received: 2, first_row: 1, last_row: 2, discarded: [] } },
    });
    expect(await execute(a, job)).toBe('completed');
    const [saved] = await productsOf(a, [shirt]);
    expect(saved.product_variants).toHaveLength(3);
    const notices = await noticesOf(job);
    expect(Object.keys(notices)).toEqual(['1']);
    expect(notices[1]).toMatchObject({ severity: 'warning', reason: 'multi_variant_cell', field: 'stock_quantity' });
    // §18.1 (u6-21): both are created; the one without its stock is counted apart.
    const { tally } = await db().import_runs.findUnique({ where: { id: job.run_id } });
    expect(tally.total).toMatchObject({ received: 2, outcomes: { created: 2, error: 0 }, created_without_stock: 1 });
    expect(tally.tables[0].stock_reasons).toEqual({ multi_variant_cell: 1 });
    expect((await rowsOf(job)).map((r) => r.status)).toEqual(['valid', 'valid']);
    expect(await itemsOf(job, 'inventory_adjustments')).toHaveLength(1);
  });

  it('a parent and three variants with their own quantity: 4 items, 3 stocks and no notice', async () => {
    const [parent] = products(1, () => ({ stock_quantity: 30 }));
    const variants = ['S', 'M', 'L'].map((size, i) => ({
      parent_sku: parent.sku,
      sku: `${parent.sku}-${size}`,
      variant_size: size,
      stock_quantity: 10 + i,
    }));
    const job = await load(a, [parent, ...variants]);
    const items = await itemsOf(job);
    const catalogue = items.filter((i) => i.entity !== 'inventory_adjustments');
    expect(catalogue).toHaveLength(4);
    expect(new Set(catalogue.map((i) => `${i.entity}:${i.entity_id}`)).size).toBe(4);
    const [saved] = await productsOf(a, [parent]);
    const onHand = saved.stock_levels.filter((s: any) => s.product_variant_id !== null).map((s: any) => Number(s.quantity_on_hand));
    expect(onHand.sort()).toEqual([10, 11, 12]);
    expect(items.filter((i) => i.entity === 'inventory_adjustments')).toHaveLength(3);
    expect(new Set(items.map((i) => i.group_key)).size).toBe(1);
    expect(await noticesOf(job)).toEqual({});
  });

  it('a product whose variants fall across the edge of the page is never split', async () => {
    const [parent, ...rest] = products(49);
    const variant = (size: string) => ({ parent_sku: parent.sku, sku: `${parent.sku}-${size}`, variant_size: size, stock_quantity: 2 });
    // Rows 1–48 fill the page of 50; the group takes rows 49–51 and, far below, 53.
    const rows = [...rest, parent, variant('S'), variant('M'), ...products(1), variant('L')];
    const job = await createRun(a, rows);
    const pages: number[][] = [];
    const writer = handlerOf('products');
    const apply = writer.applyPage.bind(writer);
    jest.spyOn(writer, 'applyPage').mockImplementation(async (page, ctx) => {
      pages.push(page.map((r) => r.row_number));
      return apply(page, ctx);
    });
    expect(await execute(a, job)).toBe('completed');
    expect(pages.map((p) => p.length)).toEqual([48, 5]);
    expect(pages[1]).toEqual([49, 50, 51, 52, 53]);
    const saved = await productsOf(a, [parent]);
    expect(saved).toHaveLength(1);
    expect(saved[0].product_variants).toHaveLength(3);
    expect(await itemsOf(job, 'products')).toHaveLength(50);
    expect((await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } })).counters).toMatchObject({ created: 53, errors: 0 });
  });

  it('a database failure while the groups are stored stops the load, frees it and it can go on', async () => {
    const [parent] = products(1);
    const rows = [parent, { parent_sku: parent.sku, sku: `${parent.sku}-S`, variant_size: 'S', stock_quantity: 2 }];
    const job = await createRun(a, rows);
    const cut = jest.spyOn(ImportApplyRepository.prototype, 'saveGroupKeys').mockRejectedValue(new Error('disk full'));
    expect(await execute(a, job)).toBe('ready');
    const run = await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } });
    expect(run).toMatchObject({ status: 'ready', error_detail: { code: 'apply_infra' } });
    expect(await productsOf(a, [parent])).toHaveLength(0);

    cut.mockRestore();
    await requeue(job);
    expect(await execute(a, job)).toBe('completed');
    expect((await productsOf(a, [parent]))[0].product_variants).toHaveLength(1);
  });

  it('a cut after the categories and before the page: the retry reuses them and does not repeat their items', async () => {
    const tag = uid();
    const rows = products(4, (i) => ({ category_names: `Corte ${tag} ${(i % 2) + 1}`, brand_name: `Corte ${tag}` }));
    const job = await createRun(a, rows);
    const writer = handlerOf('products');
    const cut = jest.spyOn(writer, 'applyPage').mockRejectedValue(new Error('worker killed'));
    expect(await execute(a, job)).not.toBe('completed');
    expect(await itemsOf(job, 'categories')).toHaveLength(2);
    expect(await productsOf(a, rows)).toHaveLength(0);

    cut.mockRestore();
    await requeue(job);
    expect(await execute(a, job)).toBe('completed');
    expect(await db().categories.count({ where: { name: { startsWith: `Corte ${tag}` } } })).toBe(2);
    expect(await db().brands.count({ where: { name: `Corte ${tag}` } })).toBe(1);
    expect(await itemsOf(job, 'categories')).toHaveLength(2);
    expect(await itemsOf(job, 'brands')).toHaveLength(1);
    expect(await itemsOf(job, 'products')).toHaveLength(4);
    expect(await itemsOf(job, 'inventory_adjustments')).toHaveLength(4);
  });

  it('a category that cannot be created stops only its own product', async () => {
    const tag = uid();
    const rows = products(3, (i) => ({ category_names: `Ref ${tag} ${i + 1}` }));
    const job = await createRun(a, rows);
    const writer = handlerOf('products');
    const prepare = writer.prepareReferences!.bind(writer);
    jest.spyOn(writer, 'prepareReferences').mockImplementation(async (page, ctx, decisions) => {
      const items = await prepare(page, ctx, decisions);
      if (page.some((r) => r.row_number === 2)) await ctx.tx.$executeRawUnsafe('SELECT 1/0');
      return items;
    });
    await execute(a, job);
    const names = (await db().categories.findMany({ where: { name: { startsWith: `Ref ${tag}` } } })).map((c: any) => c.name);
    expect(names.sort()).toEqual([`Ref ${tag} 1`, `Ref ${tag} 3`]);
    expect(await itemsOf(job, 'categories')).toHaveLength(2);
    expect((await rowsOf(job)).map((r) => r.status)).toEqual(['valid', 'error', 'valid']);
    expect(await productsOf(a, rows)).toHaveLength(2);
  });

  it('a rejected stock keeps its product, leaves the notice and the other rows load whole', async () => {
    const rows = products(3, (i) => (i === 1 ? { stock_quantity: -4 } : {}));
    const job = await load(a, rows);
    expect(await productsOf(a, rows)).toHaveLength(3);
    const notices = await noticesOf(job);
    expect(Object.keys(notices)).toEqual(['2']);
    expect(notices[2]).toMatchObject({ severity: 'warning', message: expect.stringContaining('Se guardó el producto, pero no su inventario') });
    expect((await rowsOf(job)).map((r) => r.status)).toEqual(['valid', 'valid', 'valid']);
    expect(await itemsOf(job, 'inventory_adjustments')).toHaveLength(2);
    expect(await entriesOf(a, job, 2)).toHaveLength(2);
  });

  it('a stock writer that throws over one row does not take the stock of the others', async () => {
    const rows = products(3);
    const service = app.get(InventoryAdjustmentsService, { strict: false });
    const real = service.createAdjustmentInTransaction.bind(service);
    let call = 0;
    jest.spyOn(service, 'createAdjustmentInTransaction').mockImplementation(async (...args: any[]) => {
      call += 1;
      const dto = args.find((arg) => arg && typeof arg === 'object' && 'product_id' in arg);
      const product = await db().products.findFirst({ where: { id: dto?.product_id } });
      // The savepoint is left aborted by a real SQL error, as a constraint would.
      if (product?.sku === rows[1].sku) await args.find((arg) => arg?.$executeRawUnsafe).$executeRawUnsafe('SELECT 1/0');
      return (real as any)(...args);
    });
    const job = await load(a, rows);
    expect(call).toBeGreaterThan(3);
    expect(await productsOf(a, rows)).toHaveLength(3);
    expect(Object.keys(await noticesOf(job))).toEqual(['2']);
    expect(await itemsOf(job, 'inventory_adjustments')).toHaveLength(2);
    expect(await entriesOf(a, job, 2)).toHaveLength(2);
  });

  it('a deadlock while the stock is written is retried: no product is left without its stock', async () => {
    const rows = products(3);
    const service = app.get(InventoryAdjustmentsService, { strict: false });
    const real = service.createAdjustmentInTransaction.bind(service);
    let call = 0;
    jest.spyOn(service, 'createAdjustmentInTransaction').mockImplementation(async (...args: any[]) => {
      call += 1;
      // The first part is one product: this is the second one of a part of two.
      if (call === 3) {
        await args
          .find((arg) => arg?.$executeRawUnsafe)
          .$executeRawUnsafe(`DO $$ BEGIN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END $$`);
      }
      return (real as any)(...args);
    });
    const job = await load(a, rows);
    expect(call).toBe(5);
    expect(await noticesOf(job)).toEqual({});
    expect(await adjustmentIds(job)).toHaveLength(3);
    expect(await entriesOf(a, job, 3)).toHaveLength(3);
  });

  /**
   * A second transaction crosses the load on a model query (`P2034`): it holds
   * the second product and waits for what `held` locks inside the load.
   */
  async function crossedLoad(rows: Data[], held: (first: any) => { model: string; id: number }) {
    const service = app.get(InventoryAdjustmentsService, { strict: false });
    const real = service.createAdjustmentInTransaction.bind(service);
    let call = 0;
    let sale: Promise<unknown> | undefined;
    let failure: any;
    jest.spyOn(service, 'createAdjustmentInTransaction').mockImplementation(async (...args: any[]) => {
      call += 1;
      if (call === 2) {
        const tx = args.find((arg) => arg?.$executeRawUnsafe);
        const [first, second] = await Promise.all(rows.map((r) => db().products.findFirstOrThrow({ where: { sku: r.sku, store_id: a.store_id } })));
        const wanted = held(first);
        const touch = (client: any, model: string, id: number) => client[model].update({ where: { id }, data: { updated_at: new Date() } });
        await touch(tx, wanted.model, wanted.id);
        await new Promise<void>((locked, failed) => {
          sale = db().$transaction(
            async (other: any) => {
              // Whoever looks first for the deadlock is the one Postgres ends: the load.
              await other.$executeRawUnsafe(`SET LOCAL deadlock_timeout = '20s'`);
              await touch(other, 'products', second.id);
              locked();
              await touch(other, wanted.model, wanted.id);
            },
            { timeout: 15_000 },
          );
          sale?.catch(failed);
        });
        await touch(tx, 'products', second.id).catch((error: unknown) => {
          failure = error;
          throw error;
        });
      }
      return (real as any)(...args);
    });
    const job = await load(a, rows);
    await sale;
    expect(failure?.code).toBe('P2034');
    return job;
  }

  it('a real deadlock on a model query (P2034) is retried once the other transaction can go on', async () => {
    const rows = products(2);
    const tag = uid();
    const brand = await db().brands.create({ data: { store_id: a.store_id, name: `Cruce ${tag}`, slug: `cruce-${tag}`.toLowerCase() } });
    const job = await crossedLoad(rows, () => ({ model: 'brands', id: brand.id }));
    expect(await noticesOf(job)).toEqual({});
    expect(await itemsOf(job, 'products')).toHaveLength(2);
    expect(await adjustmentIds(job)).toHaveLength(2);
    expect(await entriesOf(a, job, 2)).toHaveLength(2);
  });

  it('a product another transaction keeps busy while its page is open gets its stock right after it (u5-37)', async () => {
    const rows = products(2);
    // The other transaction waits for the first product, whose stock the load
    // already wrote: only the end of the page lets it go.
    const job = await crossedLoad(rows, (first) => ({ model: 'products', id: first.id }));
    expect(await noticesOf(job)).toEqual({});
    expect((await rowsOf(job)).map((r) => r.status)).toEqual(['valid', 'valid']);
    expect(await itemsOf(job, 'products')).toHaveLength(2);
    expect(await adjustmentIds(job)).toHaveLength(2);
    expect(await entriesOf(a, job, 2)).toHaveLength(2);
  });

  /**
   * Como dueño de una tienda, quiero que mis productos entren con su inventario
   * aunque el servidor vaya lento, y que si alguno no alcanza la pantalla diga
   * que faltó tiempo y cuál es, para no contar a mano lo que ya venía en mi Excel.
   *
   * Pasos en pantalla: Importar → subir 150 productos con «Cantidad» → Cargar →
   * «150 creados», y en Inventario los 150 tienen su existencia.
   *
   * The clock moves only with the stock written: the outcome is the same on a
   * loaded machine.
   */
  describe('a slow server (u6-33)', () => {
    class WorkClock extends SystemImportApplyClock {
      private at = Date.now();
      override now(): number {
        return this.at;
      }
      pass(ms: number): void {
        this.at += ms;
      }
    }

    /** Every stock takes `ms`: how many of a page fit is decided here, not by the machine. */
    function slowStock(ms: number, before?: (dto: any, tx: any) => Promise<void>): WorkClock {
      const clock = new WorkClock();
      runner = runnerWith(clock);
      const service = app.get(InventoryAdjustmentsService, { strict: false });
      const real = service.createAdjustmentInTransaction.bind(service);
      jest.spyOn(service, 'createAdjustmentInTransaction').mockImplementation(async (...args: any[]) => {
        clock.pass(ms);
        await before?.(args.find((arg) => arg && typeof arg === 'object' && 'product_id' in arg), args.find((arg) => arg?.$executeRawUnsafe));
        return (real as any)(...args);
      });
      return clock;
    }

    /** Only a table with its count has reasons in the tally. */
    const withLedger = (job: ImportApplyJobData, received: number) =>
      db().import_tables.updateMany({
        where: { run_id: job.run_id },
        data: { row_ledger: { received, first_row: 1, last_row: received, discarded: [] } },
      });

    const pagesOf = (): number[][] => {
      const pages: number[][] = [];
      const writer = handlerOf('products');
      const apply = writer.applyPage.bind(writer);
      jest.spyOn(writer, 'applyPage').mockImplementation(async (page, ctx) => {
        pages.push(page.map((r) => r.row_number));
        return apply(page, ctx);
      });
      return pages;
    };

    /** One adjustment and one entry per product with stock, each with the quantity of its row; the others have nothing. */
    async function checkStock(job: ImportApplyJobData, rows: Data[], without: readonly number[]) {
      const saved = await productsOf(a, rows);
      expect(saved).toHaveLength(rows.length);
      const onHand = rows.map((row) =>
        saved.find((p) => p.sku === row.sku).stock_levels.reduce((sum: number, s: any) => sum + Number(s.quantity_on_hand), 0),
      );
      expect(onHand).toEqual(rows.map((row, i) => (without.includes(i + 1) ? 0 : row.stock_quantity)));
      const loaded = rows.length - without.length;
      expect(await db().inventory_adjustments.count({ where: { product_id: { in: saved.map((p) => p.id) } } })).toBe(loaded);
      expect(new Set(await adjustmentIds(job)).size).toBe(loaded);
      expect(await entriesOf(a, job, loaded)).toHaveLength(loaded);
      expect((await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } })).counters).toMatchObject({ created: rows.length, errors: 0 });
    }

    it('100 stocks do not fit in a page and 50 do: 150 products, all with their stock and entry, no notice', async () => {
      // 100 × 130 ms = 13 s, all the time a page has for its stock.
      slowStock(130);
      const rows = products(150);
      const job = await load(a, rows);
      expect(await noticesOf(job)).toEqual({});
      await checkStock(job, rows, []);
    });

    it('not even 50 fit in the page: the rest gets its stock right after it, and nobody is left without (u5-37)', async () => {
      // 13 s hold 26 of 50; the others go in transactions of their own.
      slowStock(500);
      const rows = products(50);
      const job = await createRun(a, rows);
      await withLedger(job, rows.length);
      expect(await execute(a, job)).toBe('completed');
      expect(await noticesOf(job)).toEqual({});
      await checkStock(job, rows, []);
      const outcomes = await db().import_row_outcomes.findMany({ where: { run_id: job.run_id } });
      expect(outcomes.map((o: any) => [o.outcome, o.failure_code])).toEqual(rows.map(() => ['created', null]));
      expect((await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } })).tally.tables[0].stock_reasons ?? {}).toEqual({});
    });

    /** With other loads on the server, saving the products alone took the time of the page (H5 of u5-15). */
    function slowProducts(clock: WorkClock): void {
      const writer = handlerOf('products');
      const apply = writer.applyPage.bind(writer);
      jest.spyOn(writer, 'applyPage').mockImplementation(async (page, ctx) => {
        const out = await apply(page, ctx);
        clock.pass(14_000);
        return out;
      });
    }

    const expired = () => Object.assign(new Error('Transaction already closed: a query cannot be executed on an expired transaction.'), { code: 'P2028' });

    it('saving the products took all the time of the page: their stock goes in after it (u5-37)', async () => {
      slowProducts(slowStock(100));
      const rows = products(20);
      const job = await load(a, rows);
      expect(await noticesOf(job)).toEqual({});
      await checkStock(job, rows, []);
    });

    it('P2028 while that stock is written, or with its commit in doubt: it is repeated and loaded once (u5-37)', async () => {
      for (const when of ['before', 'after'] as const) {
        let stocks = 0;
        let failed = 0;
        const clock = slowStock(100, async () => void (stocks += 1));
        class ExpiringTransactions extends PrismaImportApplyTransactions {
          override async run<T>(fn: (tx: ImportApplyDb) => Promise<T>, options: ImportTransactionOptions): Promise<T> {
            const seen = stocks;
            const cut = () => stocks > seen && failed === 0;
            const out = await super.run(async (tx) => {
              const done = await fn(tx);
              if (when === 'before' && cut()) {
                failed += 1;
                throw expired();
              }
              return done;
            }, options);
            if (when === 'after' && cut()) {
              failed += 1;
              throw expired();
            }
            return out;
          }
        }
        runner = runnerWith(clock, new ExpiringTransactions(prisma));
        slowProducts(clock);
        const rows = products(3);
        const job = await load(a, rows);
        expect(failed).toBe(1);
        expect(await noticesOf(job)).toEqual({});
        await checkStock(job, rows, []);
        jest.restoreAllMocks();
      }
    });

    it('P2028 while the page writes the stock: the products are recognised and get their stock once (u5-37)', async () => {
      let stocks = 0;
      slowStock(1, async () => {
        stocks += 1;
        if (stocks === 3) throw expired();
      });
      const rows = products(5);
      const job = await load(a, rows);
      expect(stocks).toBeGreaterThan(5);
      expect(await noticesOf(job)).toEqual({});
      await checkStock(job, rows, []);
    });

    it('a busy product and others without time in the same page: only the busy one stays without its stock (u6-29, u5-37)', async () => {
      const rows = products(50);
      let first: number | undefined;
      slowStock(500, async ({ product_id }) => {
        first ??= product_id;
        if (product_id === first) throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
      });
      const job = await createRun(a, rows);
      await withLedger(job, rows.length);
      expect(await execute(a, job)).toBe('completed');
      const notices = await noticesOf(job);
      expect(Object.entries(notices).map(([n, e]) => [n, e.reason])).toEqual([['1', 'stock_busy']]);
      await checkStock(job, rows, [1]);
      const { tally } = await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } });
      expect(tally.tables[0].stock_reasons).toEqual({ stock_busy: 1 });
    });

    it('the time ends with a row halfway: it says there was no time, not that the product was busy', async () => {
      slowStock(14_000);
      const rows = products(2);
      const job = await load(a, rows);
      expect(Object.values(await noticesOf(job)).map((n) => n.reason)).toEqual(['stock_no_time', 'stock_no_time']);
      await checkStock(job, rows, [1, 2]);
    });

    it('a product another connection holds: only that one is left out, as busy', async () => {
      const rows = products(50);
      const busy = rows[29].sku as string;
      let free: () => void = () => undefined;
      let sale: Promise<unknown> | undefined;
      slowStock(1, async (dto, tx) => {
        if (!sale) {
          await new Promise<void>((locked, failed) => {
            sale = db().$transaction(
              async (other: any) => {
                await other.$queryRawUnsafe('SELECT "id" FROM "products" WHERE "store_id" = $1 AND "sku" = $2 FOR UPDATE', a.store_id, busy);
                locked();
                await new Promise<void>((resolve) => (free = resolve));
              },
              { timeout: 60_000 },
            );
            sale?.catch(failed);
          });
        }
        await tx.$queryRawUnsafe('SELECT "id" FROM "products" WHERE "id" = $1 FOR UPDATE', dto.product_id);
      });
      const job = await createRun(a, rows);
      try {
        expect(await execute(a, job)).toBe('completed');
      } finally {
        free();
        await sale;
      }
      const notices = await noticesOf(job);
      expect(Object.entries(notices).map(([n, e]) => [n, e.reason])).toEqual([['30', 'stock_busy']]);
      await checkStock(job, rows, [30]);
    });

    /**
     * u5-56 · Como dueño de una tienda, quiero que la cantidad de mis productos
     * se vuelva a intentar sola cuando el servidor va lento o el producto está
     * ocupado, sin importar en qué paso se cortó, para no descubrir después
     * que uno quedó sin inventario.
     *
     * The real `InventoryTransactionsService` wraps whatever fails in it in a
     * 400: `before` runs right before it registers the n-th movement.
     */
    describe('the failure happens inside the register of the movement (u5-56)', () => {
      const ENGLISH = /failed|inventory|transaction|constraint|invocation|not found|error|time left/i;

      function onMovement(clock: WorkClock, before: (n: number, tx: any, productId: number) => unknown): { calls: () => number } {
        runner = runnerWith(clock);
        // Several modules provide it: the prototype is the one of all of them.
        const real = InventoryTransactionsService.prototype.createTransaction;
        let calls = 0;
        jest.spyOn(InventoryTransactionsService.prototype, 'createTransaction').mockImplementation(async function (this: InventoryTransactionsService, data, tx) {
          calls += 1;
          await before(calls, tx, data.productId);
          return real.call(this, data, tx);
        });
        return { calls: () => calls };
      }

      /** Reasons the page and its rounds gave for the rows they left out. */
      function reasonsGiven(onPage: () => void = () => undefined): string[][] {
        const given: string[][] = [];
        const add = ImportApplyRepository.prototype.addStockNotices;
        jest.spyOn(ImportApplyRepository.prototype, 'addStockNotices').mockImplementation(function (this: ImportApplyRepository, ...args) {
          if (args[3].length > 0) given.push(args[3].map((notice) => notice.reason));
          onPage();
          return add.apply(this, args);
        });
        return given;
      }

      /** One movement and one line of the kardex per product, besides what `checkStock` looks at. */
      async function checkOnce(job: ImportApplyJobData, rows: Data[], without: readonly number[] = []) {
        await checkStock(job, rows, without);
        const saved = await productsOf(a, rows);
        for (const [i, row] of rows.entries()) {
          const where = { product_id: saved.find((p) => p.sku === row.sku).id };
          const once = without.includes(i + 1) ? 0 : 1;
          expect(await db().inventory_movements.count({ where })).toBe(once);
          expect(await db().inventory_transactions.count({ where })).toBe(once);
        }
      }

      it('the time ends there: the row waits as stock_no_time and the next round loads it, once', async () => {
        const clock = new WorkClock();
        const given = reasonsGiven();
        onMovement(clock, (n) => n === 1 && clock.pass(14_000));
        const rows = products(1);
        const job = await load(a, rows);
        expect(given).toEqual([['stock_no_time']]);
        expect(await noticesOf(job)).toEqual({});
        await checkOnce(job, rows);
      });

      // The first part is one product; the other two go together. 7 s end the
      // time of that part, 14 s the one of the page.
      it.each([
        ['of its part', 7_000, []],
        ['of the page', 14_000, [['stock_no_time', 'stock_no_time']]],
      ])('the time %s ends in the last row of a part: the ones before it are loaded once', async (_label, ms, reasons) => {
        const clock = new WorkClock();
        const given = reasonsGiven();
        const movements = onMovement(clock, (n) => n === 3 && clock.pass(ms));
        const rows = products(3);
        const job = await load(a, rows);
        expect(movements.calls()).toBe(5);
        expect(given).toEqual(reasons);
        expect(await noticesOf(job)).toEqual({});
        await checkOnce(job, rows);
      });

      it('it ends there in every round: it says there was no time, in Spanish', async () => {
        const clock = new WorkClock();
        const movements = onMovement(clock, () => clock.pass(14_000));
        const rows = products(1);
        const job = await load(a, rows);
        // The page and its four rounds.
        expect(movements.calls()).toBe(5);
        const [notice] = Object.values(await noticesOf(job));
        expect(notice.reason).toBe('stock_no_time');
        expect(notice.message).not.toMatch(ENGLISH);
        await checkOnce(job, rows, [1]);
      });

      /** Another connection keeps anyone from writing movements while `then` runs; `done` is its end. */
      async function holdMovements(then: (other: any) => Promise<unknown>): Promise<{ done: Promise<unknown> }> {
        let done: Promise<unknown> = Promise.resolve();
        await new Promise<void>((locked, failed) => {
          done = db().$transaction(
            async (other: any) => {
              await other.$executeRawUnsafe(`SET LOCAL deadlock_timeout = '20s'`);
              await other.$executeRawUnsafe('LOCK TABLE "inventory_transactions" IN SHARE MODE');
              locked();
              await then(other);
            },
            { timeout: 60_000 },
          );
          done.catch(failed);
        });
        return { done };
      }

      it('another operation holds it (55P03): the row waits as stock_busy and goes in when it is free', async () => {
        let free: () => void = () => undefined;
        const freed = new Promise<void>((resolve) => (free = resolve));
        let other: { done: Promise<unknown> } | undefined;
        const given = reasonsGiven(() => free());
        onMovement(new WorkClock(), async () => {
          other ??= await holdMovements(() => freed);
        });
        const rows = products(1);
        const job = await createRun(a, rows);
        try {
          expect(await execute(a, job)).toBe('completed');
        } finally {
          free();
          await other?.done;
        }
        expect(given).toEqual([['stock_busy']]);
        expect(await noticesOf(job)).toEqual({});
        await checkOnce(job, rows);
      });

      it('a deadlock there (40P01): the row is tried again and loaded once', async () => {
        let other: { done: Promise<unknown> } | undefined;
        const movements = onMovement(new WorkClock(), async (n, tx, id) => {
          if (n > 1) return;
          const touch = (client: any) => client.products.update({ where: { id }, data: { updated_at: new Date() } });
          await touch(tx);
          other = await holdMovements((crossed) => touch(crossed));
        });
        const rows = products(1);
        const job = await load(a, rows);
        await other?.done;
        expect(movements.calls()).toBeGreaterThan(1);
        expect(await noticesOf(job)).toEqual({});
        await checkOnce(job, rows);
      });

      it('the write comes back without its row (SYS_BUSY_001): the row waits as stock_busy and the next round loads it, once (u5-51)', async () => {
        runner = runnerWith(new WorkClock());
        const given = reasonsGiven();
        const manager = StockLevelManager.prototype as any;
        const survived = manager.assertWriteSurvived;
        // Every try of the page; the next round finds it well.
        const lost = jest.spyOn(manager, 'assertWriteSurvived').mockImplementation(function (this: unknown, ...args: unknown[]) {
          if (given.length === 0) throw new VendixHttpException(ErrorCodes.SYS_BUSY_001);
          return survived.apply(this, args);
        });
        const rows = products(1);
        const job = await load(a, rows);
        expect(lost).toHaveBeenCalled();
        expect(given).toEqual([['stock_busy']]);
        expect(await noticesOf(job)).toEqual({});
        await checkOnce(job, rows);
      });

      it('a transaction that is really over never gets that far: going back to the savepoint fails first and the page is repeated (u5-51)', async () => {
        const gone = db().$transaction(
          async (tx: any) => {
            await tx.$executeRawUnsafe('SAVEPOINT s');
            await new Promise((resolve) => setTimeout(resolve, 400));
            await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT s');
          },
          { timeout: 100 },
        );
        await expect(gone).rejects.toMatchObject({ code: 'P2028' });
      });

      it('a movement the database refuses for what it says is write_failed: not tried again, told in Spanish', async () => {
        await db().$executeRawUnsafe('ALTER TABLE "inventory_transactions" ADD CONSTRAINT "u556_refused" CHECK ("quantity_change" <> 777) NOT VALID');
        restore = () => db().$executeRawUnsafe('ALTER TABLE "inventory_transactions" DROP CONSTRAINT "u556_refused"');
        const movements = onMovement(new WorkClock(), () => undefined);
        const rows = products(3, (i) => (i === 1 ? { stock_quantity: 777 } : {}));
        const job = await load(a, rows);
        expect(movements.calls()).toBe(3);
        const notices = await noticesOf(job);
        expect(Object.entries(notices).map(([n, e]) => [n, e.reason])).toEqual([['2', 'write_failed']]);
        expect(notices[2].message).toBe('Se guardó el producto, pero no su inventario: No se pudo registrar la existencia');
        await checkOnce(job, rows, [2]);
      });
    });

    it('a table without «Cantidad» keeps its pages of 100', async () => {
      const pages = pagesOf();
      const rows = products(150, () => ({ stock_quantity: null }));
      const job = await load(a, rows, { quantity: null });
      expect(pages.map((p) => p.length)).toEqual([100, 50]);
      expect(await itemsOf(job, 'products')).toHaveLength(150);
    });
  });

  it('without a movement for «Cantidad» no stock is written, and every row says so', async () => {
    const rows = products(2);
    const job = await load(a, rows, { quantity: null });
    const saved = await productsOf(a, rows);
    expect(saved).toHaveLength(2);
    expect(await db().inventory_adjustments.count({ where: { product_id: { in: saved.map((p) => p.id) } } })).toBe(0);
    expect(await itemsOf(job, 'inventory_adjustments')).toHaveLength(0);
    expect(Object.values(await noticesOf(job)).map((n) => n.reason)).toEqual(['invalid_movement', 'invalid_movement']);
  });

  it('two stores: the same file creates its own products, categories and stock in each one', async () => {
    const tag = uid();
    const rows = products(2, () => ({ category_names: `Compartida ${tag}` }));
    const jobA = await load(a, rows);
    const jobB = await load(b, rows);
    for (const [store, job] of [[a, jobA], [b, jobB]] as const) {
      expect(await productsOf(store, rows)).toHaveLength(2);
      expect(await db().categories.count({ where: { store_id: store.store_id, name: `Compartida ${tag}` } })).toBe(1);
      expect((await itemsOf(job)).every((i) => i.store_id === store.store_id)).toBe(true);
      const entries = await entriesOf(store, job, 2);
      expect(entries).toHaveLength(2);
      expect(entries.every((e) => e.store_id === store.store_id)).toBe(true);
    }
  });

  it('variants whose product row has an error are not hung on the previous product', async () => {
    const [previous, broken] = products(2);
    const rows = [previous, broken, { variant_size: 'S', sku: `${broken.sku}-S`, stock_quantity: 1 }];
    const job = await load(a, rows, { errors: [1] });
    const [saved] = await productsOf(a, [previous]);
    expect(saved.product_variants).toHaveLength(0);
    const last = (await rowsOf(job))[2];
    expect(last.status).toBe('error');
    expect(last.errors[0].message).toContain('la fila de su producto tiene un error');
    expect((await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } })).counters).toMatchObject({ created: 1, errors: 1 });
  });
});
