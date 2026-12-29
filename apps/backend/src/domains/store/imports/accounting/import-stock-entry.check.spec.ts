/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('../apply/import-apply.fakes-spec').bullmqDouble());

import * as fs from 'fs';
import * as path from 'path';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { TestingModule } from '@nestjs/testing';
import type { Cache } from 'cache-manager';
import { canonicalMappingKey } from '@common/services/data/default-account-mappings.data';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import type { FiscalGateService } from '@common/services/fiscal-gate.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { RequestContextService } from '@common/context/request-context.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import type { AccountMappingService } from '../../accounting/account-mappings/account-mapping.service';
import { AutoEntryService } from '../../accounting/auto-entries/auto-entry.service';
import { InventoryCostingModule } from '../../inventory/shared/inventory-costing.module';
import { FakeRedis, FixedPermissions, ManualSignals } from '../apply/import-apply.fakes-spec';
import { PlanFeatureGateService } from '../../subscriptions/services/plan-feature-gate.service';
import { bulkImportApp } from '../apply/import-apply.module.fakes-spec';
import { ImportApplyLockService } from '../apply/import-apply-lock.service';
import { ImportApplyQueueLauncher } from '../apply/import-apply.launcher';
import { ImportApplyShutdownSignals, PrismaImportApplyTransactions, SystemImportApplyClock } from '../apply/import-apply.providers';
import { ImportApplyRepository } from '../apply/import-apply.repository';
import { ImportApplyRunner } from '../apply/import-apply.runner';
import type { ImportApplyJobData } from '../apply/import-apply.types';
import { ImportSourceArchiveService } from '../archive/import-source-archive.service';
import { importCancelKey, type MovementKind } from '../contracts/imports-contract';
import { ImportSourceRemoveService } from '../ingest/import-source-remove.service';
import type { ImportProgressPublisher } from '../progress/import-progress.publisher';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { PrismaImportRevertInterruptedPages } from '../revert/import-revert-interrupted';
import { ImportRunControlService } from '../runs/import-run-control.service';
import { ImportRunOutcomesService } from '../runs/import-run-outcomes.service';
import { ImportRunsService } from '../runs/import-runs.service';
import { ImportApplyLauncher } from '../staging/import-apply-launcher';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import { ImportRunViewService } from '../staging/import-run-view.service';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import { ImportStagingService } from '../staging/import-staging.service';
import { ImportStockEntryCheck } from './import-stock-entry.check';
import { ImportStagingValidationService } from '../staging/import-staging-validation.service';

/**
 * u6-22 · stock inicial de lo que se crea, con sus asientos a la vista
 * (odd/tasks/importador-universal.md §18.4.2; D21, D9; S8, S18, S27).
 *
 * Como dueño de una tienda nueva, quiero ver antes de cargar cuántos asientos
 * se registrarán, por cuánto y en qué cuentas, y saber al final si falta
 * alguno y de qué producto, para confiar en mi inventario inicial.
 *
 * Pasos en pantalla: Importar → subir el Excel → Revisar («Se registrarán N
 * asientos…») → Cargar → resultado («N asientos registrados» o «Faltan 2
 * asientos por registrar» con sus productos).
 *
 * The REAL graph (staging, view, confirm, runner, stock writer, costing and
 * automatic entries) over a disposable Postgres. Doubles: Redis, queues, permissions of
 * the job and the copy of the original file.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_db_test \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/accounting/import-stock-entry.check.spec.ts
 */

interface SpecStore {
  organization_id: number;
  store_id: number;
  user_id: number;
}
type Cells = (string | number)[];
interface Sheet {
  target: 'products' | 'inventory_adjustments';
  movement: MovementKind;
  fields: string[];
  rows: Cells[];
  /** File it comes in, when the import has several. */
  file?: number;
}

const JOB = 'import-apply-u622';
const DEBIT_KEY = 'inventory.adjusted.inventory';
const CREDIT_KEY = 'inventory.initial_load.equity';
const migration = (name: string) =>
  fs.readFileSync(path.resolve(__dirname, `../../../../../prisma/migrations/${name}/migration.sql`), 'utf8');
/** Indexes that live only in the migrations. */
const INDEXES: string[] = [
  ...(migration('20270315090000_import_gateway_tables_v2').match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? []),
  ...(migration('20270306090100_drop_legacy_org_unique_indexes').match(/CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_[^"]*number[^"]*"[^;]*;/g) ?? []),
];
const PERMISSIONS = [
  'store:imports:use',
  ...['products', 'inventory:adjustments'].flatMap((m) => [`store:${m}:create`, `store:${m}:update`]),
];

const TAG = `${process.pid}${Date.now().toString(36)}`;
let sequence = 0;
const uid = (): string => `${TAG}${++sequence}`;

const PRODUCT_FIELDS = ['name', 'sku', 'base_price', 'cost_price', 'stock_quantity'];
const productsSheet = (rows: Cells[]): Sheet => ({ target: 'products', movement: 'create', fields: PRODUCT_FIELDS, rows });
const stockSheet = (rows: Cells[]): Sheet => ({
  target: 'inventory_adjustments',
  movement: 'initial_stock',
  fields: ['sku', 'quantity', 'unit_cost'],
  rows,
});
/** `[name, sku, price, cost, quantity]`. */
const item = (cost: number | string, quantity: number | string): Cells => {
  const tag = uid();
  return [`Producto ${tag}`, `N-${tag}`, 9_000, cost, quantity];
};

describeDestructiveE2E('u6-22 · stock inicial de lo que se crea y sus asientos (Postgres)', () => {
  jest.setTimeout(120_000);

  let app: TestingModule;
  let prisma: StorePrismaService;
  let validation: ImportStagingValidationService;
  let staging: ImportStagingService;
  let view: ImportRunViewService;
  let lifecycle: ImportRunLifecycleService;
  let runner: ImportApplyRunner;
  let signals: ManualSignals;

  const db = () => prisma.withoutScope() as any;
  const inStore = <T>(store: SpecStore, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated({ ...store, is_super_admin: false, is_owner: true, roles: ['owner'], permissions: PERMISSIONS } as any, fn);

  async function createStore(label: string, options: { organization_id?: number; industries?: string[] } = {}): Promise<SpecStore> {
    const tag = `${label}-${uid()}`.toLowerCase();
    const org = options.organization_id
      ? { id: options.organization_id }
      : await db().organizations.create({ data: { name: `Org ${tag}`, slug: `org-${tag}`, email: `org-${tag}@harness.test` } });
    const store = await db().stores.create({
      data: { organization_id: org.id, name: `Store ${tag}`, slug: `store-${tag}`, tax_id: String(900_000_000 + (Date.now() % 9_000_000) + ++sequence), ...(options.industries ? { industries: options.industries } : {}) },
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

  /** The file read and validated sheet by sheet, as «Revisar» shows it. */
  async function review(store: SpecStore, sheets: Sheet[]): Promise<{ id: number; public_id: string; tables: bigint[] }> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await db().import_runs.create({ data: { ...tenant, user_id: store.user_id, number: ++sequence, status: 'ready' } });
    const sources = new Map<number, { id: number }>();
    for (const file of new Set(sheets.map((s) => s.file ?? 0))) {
      sources.set(
        file,
        await db().import_sources.create({
          data: { ...tenant, run_id: run.id, file_name: `inventario-${file}.xlsx`, sha256: String(file).repeat(64), size_bytes: 1, storage_status: 'stored' },
        }),
      );
    }
    const tables: bigint[] = [];
    for (const [index, sheet] of sheets.entries()) {
      const key = `s${index + 1}`;
      const source = sources.get(sheet.file ?? 0) as { id: number };
      const table = await db().import_tables.create({
        data: {
          ...tenant,
          run_id: run.id,
          source_id: source.id,
          table_key: key,
          locator: `Hoja ${index + 1}`,
          target_key: sheet.target,
          movement: sheet.movement,
          status: 'ready',
          layout: 'grid',
          row_ledger: { first_row: 2, last_row: sheet.rows.length + 1, discarded: [] },
          column_map: sheet.fields.map((field, column_index) => ({
            column_index,
            header: field,
            field,
            ...(field === 'stock_quantity' ? { movement: 'initial_stock' } : {}),
          })),
        },
      });
      await db().import_staging_rows.createMany({
        data: sheet.rows.map((cells, i) => ({
          ...tenant,
          run_id: run.id,
          table_id: table.id,
          row_ref: `${source.id}:${key}:${i + 2}`,
          row_number: i + 2,
          group_key: `${source.id}:${key}:${i + 2}`,
          action: 'create',
          status: 'valid',
          data: {},
          raw: { cells: cells.map(String) },
        })),
      });
      await inStore(store, () => validation.revalidateTable(run, table.id));
      tables.push(table.id);
    }
    return { id: run.id, public_id: run.public_id, tables };
  }

  type Run = Awaited<ReturnType<typeof review>>;
  const current = (run: Run) => db().import_runs.findUniqueOrThrow({ where: { id: run.id } });
  const see = (store: SpecStore, run: Run) => inStore(store, async () => view.view(await current(run)));
  const rowsOf = (run: Run, table = 0): Promise<any[]> =>
    db().import_staging_rows.findMany({ where: { run_id: run.id, table_id: run.tables[table] }, orderBy: { id: 'asc' } });
  const codes = (row: any): string[] => (row.errors as any[]).map((e) => e.code);
  const confirm = async (store: SpecStore, run: Run) => {
    const { revision } = await current(run);
    return inStore(store, () => lifecycle.confirm(run.public_id, { revision }));
  };

  async function execute(store: SpecStore, run: Run): Promise<unknown> {
    await db().import_runs.update({ where: { id: run.id }, data: { apply_job_id: JOB } });
    const job: any = {
      run_id: run.id,
      public_id: run.public_id,
      ...store,
      roles: ['owner'],
      permissions: PERMISSIONS,
      request_id: `import-run-${run.public_id}`,
      kind: 'confirm',
      queued_attempts: 0,
      enqueued_at: new Date().toISOString(),
    };
    return inStore(store, () => runner.execute(job, JOB));
  }
  /** «Cargar» from the button to the end of the job. */
  const load = async (store: SpecStore, run: Run): Promise<unknown> => {
    await confirm(store, run);
    return execute(store, run);
  };

  const adjustmentsOf = (store: SpecStore) => db().inventory_adjustments.count({ where: { organization_id: store.organization_id } });
  const entriesOf = (store: SpecStore): Promise<any[]> =>
    db().accounting_entries.findMany({
      where: { organization_id: store.organization_id, source_type: 'inventory.adjusted' },
      include: { accounting_entry_lines: { include: { account: true } } },
    });

  async function product(store: SpecStore, stock: number): Promise<any> {
    const tag = uid();
    const created = await db().products.create({
      data: { store_id: store.store_id, name: `Existente ${tag}`, slug: `p-${tag}`.toLowerCase(), sku: `OLD-${tag}`, base_price: 1_000, cost_price: 400, stock_quantity: stock, state: 'active' },
    });
    const location = await db().inventory_locations.findFirstOrThrow({ where: { store_id: store.store_id } });
    await db().stock_levels.create({
      data: { product_id: created.id, location_id: location.id, quantity_on_hand: stock, quantity_available: stock, quantity_reserved: 0 },
    });
    return created;
  }

  /** The merchant chose for the concept an account of income: it does not mean it. */
  async function breakMapping(store: SpecStore, key: string): Promise<void> {
    const entity = await db().accounting_entities.findFirstOrThrow({ where: { store_id: store.store_id } });
    const account = await db().chart_of_accounts.findFirstOrThrow({
      where: { accounting_entity_id: entity.id, account_type: 'revenue', accepts_entries: true, is_active: true },
    });
    // A key of a balance group posts with its group's row (u3-10: the initial
    // stock follows «Apertura: patrimonio»), so that is the row that breaks it.
    const mapping_key = canonicalMappingKey(key);
    await db().accounting_account_mappings.deleteMany({ where: { organization_id: store.organization_id, store_id: store.store_id, mapping_key } });
    await db().accounting_account_mappings.create({
      data: { organization_id: store.organization_id, store_id: store.store_id, accounting_entity_id: entity.id, mapping_key, account_id: account.id, origin: 'user' },
    });
    await forgetMappings();
  }
  const fixMapping = async (store: SpecStore) => {
    await db().accounting_account_mappings.deleteMany({ where: { organization_id: store.organization_id } });
    await forgetMappings();
  };
  /** «Mapeo de cuentas» does it when it saves; here the rows are written straight. */
  const forgetMappings = () => app.get<Cache>(CACHE_MANAGER, { strict: false }).clear();

  beforeAll(async () => {
    assertDisposableDatabase();
    ({ app } = await bulkImportApp([InventoryCostingModule]));
    prisma = app.get(StorePrismaService, { strict: false });
    validation = app.get(ImportStagingValidationService, { strict: false });
    staging = app.get(ImportStagingService, { strict: false });
    view = app.get(ImportRunViewService, { strict: false });
    lifecycle = app.get(ImportRunLifecycleService, { strict: false });
    for (const sql of INDEXES) await db().$executeRawUnsafe(sql);
  });

  beforeEach(() => {
    jest.spyOn(app.get(ImportSourceArchiveService, { strict: false }), 'secure').mockResolvedValue([]);
    jest.spyOn(app.get(ImportApplyLauncher, { strict: false }), 'launch').mockResolvedValue(undefined as never);
    signals = new ManualSignals();
    runner = new ImportApplyRunner(
      new ImportApplyRepository(),
      new ImportApplyLockService(new FakeRedis() as any),
      app.get(ImportTargetRegistry, { strict: false }),
      new PrismaImportApplyTransactions(prisma),
      new FixedPermissions('all'),
      signals,
      new SystemImportApplyClock(),
    );
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await prisma?.$disconnect();
    await app?.close();
  });

  it('antes de cargar: un asiento por fila con costo y su suma, con las cuentas de la tienda; después, los mismos registrados y 0 líneas en la transitoria', async () => {
    const a = await createStore('A');
    const rows = [item(4_000, 5), item(1_250.5, 3), item(99.99, 7), item('', 10), item(0, 2), item(500, '')];
    const run = await review(a, [productsSheet(rows)]);
    const before = await see(a, run);
    expect(before).toMatchObject({ can_confirm: true, confirm_mode: 'load' });
    expect(before.stock_entry).toMatchObject({ applies: true, entries_count: 3, total: '24451.43', without_cost: 2, block: null });
    expect(before.stock_entry?.debit_account).toEqual({ code: expect.any(String), name: expect.any(String) });
    expect(before.stock_entry?.credit_account).toEqual({ code: expect.any(String), name: expect.any(String) });
    expect(before.stock_entry).not.toHaveProperty('created');

    await confirm(a, run);
    // Nothing written yet: the three are in process.
    expect((await see(a, run)).stock_entry).toMatchObject({ entries_count: 3, total: '24451.43', created: 0, in_process: 3, missing: 0 });
    expect(await execute(a, run)).toBe('completed');

    expect((await see(a, run)).stock_entry).toEqual({
      ...before.stock_entry,
      created: 3,
      in_process: 0,
      missing: 0,
      missing_products: [],
      unclassified: 0,
    });
    const entries = await entriesOf(a);
    expect(entries).toHaveLength(3);
    expect(entries.reduce((sum, e) => sum + Number(e.total_debit), 0)).toBeCloseTo(24_451.43, 2);
    const lines = entries.flatMap((e) => e.accounting_entry_lines);
    // Only the two accounts of the preview: nothing in the suspense one.
    expect(new Set(lines.filter((l: any) => Number(l.debit_amount) > 0).map((l: any) => l.account.code))).toEqual(new Set([before.stock_entry?.debit_account?.code]));
    expect(new Set(lines.filter((l: any) => Number(l.credit_amount) > 0).map((l: any) => l.account.code))).toEqual(new Set([before.stock_entry?.credit_account?.code]));
    expect(lines).toHaveLength(6);
  });

  it('un asiento que falla a propósito → missing 1 con su producto; mientras el motor no contesta, sigue en proceso', async () => {
    const a = await createStore('A');
    const rows = [item(1_000, 1), item(2_000, 2), item(3_000, 3)];
    const run = await review(a, [productsSheet(rows)]);
    const engine = app.get(AutoEntryService, { strict: false });
    const real = engine.onInventoryAdjusted.bind(engine);
    jest.spyOn(engine, 'onInventoryAdjusted').mockImplementation(async (data) => {
      if (data.cost_amount === 4_000) throw new Error('a propósito');
      return real(data);
    });
    expect(await load(a, run)).toBe('completed');
    const failed = await db().products.findFirstOrThrow({ where: { store_id: a.store_id, sku: rows[1][1] } });
    expect((await see(a, run)).stock_entry).toMatchObject({
      entries_count: 3,
      total: '14000.00',
      created: 2,
      in_process: 0,
      missing: 1,
      missing_products: [{ product_id: failed.id, variant_id: null, sku: rows[1][1], name: rows[1][0], amount: '4000.00' }],
    });

    await db().import_run_effects.updateMany({ where: { run_id: run.id, product_id: failed.id, kind: 'accounting_entry' }, data: { ref_status: 'emit_pending' } });
    expect((await see(a, run)).stock_entry).toMatchObject({ created: 2, in_process: 1, missing: 0, missing_products: [] });
  });

  it('hoja con existencias de productos ya cargados → «Ya existe», save_only, 0 ajustes y el inventario igual', async () => {
    const a = await createStore('A');
    const old = [await product(a, 0), await product(a, 12)];
    const run = await review(a, [stockSheet([[old[0].sku, 5, 100], [old[1].sku.toLowerCase(), 20, '']])]);
    const before = await see(a, run);
    expect(before).toMatchObject({ confirm_mode: 'save_only', can_confirm: true, stock_entry: null });
    expect(before.tables[0]).toMatchObject({ counts: { create: 0, skip: 2, error: 0 }, existing: { existing: 2 } });
    for (const row of await rowsOf(run)) {
      expect(row).toMatchObject({ action: 'skip', status: 'warning', matched_by: 'sku' });
      expect(row.errors).toEqual([
        expect.objectContaining({
          code: 'stock_of_existing',
          message: 'Este producto ya existe: su inventario no cambia. Cárgalo en Inventario → Ajustes → Carga con plantilla',
        }),
      ]);
    }
    await load(a, run);
    const outcomes = await db().import_row_outcomes.findMany({ where: { run_id: run.id } });
    expect(outcomes.map((o: any) => [o.outcome, o.failure_code, o.entity_id]).sort()).toEqual(old.map((p) => ['existing', 'stock_of_existing', p.id]).sort());
    expect(await adjustmentsOf(a)).toBe(0);
    const levels = await db().stock_levels.findMany({ where: { product_id: { in: old.map((p) => p.id) } }, orderBy: { product_id: 'asc' } });
    expect(levels.map((l: any) => Number(l.quantity_on_hand))).toEqual([0, 12]);
  });

  it('una hoja de existencias carga las de los productos que crea el mismo archivo, aunque vaya antes que Productos', async () => {
    const a = await createStore('A');
    const old = await product(a, 4);
    const created = [item(1_000, ''), item(2_000, '')];
    const stock = stockSheet([[created[0][1], 3, 1_500], [created[1][1], 2, ''], [old.sku, 9, ''], [`NO-${uid()}`, 1, '']]);
    const run = await review(a, [stock, productsSheet(created)]);
    expect((await rowsOf(run, 0)).map((r) => [r.action, ...codes(r)])).toEqual([['create'], ['create'], ['skip', 'stock_of_existing'], ['error', 'not_found']]);
    // 3 × 1.500 of the sheet + 2 × 2.000 of the cost of the product.
    expect((await see(a, run)).stock_entry).toMatchObject({ entries_count: 2, total: '8500.00' });

    // Without its Products sheet nobody creates them; back in, they load again.
    await inStore(a, async () => staging.setRowExcluded(run.public_id, run.tables[1], (await rowsOf(run, 1))[0].row_ref, (await current(run)).revision, true));
    expect(codes((await rowsOf(run, 0))[0])).toEqual(['not_found']);
    await inStore(a, async () => staging.setRowExcluded(run.public_id, run.tables[1], (await rowsOf(run, 1))[0].row_ref, (await current(run)).revision, false));
    expect((await rowsOf(run, 0))[0].action).toBe('create');

    await load(a, run);
    expect((await see(a, run)).stock_entry).toMatchObject({ entries_count: 2, total: '8500.00', created: 2, missing: 0 });
    const saved = await db().products.findMany({ where: { store_id: a.store_id, sku: { in: created.map((r) => r[1]) } }, include: { stock_levels: true }, orderBy: { id: 'asc' } });
    expect(saved.map((p: any) => p.stock_levels.reduce((n: number, s: any) => n + Number(s.quantity_on_hand), 0))).toEqual([3, 2]);
    expect(await db().inventory_adjustments.count({ where: { product_id: old.id } })).toBe(0);
  });

  it('variantes y dos bodegas: un asiento por variante y por bodega, con el costo que tendrá al cargar', async () => {
    const a = await createStore('A');
    const tag = uid();
    await db().inventory_locations.create({
      data: { organization_id: a.organization_id, store_id: a.store_id, name: `Norte ${tag}`, code: `NOR-${tag}`, type: 'warehouse', is_active: true },
    });
    const main = await db().inventory_locations.findFirstOrThrow({ where: { store_id: a.store_id, is_default: true } });
    const run = await review(a, [
      {
        target: 'products',
        movement: 'create',
        fields: ['name', 'sku', 'parent_sku', 'variant_size', 'base_price', 'cost_price'],
        rows: [
          [`Bota ${tag}`, `BO-${tag}`, '', '', 9_000, 3_000],
          [`Bota ${tag}`, `BO-${tag}-40`, `BO-${tag}`, '40', 9_000, 1_000.55],
          [`Bota ${tag}`, `BO-${tag}-41`, `BO-${tag}`, '41', 9_000, ''],
          [`Bota ${tag}`, `BO-${tag}-42`, `BO-${tag}`, '42', 9_000, 1_200.5],
        ],
      },
      {
        target: 'inventory_adjustments',
        movement: 'initial_stock',
        fields: ['sku', 'location', 'quantity', 'unit_cost'],
        rows: [
          [`BO-${tag}-40`, main.code, 3, 2_000],
          [`BO-${tag}-40`, `NOR-${tag}`, 2, ''],
          [`BO-${tag}-41`, main.code, 4, ''],
          [`BO-${tag}-42`, main.code, 2, ''],
          [`BO-${tag}`, main.code, 1, ''],
        ],
      },
    ]);
    // The parent keeps its stock by variant.
    expect((await rowsOf(run, 1)).map((r) => r.action)).toEqual(['create', 'create', 'create', 'create', 'error']);
    // 3 × 2.000 (its row) + 2 × 1.000,55 and 2 × 1.200,50 (their rows of Products) + 4 × 3.000 (the product's).
    expect((await see(a, run)).stock_entry).toMatchObject({ entries_count: 4, total: '22402.10', without_cost: 0 });
    await load(a, run);
    expect((await see(a, run)).stock_entry).toMatchObject({ entries_count: 4, total: '22402.10', created: 4, missing: 0 });
    expect((await entriesOf(a)).map((e) => Number(e.total_debit)).sort((x, y) => x - y)).toEqual([2_001.1, 2_401, 6_000, 12_000]);
  });

  it('el costo propio de una variante vale igual con la cantidad en la columna que en una hoja de existencias', async () => {
    const a = await createStore('A');
    const fields = ['name', 'sku', 'parent_sku', 'variant_size', 'base_price', 'cost_price', 'stock_quantity'];
    const boot = (tag: string, quantity: number | string): Sheet => ({
      target: 'products',
      movement: 'create',
      fields,
      rows: [
        [`Bota ${tag}`, `BO-${tag}`, '', '', 9_000, '', ''],
        [`Bota ${tag}`, `BO-${tag}-40`, `BO-${tag}`, '40', 9_000, 1_200, quantity],
      ],
    });
    const [column, sheet] = [uid(), uid()];
    const runs = [
      { tag: column, run: await review(a, [boot(column, 2)]) },
      { tag: sheet, run: await review(a, [stockSheet([[`BO-${sheet}-40`, 2, '']]), boot(sheet, '')]) },
    ];
    for (const { tag, run } of runs) {
      expect((await see(a, run)).stock_entry).toMatchObject({ entries_count: 1, total: '2400.00', without_cost: 0 });
      await load(a, run);
      expect((await see(a, run)).stock_entry).toMatchObject({ entries_count: 1, total: '2400.00', created: 1, missing: 0 });
      const variant = await db().product_variants.findFirstOrThrow({ where: { sku: `BO-${tag}-40`, products: { store_id: a.store_id } } });
      expect(Number(variant.cost_price)).toBe(1_200);
    }
  });

  it('corregir el costo en Productos cambia el de la hoja de existencias que no trae uno', async () => {
    const a = await createStore('A');
    const row = item(1_000, '');
    const run = await review(a, [productsSheet([row]), stockSheet([[row[1], 3, '']])]);
    expect((await see(a, run)).stock_entry).toMatchObject({ total: '3000.00' });
    const [first] = await rowsOf(run);
    await inStore(a, async () => staging.editRow(run.public_id, run.tables[0], first.row_ref, { revision: (await current(run)).revision, cells: { '3': '1.500' } } as any));
    expect((await see(a, run)).stock_entry).toMatchObject({ entries_count: 1, total: '4500.00' });
  });

  it('una celda con varias tallas y una cantidad no dice de cuál es: no se anuncia ni se carga', async () => {
    const a = await createStore('A');
    const tag = uid();
    const run = await review(a, [
      {
        target: 'products',
        movement: 'create',
        fields: ['name', 'sku', 'variant_size', 'base_price', 'cost_price', 'stock_quantity'],
        rows: [[`Camisa ${tag}`, `CA-${tag}`, 'S;M;L', 9_000, 1_000, 6]],
      },
    ]);
    expect((await see(a, run)).stock_entry).toBeNull();
    await load(a, run);
    expect(await adjustmentsOf(a)).toBe(0);
  });

  it('los saldos iniciales ya incluyen el inventario: carga las existencias sin anunciar ni crear asiento', async () => {
    const a = await createStore('A');
    const run = await review(a, [productsSheet([item(1_000, 5)])]);
    await db().import_decisions.create({
      data: {
        store_id: a.store_id, organization_id: a.organization_id, run_id: run.id, table_id: null,
        kind: 'opening_includes_subledgers', impact: 'high', status: 'resolved', options: [], chosen: { value: 'yes' },
      },
    });
    expect((await see(a, run)).stock_entry).toMatchObject({ entries_count: 0, total: '0.00', without_cost: 0, block: null });
    await load(a, run);
    expect(await adjustmentsOf(a)).toBe(1);
    expect(await entriesOf(a)).toHaveLength(0);
    expect((await see(a, run)).stock_entry).toMatchObject({ created: 0, missing: 0, in_process: 0 });
  });

  it('un fallo pasajero al leer las cuentas no deja cargar, no culpa al mapeo y la importación se abre', async () => {
    const a = await createStore('A');
    const run = await review(a, [productsSheet([item(1_000, 5)])]);
    // The ones the check uses: other modules have their own.
    const { mappings, fiscalGate } = app.get(ImportStockEntryCheck, { strict: false }) as unknown as { mappings: AccountMappingService; fiscalGate: FiscalGateService };
    for (const fail of [
      () => jest.spyOn(mappings, 'configuredMapping').mockRejectedValue(new Error('connection reset')),
      () => jest.spyOn(fiscalGate, 'isSubflowEnabled').mockRejectedValue(new Error('connection reset')),
    ]) {
      const spy = fail();
      expect(await see(a, run)).toMatchObject({
        can_confirm: false,
        stock_entry: { block: { mapping_keys: [], path: null, message: expect.stringMatching(/^No pudimos comprobar las cuentas del inventario\. Intenta de nuevo/) } },
      });
      const refusal: any = await confirm(a, run).catch((e) => e);
      expect(refusal.getStatus()).toBe(409);
      expect(JSON.stringify(refusal.getResponse())).toContain('stock_not_checked');
      spy.mockRestore();
    }
    expect(await see(a, run)).toMatchObject({ can_confirm: true, stock_entry: { block: null } });
  });

  it('la misma cantidad en la columna y en la hoja no se suma dos veces; con otra, la fila es un error', async () => {
    const a = await createStore('A');
    const rows = [item(1_000, 5), item(1_000, 5)];
    const run = await review(a, [productsSheet(rows), stockSheet([[rows[0][1], 5, ''], [rows[1][1], 8, '']])]);
    const sheet = await rowsOf(run, 1);
    expect(sheet.map((r) => [r.action, r.status, ...codes(r)])).toEqual([
      ['create', 'warning', 'stock_already_loaded'],
      ['error', 'error', 'stock_already_loaded'],
    ]);
    expect((await see(a, run)).stock_entry).toMatchObject({ entries_count: 2, total: '10000.00' });
    await load(a, run);
    expect(await adjustmentsOf(a)).toBe(2);
    expect((await see(a, run)).stock_entry).toMatchObject({ entries_count: 2, total: '10000.00', created: 2, missing: 0 });
  });

  it.each([
    [DEBIT_KEY, 'debit_account'],
    [CREDIT_KEY, 'credit_account'],
  ])('mapeo roto (%s): bloquea en la vista previa y en confirm, y dice dónde arreglarlo; sin la cantidad sí carga', async (key, side) => {
    const a = await createStore('A');
    const run = await review(a, [productsSheet([item(1_000, 5)])]);
    // It worked when the person opened the preview, and breaks before «Cargar».
    expect(await see(a, run)).toMatchObject({ can_confirm: true, stock_entry: { block: null } });
    await breakMapping(a, key);
    const broken = await see(a, run);
    expect(broken.can_confirm).toBe(false);
    expect(broken.stock_entry).toMatchObject({
      [side]: null,
      entries_count: 1,
      block: { mapping_keys: [key], path: '/admin/accounting/account-mappings', message: expect.stringMatching(/^No podemos cargar el inventario: la cuenta de «.+» no sirve\./) },
    });
    const refusal: any = await confirm(a, run).catch((e) => e);
    expect(refusal.getStatus()).toBe(409);
    expect(JSON.stringify(refusal.getResponse())).toContain('stock_mapping');
    expect((await current(run)).status).toBe('ready');
    expect(await adjustmentsOf(a)).toBe(0);

    // The same file without the quantity.
    const without = await review(a, [productsSheet([item(1_000, '')])]);
    expect(await see(a, without)).toMatchObject({ can_confirm: true, stock_entry: null });

    await fixMapping(a);
    expect(await see(a, run)).toMatchObject({ can_confirm: true, stock_entry: { block: null } });
    expect(await load(a, run)).toBe('completed');
    expect((await see(a, run)).stock_entry).toMatchObject({ created: 1, missing: 0 });
  });

  it('ajustes de organización (u3-19): cada tienda responde por sus cuentas, también la bodega central', async () => {
    const a = await createStore('A');
    const c = await createStore('C', { organization_id: a.organization_id });
    const { organization_id } = a;
    const check = app.get(ImportStockEntryCheck, { strict: false });
    const block = (store_id: number | null) => inStore(a, () => check.accountsBlock({ organization_id, store_id }));
    expect([await block(a.store_id), await block(c.store_id)]).toEqual([null, null]);
    await breakMapping(c, CREDIT_KEY);
    expect(await block(a.store_id)).toBeNull();
    const broken = await block(c.store_id);
    expect(broken).toMatchObject({ mapping_keys: [CREDIT_KEY] });
    expect(broken?.message).toMatch(/^No podemos cargar el inventario: la cuenta de «.+» no sirve\. Corrígela en Mapeo de cuentas\.$/);
    // Two stores with their own NIT: the engine posts nothing for the central warehouse, so no account stops it.
    expect(await block(null)).toBeNull();
    const posts = (store_id: number | null) => inStore(a, () => check.posts({ organization_id, store_id }));
    expect([await posts(a.store_id), await posts(c.store_id), await posts(null)]).toEqual([true, true, false]);
  });

  it('«Continuar» una carga a medias tampoco carga stock con la cuenta rota', async () => {
    const a = await createStore('A');
    const run = await review(a, [productsSheet([item(1_000, 5)])]);
    await confirm(a, run);
    await db().import_runs.update({ where: { id: run.id }, data: { status: 'partial', undo_until: new Date(Date.now() + 6 * 86_400_000), completed_at: new Date() } });
    await breakMapping(a, CREDIT_KEY);
    const refusal: any = await inStore(a, () => lifecycle.continuePartial(run.public_id)).catch((e) => e);
    expect(JSON.stringify(refusal.getResponse?.())).toContain('stock_mapping');
    expect((await current(run)).status).toBe('partial');
    await fixMapping(a);
    await expect(inStore(a, () => lifecycle.continuePartial(run.public_id))).resolves.toEqual({ status: 'queued' });
  });

  /**
   * «Cargar», «Detener» and «Continuar» with the real services over ONE Redis:
   * the button hands its job over, the load reads the stop the control wrote,
   * and leaving the load clears its key. Doubles: Redis, the queue, the bell,
   * the audit and whoever listens to the end of the load.
   */
  function stoppableLoad(store: SpecStore, run: Run) {
    const redis = new FakeRedis() as any;
    const registry = app.get(ImportTargetRegistry, { strict: false });
    const outcomes = new ImportRunOutcomesService(prisma, { notify: async () => [] } as any, new EventEmitter2(), redis);
    const repo = new ImportApplyRepository(outcomes);
    const tx = new PrismaImportApplyTransactions(prisma);
    const locks = new ImportApplyLockService(redis);
    const control = new ImportRunControlService(
      app.get(ImportRunsService, { strict: false }),
      tx,
      repo,
      locks,
      { getJob: async () => null } as any,
      redis,
      { log: async () => undefined } as any,
      new PrismaImportRevertInterruptedPages(repo, registry),
      outcomes,
    );
    const jobs: { data: ImportApplyJobData; id: string }[] = [];
    const launcher = new ImportApplyQueueLauncher(
      tx,
      { enqueue: async (data: ImportApplyJobData, id: string) => void jobs.push({ data, id }) },
      repo,
    );
    jest.spyOn(app.get(ImportApplyLauncher, { strict: false }), 'launch').mockImplementation(((...args: Parameters<ImportApplyLauncher['launch']>) => launcher.launch(...args)) as never);

    const cancelKey = () => redis.exists(importCancelKey(run.public_id)) as Promise<number>;
    /** What each «Detener» answered and left written, read right after it. */
    const stops: { answer: string; status: string; cancel_requested_at: Date | null; key: number }[] = [];
    const stop = async (): Promise<void> => {
      const answer = await inStore(store, () => control.cancel(run.public_id));
      const { status, cancel_requested_at } = await current(run);
      stops.push({ answer, status, cancel_requested_at, key: await cancelKey() });
    };
    /** The load reports each page once it is saved: that is when the person stops it. */
    let pages = 0;
    const stopAfter = new Set<number>();
    const progress = {
      publish: async () => {
        pages += 1;
        if (stopAfter.has(pages)) await stop();
        return true;
      },
      publishPersisted: async () => true,
    } as unknown as ImportProgressPublisher;
    const worker = new ImportApplyRunner(
      repo,
      locks,
      registry,
      tx,
      new FixedPermissions('all'),
      new ImportApplyShutdownSignals(redis),
      new SystemImportApplyClock(),
      undefined,
      progress,
    );
    /** The worker takes the job the last button left in the queue. */
    const work = (): Promise<unknown> => {
      const { data, id } = jobs[jobs.length - 1];
      return inStore(store, () => worker.execute(data, id));
    };
    return { jobs, stops, stop, stopAfter, work, cancelKey, resume: () => inStore(store, () => lifecycle.continuePartial(run.public_id)) };
  }

  /** What the store has; repeated, a product shows up in `products`, its stock in `units` and its entry in `entries`. */
  async function loadedIn(store: SpecStore) {
    const saved: any[] = await db().products.findMany({ where: { store_id: store.store_id }, include: { stock_levels: true } });
    const entries = await entriesOf(store);
    return {
      products: saved.length,
      skus: new Set(saved.map((p) => p.sku)).size,
      units: [...new Set(saved.map((p) => p.stock_levels.reduce((n: number, s: any) => n + Number(s.quantity_on_hand), 0)))],
      adjustments: await adjustmentsOf(store),
      entries: entries.length,
      adjustments_with_entry: new Set(entries.map((e) => e.source_id)).size,
    };
  }
  const once = (n: number, units: number) => ({ products: n, skus: n, units: [units], adjustments: n, entries: n, adjustments_with_entry: n });

  it('«Continuar» después de «Detener», dos veces: la carga sigue hasta el final, sin repetir productos, existencias ni asientos', async () => {
    const a = await createStore('A');
    // With «Cantidad» a page has 50 rows (`STOCK_PAGE_ROWS`): 50, 50 and 5.
    const run = await review(a, [productsSheet(Array.from({ length: 105 }, () => item(1_000, 5)))]);
    const { jobs, stops, stopAfter, work, cancelKey, resume } = stoppableLoad(a, run);
    const pagesDone = async () => (await db().import_tables.findUniqueOrThrow({ where: { id: run.tables[0] } })).apply_cursor.pages_done;
    stopAfter.add(1).add(2);
    await confirm(a, run);

    for (const page of [1, 2]) {
      expect(await work()).toBe('partial');
      // The real stop: asked while it loads, with its two signals.
      expect(stops).toHaveLength(page);
      expect(stops[page - 1]).toEqual({ answer: 'requested', status: 'applying', cancel_requested_at: expect.any(Date), key: 1 });
      // What was saved stays; the load answered the key, and the column is still there.
      expect(await current(run)).toMatchObject({ status: 'partial', cancel_requested_at: stops[page - 1].cancel_requested_at });
      expect(await cancelKey()).toBe(0);
      expect(await pagesDone()).toBe(page);
      expect(await loadedIn(a)).toEqual(once(50 * page, 5));

      await expect(resume()).resolves.toEqual({ status: 'queued' });
      expect(await current(run)).toMatchObject({ status: 'queued', cancel_requested_at: null });
    }

    expect(await work()).toBe('completed');
    expect(jobs.map((job) => job.data.kind)).toEqual(['confirm', 'continue', 'continue']);
    expect(await current(run)).toMatchObject({ status: 'completed', cancel_requested_at: null, counters: { created: 105, errors: 0 } });
    expect(await pagesDone()).toBe(3);
    expect(await loadedIn(a)).toEqual(once(105, 5));
    expect((await see(a, run)).stock_entry).toMatchObject({ entries_count: 105, total: '525000.00', created: 105, in_process: 0, missing: 0 });
  }, 180_000);

  it('«Cargar» otra vez una carga que se cayó antes de su primera página con «Detener» pedido: llega al final', async () => {
    const a = await createStore('A');
    const run = await review(a, [productsSheet([item(1_000, 5), item(1_000, 5)])]);
    const { stops, stop, work, cancelKey } = stoppableLoad(a, run);
    await confirm(a, run);
    // The person stops it while it prepares its first page, and it breaks right there.
    jest.spyOn(app.get(ImportTargetRegistry, { strict: false }).require('products') as any, 'previewTree').mockImplementationOnce(async () => {
      await stop();
      throw new Error('a propósito');
    });
    expect(await work()).toBe('ready');
    expect(stops).toEqual([{ answer: 'requested', status: 'applying', cancel_requested_at: expect.any(Date), key: 1 }]);
    // Back to «Listo para cargar» with nothing written, and the old request on the run.
    expect(await current(run)).toMatchObject({ status: 'ready', completed_at: null, cancel_requested_at: stops[0].cancel_requested_at });
    expect(await cancelKey()).toBe(0);
    expect(await loadedIn(a)).toMatchObject({ products: 0, adjustments: 0, entries: 0 });

    await confirm(a, run);
    expect(await current(run)).toMatchObject({ status: 'queued', cancel_requested_at: null });
    expect(await work()).toBe('completed');
    expect(await current(run)).toMatchObject({ status: 'completed', counters: { created: 2, errors: 0 } });
    expect(await loadedIn(a)).toEqual(once(2, 5));
  });

  /** Products already loaded and the stock sheet still to write. */
  async function halfLoaded(store: SpecStore): Promise<Run> {
    const row = item(1_000, '');
    const run = await review(store, [productsSheet([row]), stockSheet([[row[1], 3, '']])]);
    await confirm(store, run);
    const [pending] = await rowsOf(run, 1);
    await db().import_staging_rows.update({ where: { id: pending.id }, data: { status: 'error', action: 'error' } });
    await execute(store, run);
    expect(await db().products.count({ where: { store_id: store.store_id, sku: row[1] } })).toBe(1);
    expect(await adjustmentsOf(store)).toBe(0);
    await db().import_staging_rows.update({ where: { id: pending.id }, data: { action: pending.action, status: pending.status } });
    await db().import_row_outcomes.deleteMany({ where: { run_id: run.id, table_key: 's2' } });
    await db().import_runs.update({ where: { id: run.id }, data: { status: 'partial', undo_until: new Date(Date.now() + 6 * 86_400_000), completed_at: new Date() } });
    return run;
  }

  it('«Continuar» con los productos cargados y sus existencias pendientes: la cuenta rota la detiene', async () => {
    const a = await createStore('A');
    const run = await halfLoaded(a);
    await breakMapping(a, DEBIT_KEY);
    const refusal: any = await inStore(a, () => lifecycle.continuePartial(run.public_id)).catch((e) => e);
    expect(JSON.stringify(refusal.getResponse?.())).toContain('stock_mapping');
    await fixMapping(a);
    await expect(inStore(a, () => lifecycle.continuePartial(run.public_id))).resolves.toEqual({ status: 'queued' });
  });

  it('la contabilidad de inventario se enciende entre «Cargar» y «Continuar»: comprueba las cuentas y el resultado cuenta los asientos', async () => {
    const a = await createStore('A');
    const setInventory = async (inventory: boolean) => {
      const settings = { module_flows: { accounting: { enabled: true, inventory } } };
      await db().store_settings.upsert({ where: { store_id: a.store_id }, create: { store_id: a.store_id, settings }, update: { settings } });
      await forgetMappings();
    };
    await setInventory(false);
    const run = await halfLoaded(a);
    await breakMapping(a, DEBIT_KEY);
    await setInventory(true);
    const refusal: any = await inStore(a, () => lifecycle.continuePartial(run.public_id)).catch((e) => e);
    expect(JSON.stringify(refusal.getResponse?.())).toContain('stock_mapping');
    await fixMapping(a);
    await inStore(a, () => lifecycle.continuePartial(run.public_id));
    expect((await see(a, run)).stock_entry).toMatchObject({ applies: true, entries_count: 1, total: '3000.00', in_process: 1, debit_account: { code: expect.any(String) } });
  });

  it('contabilidad de inventario apagada → sin asiento ni bloqueo, aunque la cuenta esté rota', async () => {
    const a = await createStore('A');
    await breakMapping(a, DEBIT_KEY);
    await db().store_settings.create({ data: { store_id: a.store_id, settings: { module_flows: { accounting: { enabled: true, inventory: false } } } } });
    const run = await review(a, [productsSheet([item(1_000, 5)])]);
    const off = { applies: false, entries_count: 0, total: '0.00', without_cost: 0, block: null };
    expect(await see(a, run)).toMatchObject({ can_confirm: true, stock_entry: off });
    expect(await load(a, run)).toBe('completed');
    expect(await adjustmentsOf(a)).toBe(1);
    expect(await entriesOf(a)).toHaveLength(0);
    expect((await see(a, run)).stock_entry).toMatchObject(off);
  });

  it('todo sin costo: carga el inventario, sin asiento y lo dice; una cuenta rota no lo detiene', async () => {
    const a = await createStore('A');
    await breakMapping(a, DEBIT_KEY);
    const run = await review(a, [productsSheet([item('', 5), item(0, 2)])]);
    expect(await see(a, run)).toMatchObject({ can_confirm: true, stock_entry: { applies: true, entries_count: 0, total: '0.00', without_cost: 2, block: null } });
    await load(a, run);
    expect(await adjustmentsOf(a)).toBe(2);
    expect(await entriesOf(a)).toHaveLength(0);
    expect((await see(a, run)).stock_entry).toMatchObject({ entries_count: 0, without_cost: 2, created: 0, missing: 0 });
  });

  it('un plato preparado sin «Controla inventario» no lleva existencias: ni se cuenta ni se anuncia, y Revisar lo dice', async () => {
    const a = await createStore('A', { industries: ['restaurant'] });
    const [drink, dish, tracked] = [item(1_000, 5), item(1_000, 5), item(2_000, 1)];
    const other = item(1_000, '');
    const run = await review(a, [
      {
        target: 'products',
        movement: 'create',
        fields: [...PRODUCT_FIELDS, 'product_type', 'track_inventory'],
        rows: [[...drink, 'físico', ''], [...dish, 'preparado', ''], [...tracked, 'preparado', 'sí'], [...other, 'preparado', '']],
      },
      stockSheet([[other[1], 4, '']]),
    ]);
    const before = (await see(a, run)).stock_entry;
    expect(before).toMatchObject({ entries_count: 2, total: '7000.00' });
    expect((await rowsOf(run)).map((r) => codes(r).includes('stock_not_tracked'))).toEqual([false, true, false, false]);
    expect((await rowsOf(run, 1))[0]).toMatchObject({ action: 'error', errors: [{ field: 'sku', message: expect.stringContaining('seguimiento de inventario') }] });
    await load(a, run);
    expect((await see(a, run)).stock_entry).toMatchObject({ entries_count: 2, total: '7000.00', created: 2, missing: 0 });
    expect(await entriesOf(a)).toHaveLength(2);
  });

  it('varias bodegas y nadie dice cuál: pregunta antes de cargar, y con la respuesta cuenta y carga en esa', async () => {
    const a = await createStore('A');
    const tag = uid();
    const north = await db().inventory_locations.create({
      data: { organization_id: a.organization_id, store_id: a.store_id, name: `Norte ${tag}`, code: `NOR-${tag}`, type: 'warehouse', is_active: true },
    });
    const [column, sheet] = [item(1_000, 5), item(2_000, '')];
    const run = await review(a, [productsSheet([column, sheet]), stockSheet([[sheet[1], 3, '']])]);
    const before = await see(a, run);
    expect(before).toMatchObject({ can_confirm: false, stock_entry: { entries_count: 0, total: '0.00', without_location: 2 } });
    const cards = async () => (await inStore(a, async () => view.decisionsOf(await current(run)))).decisions.filter((d) => d.kind === 'location');
    const open = await cards();
    expect(open.map((d) => [d.table_id, d.impact, d.status])).toEqual(run.tables.map((id) => [String(id), 'high', 'open']));
    expect(open[0].options).toContainEqual({ value: String(north.id), label: north.name, description: north.code });

    for (const card of open) {
      await inStore(a, async () => staging.decide(run.public_id, BigInt(card.id), { revision: (await current(run)).revision, value: String(north.id) }));
    }
    expect((await cards()).map((d) => [d.status, d.chosen])).toEqual([['resolved', String(north.id)], ['resolved', String(north.id)]]);
    expect(codes((await rowsOf(run, 1))[0])).toEqual([]);
    expect(await see(a, run)).toMatchObject({ can_confirm: true, stock_entry: { entries_count: 2, total: '11000.00', without_location: 0 } });
    await load(a, run);
    expect((await see(a, run)).stock_entry).toMatchObject({ created: 2, missing: 0, total: '11000.00' });
    const moved = await db().inventory_adjustments.findMany({ where: { organization_id: a.organization_id } });
    expect(moved.map((m: any) => m.location_id)).toEqual([north.id, north.id]);
  });

  // ─── u6-28 · a qué bodega entra el inventario (§5.3.2, §14.5, §18.4) ──────

  const warehouse = (store: SpecStore, label: string) => {
    const tag = uid();
    return db().inventory_locations.create({
      data: { organization_id: store.organization_id, store_id: store.store_id, name: `${label} ${tag}`, code: `${label.toUpperCase()}-${tag}`, type: 'warehouse', is_active: true },
    });
  };
  const mainOf = (store: SpecStore) => db().inventory_locations.findFirstOrThrow({ where: { store_id: store.store_id, is_default: true } });
  const setActive = (id: number, is_active: boolean) => db().inventory_locations.update({ where: { id }, data: { is_active } });
  /** «Revisar» as its author opens it (`GET /store/imports/:id`). */
  const open = (store: SpecStore, run: Run) => inStore(store, async () => staging.open(await current(run)));
  /** What the analysis does when it ends. */
  const settle = async (store: SpecStore, run: Run) =>
    inStore(store, async () => app.get(ImportStagingDecisionsService, { strict: false }).settle(await current(run)));
  const locationCards = (run: Run): Promise<any[]> =>
    db().import_decisions.findMany({ where: { run_id: run.id, kind: 'location', status: { not: 'obsolete' } }, orderBy: { id: 'asc' } });
  const choose = async (store: SpecStore, run: Run, card: { id: bigint | string }, value: number) =>
    inStore(store, async () => staging.decide(run.public_id, BigInt(card.id), { revision: (await current(run)).revision, value: String(value) }));
  const refusalOf = async (store: SpecStore, run: Run): Promise<string> => {
    const refusal: any = await confirm(store, run).catch((e) => e);
    expect(refusal.getStatus?.()).toBe(409);
    return JSON.stringify(refusal.getResponse());
  };
  const placesOf = async (store: SpecStore): Promise<number[]> =>
    (await db().inventory_adjustments.findMany({ where: { organization_id: store.organization_id }, orderBy: { id: 'asc' } })).map((a: any) => a.location_id);

  it('dos bodegas: queda en needs_input, no confirma, analizar otra vez no duplica la tarjeta y una bodega ajena se rechaza', async () => {
    const [a, b] = [await createStore('A'), await createStore('B')];
    const north = await warehouse(a, 'Norte');
    const run = await review(a, [productsSheet([item(1_000, 5)])]);
    await settle(a, run);
    expect(await current(run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
    await refusalOf(a, run);
    await inStore(a, async () => validation.revalidateTable(await current(run), run.tables[0]));
    const cards = await locationCards(run);
    expect(cards).toHaveLength(1);

    const foreign = await mainOf(b);
    const refused: any = await choose(a, run, cards[0], foreign.id).catch((e) => e);
    expect(refused.getStatus()).toBeGreaterThanOrEqual(400);
    expect((await locationCards(run))[0]).toMatchObject({ status: 'open' });

    await choose(a, run, cards[0], north.id);
    expect((await current(run)).status).toBe('ready');
    expect(await open(a, run)).toMatchObject({ can_confirm: true, stock_entry: { entries_count: 1, total: '5000.00', without_location: 0 } });
    await load(a, run);
    expect(await placesOf(a)).toEqual([north.id]);
    expect(await entriesOf(a)).toHaveLength(1);
  });

  it('mapear después la columna de bodega, o llevar la tabla a otro módulo, cierra la tarjeta', async () => {
    const a = await createStore('A');
    const north = await warehouse(a, 'Norte');
    const row = item(1_000, '');
    const run = await review(a, [
      productsSheet([row]),
      { target: 'inventory_adjustments', movement: 'initial_stock', fields: ['sku', 'quantity', 'location'], rows: [[row[1], 2, north.code]] },
    ]);
    const setField = async (field: string | null) =>
      inStore(a, async () => staging.setColumn(run.public_id, run.tables[1], '2', { revision: (await current(run)).revision, field } as any));
    await setField(null);
    expect((await locationCards(run)).map((c) => c.status)).toEqual(['open']);
    expect((await current(run)).status).toBe('needs_input');
    await setField('location');
    expect(await locationCards(run)).toEqual([]);
    expect(await open(a, run)).toMatchObject({ status: 'ready', can_confirm: true, stock_entry: { without_location: 0 } });

    const other = await review(a, [productsSheet([item(1_000, 5)])]);
    expect(await locationCards(other)).toHaveLength(1);
    await inStore(a, async () => staging.moveTable(other.public_id, other.tables[0], { revision: (await current(other)).revision, target_key: 'customers' } as any));
    expect(await locationCards(other)).toEqual([]);
  });

  it('una bodega nueva entre Revisar y Cargar: no confirma y pregunta a cuál entra, en la columna y en la hoja', async () => {
    const a = await createStore('A');
    const [column, sheet] = [item(1_000, 5), item(2_000, '')];
    const run = await review(a, [productsSheet([column, sheet]), stockSheet([[sheet[1], 3, '']])]);
    expect(await open(a, run)).toMatchObject({ can_confirm: true, decisions: [] });
    const before = (await current(run)).revision;
    const north = await warehouse(a, 'Norte');

    expect(await refusalOf(a, run)).toContain('stock_location');
    const asked = await open(a, run);
    expect(asked).toMatchObject({ status: 'needs_input', can_confirm: false, revision: before + 1, stock_entry: { without_location: 2, block: null } });
    expect(asked.decisions.map((d) => [d.kind, d.table_id, d.status])).toEqual(run.tables.map((id) => ['location', String(id), 'open']));
    // Opening it again changes nothing.
    expect((await open(a, run)).revision).toBe(before + 1);

    for (const card of asked.decisions) await choose(a, run, card, north.id);
    expect(await open(a, run)).toMatchObject({ can_confirm: true, stock_entry: { entries_count: 2, total: '11000.00', without_location: 0 } });
    await load(a, run);
    expect(await placesOf(a)).toEqual([north.id, north.id]);
  });

  it('la bodega elegida se desactiva antes de confirmar: vuelve a preguntar, aunque quede una sola', async () => {
    const a = await createStore('A');
    const north = await warehouse(a, 'Norte');
    const row = item(2_000, '');
    const run = await review(a, [productsSheet([item(1_000, 5), row]), stockSheet([[row[1], 3, '']])]);
    for (const card of await locationCards(run)) await choose(a, run, card, north.id);
    expect((await open(a, run)).can_confirm).toBe(true);
    await setActive(north.id, false);

    expect(await refusalOf(a, run)).toContain('stock_location');
    expect(await adjustmentsOf(a)).toBe(0);
    const main = await mainOf(a);
    const asked = await open(a, run);
    expect(asked.can_confirm).toBe(false);
    expect(asked.decisions).toHaveLength(2);
    for (const card of asked.decisions) {
      expect(card).toMatchObject({ kind: 'location', status: 'open', chosen: null, options: [{ value: String(main.id) }], details: { unavailable: String(north.id) } });
    }
    // It keeps asking until somebody answers.
    expect((await open(a, run)).decisions.map((d) => d.status)).toEqual(['open', 'open']);
    for (const card of asked.decisions) await choose(a, run, card, main.id);
    expect((await open(a, run)).can_confirm).toBe(true);
    await load(a, run);
    expect(await placesOf(a)).toEqual([main.id, main.id]);
  });

  it('una tarjeta sin responder sigue a las bodegas de la tienda: ofrece las de ahora y se cierra si queda una', async () => {
    const a = await createStore('A');
    const north = await warehouse(a, 'Norte');
    const run = await review(a, [productsSheet([item(1_000, 5)])]);
    await settle(a, run);
    const south = await warehouse(a, 'Sur');
    expect((await open(a, run)).decisions[0].options.map((o) => o.value)).toContain(String(south.id));
    await setActive(south.id, false);
    await setActive(north.id, false);
    expect(await open(a, run)).toMatchObject({ status: 'ready', can_confirm: true, decisions: [], stock_entry: { entries_count: 1, without_location: 0 } });
  });

  it('la bodega que nombra la hoja se desactiva después de Revisar: la fila sale con error, no se queda esperando', async () => {
    const a = await createStore('A');
    const north = await warehouse(a, 'Norte');
    const row = item(1_000, '');
    const run = await review(a, [
      productsSheet([row]),
      { target: 'inventory_adjustments', movement: 'initial_stock', fields: ['sku', 'quantity', 'location'], rows: [[row[1], 2, north.code]] },
    ]);
    await setActive(north.id, false);
    expect(await refusalOf(a, run)).toContain('stock_location');
    expect(await open(a, run)).toMatchObject({ can_confirm: true, stock_entry: null });
    expect((await rowsOf(run, 1))[0]).toMatchObject({ action: 'error', errors: [{ field: 'location', code: 'not_found' }] });
  });

  it.each([true, false])('tienda sin bodegas activas (contabilidad encendida: %s): no confirma y dice que cree una; al crearla, carga ahí', async (inventory) => {
    const a = await createStore('A');
    await db().store_settings.create({ data: { store_id: a.store_id, settings: { module_flows: { accounting: { enabled: true, inventory } } } } });
    await setActive((await mainOf(a)).id, false);
    const row = item(2_000, '');
    const run = await review(a, [productsSheet([item(1_000, 5), row]), stockSheet([[row[1], 3, '']])]);
    const seen = await open(a, run);
    expect(seen).toMatchObject({
      can_confirm: false,
      confirm_mode: 'load',
      decisions: [],
      stock_entry: { applies: inventory, without_location: 2, block: { mapping_keys: [], path: null, message: expect.stringContaining('Crea una en Inventario') } },
    });
    expect(await refusalOf(a, run)).toMatch(/Crea una en Inventario.*stock_location|stock_location.*Crea una en Inventario/);
    const only = await warehouse(a, 'Nueva');
    expect(await open(a, run)).toMatchObject({ can_confirm: true, decisions: [], stock_entry: { without_location: 0, block: null } });
    await load(a, run);
    expect(await placesOf(a)).toEqual([only.id, only.id]);
  });

  it('otra persona de la tienda abre la importación: la ve, no la cambia', async () => {
    const a = await createStore('A');
    const run = await review(a, [productsSheet([item(1_000, 5)])]);
    await warehouse(a, 'Norte');
    const { revision } = await current(run);
    const seen = await RequestContextService.runIsolated(
      { ...a, user_id: a.user_id + 1_000_000, is_super_admin: false, is_owner: false, roles: [], permissions: ['store:imports:read'] } as any,
      async () => staging.open(await current(run)),
    );
    expect(seen).toMatchObject({ can_confirm: false, revision });
    expect(await locationCards(run)).toEqual([]);
  });

  it('un fallo al volver a preguntar no tumba la pantalla', async () => {
    const a = await createStore('A');
    const run = await review(a, [productsSheet([item(1_000, 5)])]);
    await warehouse(a, 'Norte');
    const spy = jest.spyOn(validation, 'refreshLocations').mockRejectedValue(new Error('connection reset'));
    expect(await open(a, run)).toMatchObject({ can_confirm: false, stock_entry: { without_location: 1 } });
    spy.mockRestore();
    expect((await open(a, run)).decisions).toHaveLength(1);
  });

  it('dos SKU de la tienda que solo cambian en mayúsculas: sin coincidencia exacta la fila es un error; con ella, «Ya existe»', async () => {
    const a = await createStore('A');
    const tag = uid().toLowerCase();
    const lower = `ab-${tag}`;
    for (const sku of [lower, `AB-${tag}`]) {
      const created = await product(a, 1);
      await db().products.update({ where: { id: created.id }, data: { sku } });
    }
    const run = await review(a, [stockSheet([[`Ab-${tag}`, 5, 100], [lower, 5, 100]])]);
    const [ambiguous, exact] = await rowsOf(run);
    expect(ambiguous).toMatchObject({ action: 'error', existing_id: null, errors: [{ field: 'sku', code: 'ambiguous', message: expect.stringContaining(`AB-${tag}`) }] });
    expect([exact.action, ...codes(exact)]).toEqual(['skip', 'stock_of_existing']);
    expect(await adjustmentsOf(a)).toBe(0);
  });

  it('varias bodegas sin existencias que cargar, o con su bodega en la hoja: no pregunta', async () => {
    const a = await createStore('A');
    const main = await db().inventory_locations.findFirstOrThrow({ where: { store_id: a.store_id } });
    await db().inventory_locations.create({
      data: { organization_id: a.organization_id, store_id: a.store_id, name: `Sur ${uid()}`, code: `SUR-${uid()}`, type: 'warehouse', is_active: true },
    });
    const row = item(1_000, '');
    const run = await review(a, [
      productsSheet([row]),
      { target: 'inventory_adjustments', movement: 'initial_stock', fields: ['sku', 'quantity', 'location'], rows: [[row[1], 2, main.code]] },
    ]);
    expect(await see(a, run)).toMatchObject({ can_confirm: true, stock_entry: { entries_count: 1, without_location: 0 } });
    expect(await db().import_decisions.count({ where: { run_id: run.id, kind: 'location' } })).toBe(0);
  });

  it('«Quitar archivo» de Productos: la hoja de existencias del otro archivo deja de prometer su carga', async () => {
    const a = await createStore('A');
    const row = item(1_000, '');
    const run = await review(a, [
      { ...productsSheet([row]), file: 1 },
      { ...stockSheet([[row[1], 3, '']]), file: 2 },
      { ...productsSheet([item(500, '')]), file: 3 },
    ]);
    expect((await see(a, run)).stock_entry).toMatchObject({ entries_count: 1 });
    const { source_id } = await db().import_tables.findUniqueOrThrow({ where: { id: run.tables[0] } });
    const removed = await inStore(a, async () => app.get(ImportSourceRemoveService, { strict: false }).remove(await current(run), source_id));
    const after = await inStore(a, () => staging.refreshStockSheets(run.public_id, removed.revision));
    expect(after.revision).toBe((await current(run)).revision);
    expect((await rowsOf(run, 1)).map((r) => [r.action, ...codes(r)])).toEqual([['error', 'not_found']]);
    expect((await see(a, run)).stock_entry).toBeNull();
  });

  it('la cuenta se rompe después de «Cargar»: el asiento queda en «Partidas por clasificar» y el resultado lo dice', async () => {
    const a = await createStore('A');
    const run = await review(a, [productsSheet([item(1_000, 5)])]);
    await confirm(a, run);
    await breakMapping(a, DEBIT_KEY);
    await execute(a, run);
    expect((await see(a, run)).stock_entry).toMatchObject({ created: 1, missing: 0, unclassified: 1 });
  });

  it('«Continuar» sin inventario pendiente no se bloquea por la cuenta, aunque falten asientos de una fila que falló', async () => {
    const a = await createStore('A');
    const run = await review(a, [productsSheet([item(1_000, 5), item(1_000, 5)])]);
    await confirm(a, run);
    const [, failed] = await rowsOf(run);
    await db().import_staging_rows.update({ where: { id: failed.id }, data: { status: 'error', action: 'error', errors: [{ code: 'x', message: 'x', severity: 'error' }] } });
    await execute(a, run);
    expect((await see(a, run)).stock_entry).toMatchObject({ created: 1 });
    await db().import_runs.update({ where: { id: run.id }, data: { status: 'partial', undo_until: new Date(Date.now() + 6 * 86_400_000), completed_at: new Date() } });
    await breakMapping(a, CREDIT_KEY);
    await expect(inStore(a, () => lifecycle.continuePartial(run.public_id))).resolves.toEqual({ status: 'queued' });
  });

  it('un producto que aparece entre Revisar y la carga conserva su inventario y su fila termina como «Ya existe»', async () => {
    const a = await createStore('A');
    const row = item(1_000, '');
    const run = await review(a, [productsSheet([row]), stockSheet([[row[1], 3, '']])]);
    await confirm(a, run);
    const tag = uid();
    const other = await db().products.create({
      data: { store_id: a.store_id, name: `Otro ${tag}`, slug: `o-${tag}`.toLowerCase(), sku: row[1], base_price: 1_000, state: 'active' },
    });
    await execute(a, run);
    const table = await db().import_tables.findUniqueOrThrow({ where: { id: run.tables[1] } });
    const outcome = await db().import_row_outcomes.findFirstOrThrow({ where: { run_id: run.id, table_key: table.table_key } });
    expect(outcome).toMatchObject({ outcome: 'existing', failure_code: 'stock_of_existing', entity_id: other.id });
    expect(await adjustmentsOf(a)).toBe(0);
  });

  it('el plan de la tienda no trae contabilidad automática → sin asiento ni bloqueo', async () => {
    const a = await createStore('A');
    await breakMapping(a, DEBIT_KEY);
    const plan = app.get(PlanFeatureGateService, { strict: false });
    const real = plan.isEnabled.bind(plan);
    jest.spyOn(plan, 'isEnabled').mockImplementation(async (feature, ...rest) => (feature === 'auto_accounting' ? false : real(feature, ...rest)));
    const run = await review(a, [productsSheet([item(1_000, 5)])]);
    expect(await see(a, run)).toMatchObject({ can_confirm: true, stock_entry: { applies: false, entries_count: 0, block: null } });
  });

  it('dos tiendas de la misma organización: la cuenta rota y los asientos de una no cuentan en la otra', async () => {
    const a = await createStore('A');
    const b = await createStore('B', { organization_id: a.organization_id });
    await breakMapping(b, DEBIT_KEY);
    const rows = [item(1_000, 5)];
    expect((await see(b, await review(b, [productsSheet(rows)]))).can_confirm).toBe(false);
    const run = await review(a, [productsSheet(rows)]);
    expect((await see(a, run)).stock_entry).toMatchObject({ entries_count: 1, total: '5000.00', block: null });
    await load(a, run);
    expect((await see(a, run)).stock_entry).toMatchObject({ created: 1, missing: 0 });
    // The product A just created is not of B: there its stock still finds nobody.
    expect(codes((await rowsOf(await review(b, [stockSheet([[rows[0][1], 3, '']])])))[0])).toEqual(['not_found']);
  });

  it('dos tiendas: la cuenta rota, los productos y los asientos de una no cuentan en la otra', async () => {
    const [a, b] = [await createStore('A'), await createStore('B')];
    await breakMapping(b, DEBIT_KEY);
    const rows = [item(1_000, 5)];
    const other = await review(b, [productsSheet(rows)]);
    expect((await see(b, other)).can_confirm).toBe(false);

    const run = await review(a, [productsSheet(rows)]);
    expect((await see(a, run)).stock_entry).toMatchObject({ entries_count: 1, total: '5000.00', block: null });
    await load(a, run);
    expect((await see(a, run)).stock_entry).toMatchObject({ created: 1, missing: 0 });
    expect(await entriesOf(b)).toHaveLength(0);

    // The product of A is not of B: there its SKU is still new.
    const stock = await review(b, [stockSheet([[rows[0][1], 3, '']])]);
    expect(codes((await rowsOf(stock))[0])).toEqual(['not_found']);
  });
});
