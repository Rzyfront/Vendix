/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('../apply/import-apply.fakes-spec').bullmqDouble());

import * as fs from 'fs';
import * as path from 'path';
import type { TestingModule } from '@nestjs/testing';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { RequestContextService } from '@common/context/request-context.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import { CostingMethodResolverService } from '../../inventory/shared/services/costing-method-resolver.service';
import { ImportStockEntryCheck } from '../accounting/import-stock-entry.check';
import { FakeRedis, FixedPermissions, ManualSignals } from '../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../apply/import-apply-lock.service';
import { bulkImportApp } from '../apply/import-apply.module.fakes-spec';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from '../apply/import-apply.providers';
import { ImportApplyRepository } from '../apply/import-apply.repository';
import { ImportApplyRunner } from '../apply/import-apply.runner';
import type { ImportExistingChoice } from '../contracts/import-decisions';
import type { ImportTargetKey } from '../contracts/imports-contract';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { PrismaImportRevertInterruptedPages } from '../revert/import-revert-interrupted';
import { ImportRevertRunner } from '../revert/import-revert.runner';
import {
  ImportRevertEngine,
  ImportRevertQueuePort,
  ImportRevertService,
  PrismaImportRevertStore,
  PrismaImportRevertTransactions,
  type ImportRevertJobData,
} from '../revert/import-revert.service';
import { ImportRunViewService, type StagingRowView } from '../staging/import-run-view.service';
import { ImportStagingService } from '../staging/import-staging.service';
import { ImportStagingValidationService } from '../staging/import-staging-validation.service';

/**
 * u6-17 · actualizar, reemplazar, crear aparte o dejar los repetidos
 * (odd/tasks/importador-universal.md §18.4.3; R21-3 = C, D2, D21).
 *
 * Como dueño que vuelve a subir su lista, quiero elegir en cada repetido, o en
 * todos a la vez, si lo actualizo, lo reemplazo, creo otro aparte o lo dejo
 * como está, viendo el antes y el después, para poner al día mi tienda sin
 * perder nada; y si me equivoco, deshacerlo.
 *
 * Pasos en pantalla: Importar → subir la lista → Revisar: 30 «Ya existe» →
 * «Actualizar» para todos → en 2, «Dejar como está» → Importar → cambian 28 y
 * solo en lo que trae el archivo → Deshacer → los 28 vuelven a como estaban.
 *
 * The REAL `BulkImportModule` graph, load and undo over a disposable
 * Postgres; doubles only for Redis, queues and permissions.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_db_test \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/match/import-existing-choice.postgres.spec.ts
 */

interface SpecStore {
  organization_id: number;
  store_id: number;
  user_id: number;
}
interface Preview {
  run: any;
  table_id: bigint;
  refs: string[];
}
type Cells = (string | number)[];
interface Sheet {
  fields: string[];
  rows: Cells[];
}

const JOB = 'import-apply-u617';
const migration = (name: string) => fs.readFileSync(path.resolve(__dirname, `../../../../../prisma/migrations/${name}/migration.sql`), 'utf8');
const INDEXES: string[] = [
  ...(migration('20270315090000_import_gateway_tables_v2').match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? []),
  ...(migration('20270306090100_drop_legacy_org_unique_indexes').match(/CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_[^"]*number[^"]*"[^;]*;/g) ?? []),
];
const PERMISSIONS = [
  'store:imports:use',
  'store:imports:revert',
  ...['products', 'customers', 'inventory:suppliers', 'inventory:adjustments'].flatMap((m) => [`store:${m}:create`, `store:${m}:update`]),
];

const TAG = `${process.pid}${Date.now().toString(36)}`;
let sequence = 0;
const uid = (): string => `${TAG}${++sequence}`;
/** EAN of the spec: 13 digits, never repeated. */
let ean = Number(String(Date.now()).slice(-7)) * 100_000;
const barcode = (): string => `7${String(++ean).padStart(12, '0')}`;
/** A company NIT without its verification digit. */
let nits = 900_000_000 + (Date.now() % 90_000_000);
const nit = (): string => String(++nits);


class MemoryQueue extends ImportRevertQueuePort {
  readonly jobs: { data: ImportRevertJobData; id: string }[] = [];
  async enqueue(data: ImportRevertJobData, id: string): Promise<void> {
    this.jobs.push({ data, id });
  }
}

describeDestructiveE2E('u6-17 · repetidos: actualizar, reemplazar, crear aparte o dejar como está (Postgres)', () => {
  jest.setTimeout(120_000);
  // A later phase lights it (u6-29).
  useImportScope();

  let app: TestingModule;
  let prisma: StorePrismaService;
  let registry: ImportTargetRegistry;
  let staging: ImportStagingService;
  let validation: ImportStagingValidationService;
  let view: ImportRunViewService;
  let runner: ImportApplyRunner;
  let undoService: ImportRevertService;
  let undoRunner: ImportRevertRunner;
  let queue: MemoryQueue;
  let current: SpecStore;

  const db = () => prisma.withoutScope() as any;
  const inStore = <T>(store: SpecStore, fn: () => Promise<T>, permissions = PERMISSIONS): Promise<T> =>
    RequestContextService.runIsolated({ ...store, is_super_admin: false, is_owner: true, roles: ['owner'], permissions } as any, fn);

  async function createStore(label: string, organizationId?: number): Promise<SpecStore> {
    const tag = `${label}-${uid()}`.toLowerCase();
    const organization_id =
      organizationId ?? (await db().organizations.create({ data: { name: `Org ${tag}`, slug: `org-${tag}`, email: `org-${tag}@harness.test` } })).id;
    const store = await db().stores.create({ data: { organization_id, name: `Store ${tag}`, slug: `store-${tag}`, tax_id: nit() } });
    const user = await db().users.create({
      data: { organization_id, username: `owner-${tag}`, email: `owner-${tag}@harness.test`, first_name: 'Dueño', last_name: label, password: 'not-a-real-hash' },
    });
    await db().store_users.create({ data: { store_id: store.id, user_id: user.id } });
    await db().inventory_locations.create({
      data: { organization_id, store_id: store.id, name: `Bodega ${tag}`, code: `B-${tag}`, type: 'store', is_active: true, is_default: true },
    });
    const out = { organization_id, store_id: store.id, user_id: user.id };
    await inStore(out, () =>
      new DefaultChartOfAccountsSeederService(app.get(GlobalPrismaService, { strict: false }), app.get(FiscalScopeService, { strict: false })).seed({
        organization_id,
        store_id: store.id,
      }),
    );
    current = out;
    return out;
  }

  /** One file, with a sheet per entry, read and validated as «Revisar» shows it. */
  async function previewSheets(store: SpecStore, target_key: ImportTargetKey, sheets: Sheet[]): Promise<Preview[]> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await db().import_runs.create({ data: { ...tenant, user_id: store.user_id, number: ++sequence, status: 'ready' } });
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'lista.xlsx', sha256: 'a'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    const out: Preview[] = [];
    for (const [index, { fields, rows }] of sheets.entries()) {
      const key = `s${index + 1}`;
      const table = await db().import_tables.create({
        data: {
          ...tenant,
          run_id: run.id,
          source_id: source.id,
          table_key: key,
          locator: `Hoja ${index + 1}`,
          target_key,
          movement: 'create',
          status: 'ready',
          layout: 'grid',
          row_ledger: { first_row: 2, last_row: rows.length + 1, discarded: [] },
          column_map: fields.map((field, column_index) => ({ column_index, header: field, field, ...(field === 'stock_quantity' ? { movement: 'initial_stock' } : {}) })),
        },
      });
      const refs = rows.map((_, i) => `${source.id}:${key}:${i + 2}`);
      await db().import_staging_rows.createMany({
        data: rows.map((cells, i) => ({
          ...tenant, run_id: run.id, table_id: table.id, row_ref: refs[i], row_number: i + 2, group_key: refs[i],
          action: 'create', status: 'valid', data: {}, raw: { cells: cells.map(String) },
        })),
      });
      await inStore(store, () => validation.revalidateTable(run, table.id));
      out.push({ run, table_id: table.id, refs });
    }
    return out;
  }
  const preview = async (store: SpecStore, target: ImportTargetKey, fields: string[], rows: Cells[]): Promise<Preview> =>
    (await previewSheets(store, target, [{ fields, rows }]))[0];

  const runOf = (p: Preview) => db().import_runs.findUniqueOrThrow({ where: { id: p.run.id } });
  const rowsOf = async (store: SpecStore, p: Preview): Promise<StagingRowView[]> =>
    inStore(store, async () => (await view.rowsPage(await runOf(p), p.table_id, { limit: 100 } as any)).rows);
  const chooseAll = async (store: SpecStore, p: Preview, choice: ImportExistingChoice, match?: 'existing' | 'possible' | 'other_store', permissions = PERMISSIONS) => {
    const { revision } = await runOf(p);
    return inStore(store, () => staging.setExistingChoices(p.run.public_id, p.table_id, { revision, choice, ...(match ? { match } : {}) }), permissions);
  };
  const choose = async (store: SpecStore, p: Preview, row: number, choice: ImportExistingChoice) => {
    const { revision } = await runOf(p);
    return (await inStore(store, () => staging.setExistingChoice(p.run.public_id, p.table_id, p.refs[row], { revision, choice }))).row as StagingRowView;
  };
  const edit = async (store: SpecStore, p: Preview, row: number, cells: Record<string, string | null>) => {
    const { revision } = await runOf(p);
    const { column_map } = await db().import_tables.findUniqueOrThrow({ where: { id: p.table_id } });
    const byColumn = Object.fromEntries(Object.entries(cells).map(([field, value]) => [String(column_map.findIndex((c: any) => c.field === field)), value]));
    return (await inStore(store, () => staging.editRow(p.run.public_id, p.table_id, p.refs[row], { revision, cells: byColumn }))).row as StagingRowView;
  };
  const codes = (row: StagingRowView) => row.issues.map((i) => i.code);
  const changed = (row: StagingRowView) => Object.fromEntries((row.changes ?? []).map((c) => [c.field, [c.before, c.after]]));
  const failure = async (promise: Promise<unknown>): Promise<any> =>
    promise.then(
      () => {
        throw new Error('expected a failure');
      },
      (error) => error,
    );

  /** «Importar»: the run through the real job. */
  async function load(store: SpecStore, p: Preview) {
    await db().import_runs.update({ where: { id: p.run.id }, data: { status: 'queued', apply_job_id: JOB, confirmed_revision: 0 } });
    const job: any = {
      run_id: p.run.id, public_id: p.run.public_id, ...store, roles: ['owner'], permissions: PERMISSIONS,
      request_id: `import-run-${p.run.public_id}`, kind: 'confirm', queued_attempts: 0, enqueued_at: new Date().toISOString(),
    };
    const outcome = await inStore(store, () => runner.execute(job, JOB));
    const run = await runOf(p);
    const items: any[] = await db().import_run_items.findMany({ where: { run_id: p.run.id }, orderBy: { id: 'asc' } });
    const results: any[] = await db().import_row_outcomes.findMany({ where: { run_id: p.run.id }, orderBy: [{ table_key: 'asc' }, { row_number: 'asc' }] });
    return { outcome, run, counters: run.counters as Record<string, number>, items, results };
  }
  /** «Deshacer todo». */
  async function undo(store: SpecStore, p: Preview): Promise<string> {
    await inStore(store, () => undoService.start(p.run.public_id, { scope: 'all' }));
    const { data, id } = queue.jobs[queue.jobs.length - 1];
    return inStore(store, () => undoRunner.execute(data, id));
  }

  async function product(store: SpecStore, data: Record<string, unknown> = {}): Promise<any> {
    const tag = uid();
    const name = (data.name as string) ?? `Existente ${tag}`;
    return db().products.create({
      data: { store_id: store.store_id, name, slug: `p-${tag}`.toLowerCase(), sku: `OLD-${tag}`, base_price: 1_000, cost_price: 400, stock_quantity: 7, state: 'active', ...data },
    });
  }

  async function customer(store: SpecStore, data: Record<string, unknown> = {}): Promise<any> {
    const tag = uid();
    const role = await db().roles.findFirstOrThrow({ where: { name: 'customer', organization_id: null } });
    const user = await db().users.create({
      data: {
        organization_id: store.organization_id,
        username: `c-${tag}`,
        email: `c-${tag}@harness.test`,
        first_name: 'Cliente',
        last_name: tag,
        password: 'not-a-real-hash',
        state: 'active',
        ...data,
      },
    });
    await db().user_roles.create({ data: { user_id: user.id, role_id: role.id } });
    await db().store_users.create({ data: { store_id: store.store_id, user_id: user.id } });
    return user;
  }

  const supplier = async (store: SpecStore, data: Record<string, unknown> = {}): Promise<any> => {
    const tag = uid();
    return db().suppliers.create({ data: { organization_id: store.organization_id, store_id: store.store_id, name: `Proveedor ${tag}`, code: `PV-${tag}`, ...data } });
  };
  const stocked = async (store: SpecStore, product_id: number, quantity: number, product_variant_id: number | null = null) => {
    const location = await db().inventory_locations.findFirstOrThrow({ where: { store_id: store.store_id } });
    await db().stock_levels.create({
      data: { product_id, product_variant_id, location_id: location.id, quantity_on_hand: quantity, quantity_available: quantity, quantity_reserved: 0 },
    });
  };
  const stockOf = async (product_id: number, product_variant_id: number | null = null): Promise<number> =>
    (await db().stock_levels.findMany({ where: { product_id, product_variant_id } })).reduce((sum: number, l: any) => sum + Number(l.quantity_on_hand), 0);

  /** Everything the person sees of the records, without dates. */
  const photo = async (table: 'products' | 'users' | 'suppliers', ids: number[]): Promise<any[]> => {
    const include = {
      products: { product_variants: { orderBy: { id: 'asc' } }, product_categories: true, product_tax_assignments: true },
      users: { addresses: true, store_users: true },
      suppliers: { addresses: true },
    }[table];
    const found = await db()[table].findMany({ where: { id: { in: ids } }, include, orderBy: { id: 'asc' } });
    return JSON.parse(JSON.stringify(found, (key, value) => (key === 'updated_at' ? undefined : typeof value === 'bigint' ? String(value) : value)));
  };
  /** Entries of the stock of a run, by debit and credit account. */
  async function entriesOf(store: SpecStore, p: Preview, expected: number): Promise<any[]> {
    const ids = (await db().import_run_items.findMany({ where: { run_id: p.run.id, entity: 'inventory_adjustments' } })).map((i: any) => i.entity_id);
    const read = () =>
      db().accounting_entries.findMany({
        where: { organization_id: store.organization_id, source_type: 'inventory.adjusted', source_id: { in: ids } },
        include: { accounting_entry_lines: { include: { account: true } } },
      });
    for (let i = 0; i < 100 && (await read()).length < expected; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    return read();
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    ({ app } = await bulkImportApp());
    prisma = app.get(StorePrismaService, { strict: false });
    registry = app.get(ImportTargetRegistry, { strict: false });
    staging = app.get(ImportStagingService, { strict: false });
    validation = app.get(ImportStagingValidationService, { strict: false });
    view = app.get(ImportRunViewService, { strict: false });
    for (const sql of INDEXES) await db().$executeRawUnsafe(sql);
    const role = { name: 'customer', organization_id: null, is_system_role: true };
    if (!(await db().roles.findFirst({ where: role }))) await db().roles.create({ data: role });
    const clock = new SystemImportApplyClock();
    runner = new ImportApplyRunner(
      new ImportApplyRepository(),
      new ImportApplyLockService(new FakeRedis() as any),
      registry,
      new PrismaImportApplyTransactions(prisma),
      new FixedPermissions('all'),
      new ManualSignals(),
      clock,
    );
    const store = new PrismaImportRevertStore();
    const tx = new PrismaImportRevertTransactions(prisma);
    queue = new MemoryQueue();
    const engine = new ImportRevertEngine(registry, store, tx, clock);
    undoService = new ImportRevertService(engine, store, tx, queue, clock, { notify: async () => [] } as any, new PrismaImportRevertInterruptedPages(new ImportApplyRepository(), registry));
    undoRunner = new ImportRevertRunner(engine, store, tx, new ImportApplyLockService(new FakeRedis() as any), new FixedPermissions('all'), new ManualSignals(), clock);
  });
  beforeEach(() => {
    // Global in the application, a double in this graph: the real one, for the stock the undo takes out.
    const costing = new CostingMethodResolverService(app.get(GlobalPrismaService, { strict: false }));
    jest
      .spyOn(StockLevelManager.prototype as any, 'resolveCostingMethodForStockUpdate')
      .mockImplementation((tx: any) => costing.resolveCostingMethod(current.organization_id, current.store_id, tx));
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await prisma?.$disconnect();
    await app?.close();
  });

  // ─── Aceptación ─────────────────────────────────────────────────────────

  interface Module {
    target: ImportTargetKey;
    table: 'products' | 'users' | 'suppliers';
    fields: string[];
    create(store: SpecStore): Promise<any>;
    /** One row of the file for `record`; its second column to change comes empty. */
    cells(record: any): Cells;
    written: string;
    empty: string;
    value(record: any): unknown;
  }
  const MODULES: Module[] = [
    {
      target: 'customers',
      table: 'users',
      fields: ['document_type', 'document_number', 'first_name', 'last_name', 'phone'],
      create: (store) => customer(store, { document_type: 'CC', document_number: nit(), phone: `3${nit()}` }),
      cells: (r) => ['CC', r.document_number, 'Nombre', 'Nuevo', ''],
      written: 'first_name',
      empty: 'phone',
      value: () => 'Nombre',
    },
    {
      target: 'suppliers',
      table: 'suppliers',
      fields: ['code', 'name', 'email', 'phone'],
      create: (store) => supplier(store, { phone: `60${nit()}`, notes: 'No tocar' }),
      cells: (r) => [r.code, r.name, `nuevo-${r.id}@harness.test`, ''],
      written: 'email',
      empty: 'phone',
      value: (r) => `nuevo-${r.id}@harness.test`,
    },
    {
      target: 'products',
      table: 'products',
      fields: ['sku', 'name', 'base_price', 'description'],
      create: (store) => product(store, { description: 'La de siempre', weight: 2 }),
      cells: (r) => [r.sku, r.name, 2_500, ''],
      written: 'base_price',
      empty: 'description',
      value: () => '2500',
    },
  ];

  it.each(MODULES)('$target: de 30 repetidos, «Actualizar» a todos y «Dejar como está» en 2: cambian 28, solo en lo que trae el archivo, y deshacer los devuelve', async (m) => {
    const a = await createStore('A');
    const old: any[] = [];
    for (let i = 0; i < 30; i += 1) old.push(await m.create(a));
    const ids = old.map((r) => r.id);
    const before = await photo(m.table, ids);
    const p = await preview(a, m.target, m.fields, old.map(m.cells));
    expect((await rowsOf(a, p)).map((r) => [r.action, r.existing_choice])).toEqual(Array(30).fill(['skip', 'keep']));

    expect(await chooseAll(a, p, 'update')).toMatchObject({ updated: 30, left: 0 });
    await choose(a, p, 3, 'keep');
    await choose(a, p, 7, 'keep');
    const rows = await rowsOf(a, p);
    expect(rows.filter((r) => r.action === 'update')).toHaveLength(28);
    expect(Object.keys(changed(rows[0]))).toContain(m.written);
    expect(changed(rows[0])).not.toHaveProperty(m.empty);

    const { counters, items, results } = await load(a, p);
    expect(counters).toMatchObject({ created: 0, updated: 28, skipped: 2, errors: 0 });
    expect(items).toHaveLength(28);
    expect(items.every((i) => i.action === 'updated' && i.before && i.after && i.after_hash)).toBe(true);
    expect(results.filter((r) => r.outcome === 'updated')).toHaveLength(28);
    const after = await photo(m.table, ids);
    for (const [i, record] of after.entries()) {
      if (i === 3 || i === 7) {
        expect(record).toEqual(before[i]);
        continue;
      }
      expect(String(record[m.written])).toBe(String(m.value(old[i])));
      expect(record[m.empty]).toEqual(before[i][m.empty]);
      // The same record, with everything the file does not bring.
      const own = Object.keys(changed(rows[i]));
      for (const key of Object.keys(record)) if (!own.includes(key)) expect([key, record[key]]).toEqual([key, before[i][key]]);
    }

    expect(await undo(a, p)).toBe('reverted');
    expect(await photo(m.table, ids)).toEqual(before);
  });

  it.each(MODULES)('$target: con «Reemplazar» la celda vacía limpia el dato, lo obligatorio y las columnas ausentes quedan, y deshacer lo devuelve', async (m) => {
    const a = await createStore('A');
    const record = await m.create(a);
    const before = await photo(m.table, [record.id]);
    const p = await preview(a, m.target, m.fields, [m.cells(record)]);
    await chooseAll(a, p, 'replace');
    const [row] = await rowsOf(a, p);
    expect(row).toMatchObject({ action: 'update', existing_choice: 'replace' });
    expect(changed(row)[m.empty]).toEqual([String(before[0][m.empty]), null]);
    expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
    const [now] = await photo(m.table, [record.id]);
    expect(now[m.empty]).toBeNull();
    expect(String(now[m.written])).toBe(String(m.value(record)));
    const own = Object.keys(changed(row));
    for (const key of Object.keys(now)) if (!own.includes(key)) expect([key, now[key]]).toEqual([key, before[0][key]]);
    expect(await undo(a, p)).toBe('reverted');
    expect(await photo(m.table, [record.id])).toEqual(before);
  });

  it.each([
    { target: 'products' as const, table: 'products' as const, fields: ['sku', 'name', 'base_price', 'description'], create: product, cells: (r: any): Cells => [r.sku, '', '', 'Otra'], kept: ['name', 'base_price'] },
    { target: 'suppliers' as const, table: 'suppliers' as const, fields: ['code', 'name', 'notes'], create: supplier, cells: (r: any): Cells => [r.code, '', 'Otra'], kept: ['name'] },
    {
      target: 'customers' as const, table: 'users' as const, fields: ['document_number', 'document_type', 'first_name', 'last_name', 'phone'],
      create: (s: SpecStore) => customer(s, { document_type: 'CC', document_number: nit() }), cells: (r: any): Cells => [r.document_number, 'CC', '', '', '3001112233'], kept: ['first_name', 'last_name'],
    },
  ])('$target: un obligatorio vacío nunca se limpia, ni con «Reemplazar»', async ({ target, table, fields, create, cells, kept }) => {
    const a = await createStore('A');
    const record = await create(a);
    const p = await preview(a, target, fields, [cells(record)]);
    await chooseAll(a, p, 'replace');
    expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
    const [now] = await photo(table, [record.id]);
    for (const field of kept) expect(String(now[field])).toBe(String(record[field]));
  });

  // ─── Crear aparte y posible repetido ────────────────────────────────────

  it('«Crear aparte» pide otro código mientras el suyo esté en uso; con uno libre crea otro registro y el de antes queda igual', async () => {
    const a = await createStore('A');
    const [p1, c1, s1] = [await product(a), await customer(a, { document_type: 'CC', document_number: nit() }), await supplier(a)];
    const cases: [ImportTargetKey, 'products' | 'users' | 'suppliers', any, string[], Cells, Record<string, string>][] = [
      ['products', 'products', p1, ['sku', 'name', 'base_price'], [p1.sku, `Aparte ${uid()}`, 900], { sku: `NEW-${uid()}` }],
      ['customers', 'users', c1, ['document_type', 'document_number', 'first_name', 'last_name'], ['CC', c1.document_number, 'Otra', 'Persona'], { document_number: nit() }],
      ['suppliers', 'suppliers', s1, ['code', 'name'], [s1.code, `Aparte ${uid()}`], { code: `NEW-${uid()}` }],
    ];
    for (const [target, table, record, fields, cells, free] of cases) {
      const before = await photo(table, [record.id]);
      const p = await preview(a, target, fields, [cells]);
      const refused = await choose(a, p, 0, 'create_separate');
      expect(refused).toMatchObject({ action: 'error', existing_choice: 'create_separate' });
      expect(codes(refused)).toContain('separate_key_in_use');
      expect(await edit(a, p, 0, free)).toMatchObject({ action: 'create' });
      expect((await load(a, p)).counters).toMatchObject({ created: 1, updated: 0, errors: 0 });
      expect(await photo(table, [record.id])).toEqual(before);
    }
  });

  it('en «Posible repetido» la persona dice que es el mismo, o lo crea aparte con su propio código', async () => {
    const a = await createStore('A');
    const name = `Café ${uid()}`;
    const old = await product(a, { name });
    const p = await preview(a, 'products', ['name', 'sku', 'base_price'], [[name, '', 3_000]]);
    const same = await choose(a, p, 0, 'update');
    expect(same).toMatchObject({ action: 'update', match: { by: 'name', existing_id: old.id } });
    expect(changed(same)).toEqual({ base_price: ['1000', '3000'] });
    const apart = await choose(a, p, 0, 'create_separate');
    expect(codes(apart)).toContain('separate_key_required');
    expect(await edit(a, p, 0, { sku: `CAF-${uid()}` })).toMatchObject({ action: 'create' });
    expect((await load(a, p)).counters).toMatchObject({ created: 1, updated: 0 });
    expect(Number((await db().products.findUnique({ where: { id: old.id } })).base_price)).toBe(1_000);
  });

  // ─── Entre la vista previa y la carga ───────────────────────────────────

  it('el registro que cambió después de la vista previa se deja como está, con su motivo; los demás se cargan', async () => {
    const a = await createStore('A');
    const [touched, other] = [await product(a), await product(a)];
    const p = await preview(a, 'products', ['sku', 'name', 'base_price'], [[touched.sku, touched.name, 5_000], [other.sku, other.name, 6_000]]);
    await chooseAll(a, p, 'update');
    await db().products.update({ where: { id: touched.id }, data: { base_price: 1_700 } });
    const { counters, items, results } = await load(a, p);
    expect(counters).toMatchObject({ updated: 1, skipped: 1, errors: 0 });
    expect(results.map((r) => [r.outcome, r.failure_code])).toEqual([['existing', 'changed_since_preview'], ['updated', null]]);
    expect(items.map((i) => i.entity_id)).toEqual([other.id]);
    expect(Number((await db().products.findUnique({ where: { id: touched.id } })).base_price)).toBe(1_700);
  });

  it('sin permiso de actualizar: 403, y nada cambia', async () => {
    const a = await createStore('A');
    const old = await supplier(a);
    const p = await preview(a, 'suppliers', ['code', 'name'], [[old.code, 'Otro nombre']]);
    const onlyCreate = ['store:imports:use', 'store:inventory:suppliers:create'];
    const { revision } = await runOf(p);
    for (const choice of ['update', 'replace'] as const) expect((await failure(chooseAll(a, p, choice, undefined, onlyCreate))).getStatus()).toBe(403);
    expect((await runOf(p)).revision).toBe(revision);
    expect((await rowsOf(a, p))[0]).toMatchObject({ action: 'skip', existing_choice: 'keep' });
    // Somebody with the permission chose it, and who loads does not have it.
    await chooseAll(a, p, 'update');
    const missing = (await inStore(a, async () => view.view(await runOf(p)), onlyCreate)).missing_permissions;
    expect(missing).toEqual([expect.objectContaining({ target: 'suppliers', movement: 'upsert' })]);
  });

  // ─── Inventario ─────────────────────────────────────────────────────────

  it('la cantidad de un producto existente entra como conteo, con su antes y después, su asiento por el motor, y deshacer la devuelve', async () => {
    const a = await createStore('A');
    const [more, less, same] = [await product(a), await product(a), await product(a)];
    for (const p of [more, less, same]) await stocked(a, p.id, 7);
    const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'stock_quantity'], [
      [more.sku, more.name, 1_000, 12],
      [less.sku, less.name, 1_000, 3],
      [same.sku, same.name, 1_000, 7],
    ]);
    await chooseAll(a, p, 'update');
    const rows = await rowsOf(a, p);
    expect(rows[0].changes).toEqual([expect.objectContaining({ field: 'stock_quantity', before: '7', after: '12', high_impact: true })]);
    expect(changed(rows[1])).toEqual({ stock_quantity: ['7', '3'] });
    expect(codes(rows[2])).toContain('nothing_to_change');

    const check = app.get(ImportStockEntryCheck, { strict: false });
    const planned = await inStore(a, async () => check.preview(await runOf(p)));
    expect(planned).toMatchObject({
      applies: true,
      entries_count: 0,
      block: null,
      counts: { surplus: { entries_count: 1, total: '2000.00' }, shrinkage: { entries_count: 1, total: '1600.00' }, without_cost: 0 },
    });
    expect(planned?.counts?.surplus.credit_account).toBeTruthy();
    expect(planned?.counts?.shrinkage.debit_account).toBeTruthy();

    const { counters } = await load(a, p);
    expect(counters).toMatchObject({ updated: 2, skipped: 1, errors: 0 });
    expect([await stockOf(more.id), await stockOf(less.id), await stockOf(same.id)]).toEqual([12, 3, 7]);
    const entries = await entriesOf(a, p, 2);
    expect(entries).toHaveLength(2);
    const sides = entries.map((e) => {
      const line = (side: 'debit_amount' | 'credit_amount') => e.accounting_entry_lines.find((l: any) => Number(l[side]) > 0);
      return [Number(e.total_debit), line('debit_amount').account.code, line('credit_amount').account.code];
    });
    expect(sides).toEqual(
      expect.arrayContaining([
        [2_000, planned?.counts?.surplus.debit_account?.code, planned?.counts?.surplus.credit_account?.code],
        [1_600, planned?.counts?.shrinkage.debit_account?.code, planned?.counts?.shrinkage.credit_account?.code],
      ]),
    );
    expect(await inStore(a, async () => check.result(await runOf(p)))).toMatchObject({ counts: { surplus: { created: 1, missing: 0 }, shrinkage: { created: 1, missing: 0 } } });

    expect(await undo(a, p)).toBe('reverted');
    expect([await stockOf(more.id), await stockOf(less.id)]).toEqual([7, 7]);
  });

  it('una cuenta del conteo que no sirve bloquea la carga; sin conteos no se pregunta por ella', async () => {
    const a = await createStore('A');
    const old = await product(a);
    await stocked(a, old.id, 7);
    const check = app.get(ImportStockEntryCheck, { strict: false });
    const mappings = (check as any).mappings;
    const real = mappings.decideManyInPlan.bind(mappings);
    jest.spyOn(mappings, 'decideManyInPlan').mockImplementation(async (org: any, entity: any, asked: any) => {
      const out = await real(org, entity, asked);
      return { ...out, decisions: out.decisions.map((d: any, i: number) => (asked[i].mapping_key === 'inventory.adjusted.shrinkage' ? { ...d, account: null } : d)) };
    });
    const planned = async (quantity: number) => {
      const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'stock_quantity'], [[old.sku, old.name, 1_000, quantity]]);
      await chooseAll(a, p, 'update');
      return inStore(a, async () => check.preview(await runOf(p)));
    };
    expect((await planned(3))?.block?.mapping_keys).toEqual(['inventory.adjusted.shrinkage']);
    expect((await planned(9))?.block).toBeNull();
  });

  it('una tienda con flujo de aprobación: tarjeta, solicitud, y el conteo entra una vez aprobado', async () => {
    const a = await createStore('A');
    const old = await product(a);
    await stocked(a, old.id, 7);
    await db().stores.update({ where: { id: a.store_id }, data: { industries: ['administration'] } });
    const definition = await db().workflow_definitions.create({
      data: { organization_id: a.organization_id, store_id: a.store_id, key: `govern-${uid()}`, created_by_user_id: a.user_id, name: 'Aprobar ajustes', status: 'active' },
    });
    const version = await db().workflow_versions.create({
      data: {
        store_id: a.store_id, definition_id: definition.id, version: 1, published_by_user_id: a.user_id, schema_version: 'vendix.workflow/v1',
        definition_hash: 'b'.repeat(64), definition: { governs: { operation: 'inventory_adjustment.create', min_amount: 0 } },
      },
    });
    await db().workflow_definitions.update({ where: { id: definition.id }, data: { published_version_id: version.id } });
    const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'stock_quantity'], [[old.sku, old.name, 1_500, 12]]);
    const card = () => db().import_decisions.findFirst({ where: { run_id: p.run.id, kind: 'approval' } });
    expect(await card()).toBeNull();
    await chooseAll(a, p, 'update');
    expect(await card()).toMatchObject({ status: 'open', impact: 'high' });
    await db().import_decisions.updateMany({ where: { run_id: p.run.id, kind: 'approval' }, data: { status: 'resolved', chosen: { value: 'request' } } });

    expect((await load(a, p)).run.status).toBe('needs_input');
    expect(await stockOf(old.id)).toBe(7);
    const gates = await db().workflow_approval_gates.findMany({ where: { store_id: a.store_id } });
    expect(gates).toHaveLength(1);
    await db().workflow_approval_gates.updateMany({ where: { store_id: a.store_id }, data: { status: 'approved' } });
    expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
    expect(await stockOf(old.id)).toBe(12);
  });

  // ─── Productos con variantes ────────────────────────────────────────────

  async function shirt(store: SpecStore, sizes: string[]): Promise<any> {
    const tag = uid();
    const parent = await product(store, { name: `Camiseta ${tag}`, sku: `CAM-${tag}`, track_inventory: true });
    for (const size of sizes) {
      await db().product_variants.create({ data: { product_id: parent.id, sku: `CAM-${tag}-${size}`, name: `Camiseta ${tag} ${size}`, attributes: { Talla: size } } });
    }
    return parent;
  }
  const variantsOf = (id: number): Promise<any[]> => db().product_variants.findMany({ where: { product_id: id }, orderBy: { sku: 'asc' } });

  it('«S; M; L» cuyo SKU ya existe sale «Ya existe» con su motivo, y con «Actualizar» solo agrega la talla que falta', async () => {
    const a = await createStore('A');
    const parent = await shirt(a, ['S', 'M']);
    // The product goes by another SKU: only the ones the tree makes are in the store.
    await db().products.update({ where: { id: parent.id }, data: { sku: `X-${parent.sku}`, name: 'Otra cosa' } });
    const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'variant_size'], [[parent.sku, parent.name, 1_000, 'S; M; L']]);
    const [row] = await rowsOf(a, p);
    expect(row).toMatchObject({ action: 'skip', match: { by: 'sku', existing_id: parent.id } });
    expect(row.issues[0].message).toContain(`mismo SKU ${parent.sku}-S`);
    await chooseAll(a, p, 'update');
    expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
    expect((await variantsOf(parent.id)).map((v) => v.attributes)).toEqual([{ Talla: 'L' }, { Talla: 'M' }, { Talla: 'S' }]);
    expect(await undo(a, p)).toBe('reverted');
    expect((await variantsOf(parent.id)).map((v) => v.attributes)).toEqual([{ Talla: 'M' }, { Talla: 'S' }]);
  });

  it('variante nueva de un producto existente: se agrega con su inventario inicial y la que ya estaba se cuenta', async () => {
    const a = await createStore('A');
    const parent = await shirt(a, ['S']);
    const [s] = await variantsOf(parent.id);
    await stocked(a, parent.id, 4, s.id);
    const p = await preview(a, 'products', ['parent_sku', 'sku', 'variant_size', 'base_price', 'cost_price', 'stock_quantity'], [
      [parent.sku, s.sku, 'S', 1_200, '', 9],
      [parent.sku, `${parent.sku}-XL`, 'XL', 1_300, 500, 6],
    ]);
    // `name` has no column: a variant takes it from its product.
    await chooseAll(a, p, 'replace');
    const rows = await rowsOf(a, p);
    expect(rows.map((r) => [r.action, r.existing_choice])).toEqual([['update', 'replace'], ['update', 'replace']]);
    expect(changed(rows[0])).toEqual({ base_price: ['1000', '1200'], stock_quantity: ['4', '9'] });
    const check = app.get(ImportStockEntryCheck, { strict: false });
    expect(await inStore(a, async () => check.preview(await runOf(p)))).toMatchObject({ entries_count: 1, total: '3000.00', counts: { surplus: { entries_count: 1 } } });
    expect((await load(a, p)).counters).toMatchObject({ updated: 2, errors: 0 });
    const [now, xl] = await variantsOf(parent.id);
    expect([now.id, Number(now.price_override), await stockOf(parent.id, now.id)]).toEqual([s.id, 1_200, 9]);
    expect([xl.attributes, Number(xl.price_override), await stockOf(parent.id, xl.id)]).toEqual([{ Talla: 'XL' }, 1_300, 6]);
    expect(Number((await db().products.findUnique({ where: { id: parent.id } })).base_price)).toBe(1_000);
  });

  it('la elección de una fila va con todo su producto', async () => {
    const a = await createStore('A');
    const parent = await shirt(a, ['S', 'M']);
    const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'parent_sku', 'variant_size'], [
      [parent.sku, parent.name, 1_100, '', ''],
      [`${parent.sku}-S`, '', '', parent.sku, 'S'],
      [`${parent.sku}-M`, '', '', parent.sku, 'M'],
    ]);
    await choose(a, p, 1, 'update');
    expect((await rowsOf(a, p)).map((r) => r.existing_choice)).toEqual(['update', 'update', 'update']);
  });

  it('un producto que archivó un deshacer: «Actualizar» lo reactiva y su «Cantidad» entra como la de uno nuevo, igual que en la vista previa', async () => {
    const a = await createStore('A');
    const sku = `BACK-${uid()}`;
    const fields = ['sku', 'name', 'base_price', 'cost_price', 'stock_quantity'];
    const first = await preview(a, 'products', fields, [[sku, `Vuelve ${sku}`, 1_000, 400, 5]]);
    expect((await load(a, first)).counters).toMatchObject({ created: 1 });
    await entriesOf(a, first, 1);
    expect(await undo(a, first)).toBe('reverted');
    const archived = await db().products.findFirst({ where: { store_id: a.store_id, sku } });
    expect(archived.state).toBe('archived');

    const p = await preview(a, 'products', fields, [[sku, `Vuelve ${sku}`, 1_500, 400, 8]]);
    await chooseAll(a, p, 'update');
    const [row] = await rowsOf(a, p);
    expect(changed(row)).toMatchObject({ record_state: ['Archivado', 'Activo'], base_price: ['1000', '1500'] });
    const check = app.get(ImportStockEntryCheck, { strict: false });
    expect(await inStore(a, async () => check.preview(await runOf(p)))).toMatchObject({ entries_count: 1, total: '3200.00' });
    expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
    expect(await db().products.findUnique({ where: { id: archived.id } })).toMatchObject({ state: 'active' });
    expect(await stockOf(archived.id)).toBe(8);
    await entriesOf(a, p, 1);
    expect(await undo(a, p)).toBe('reverted');
    const back = await db().products.findUnique({ where: { id: archived.id } });
    expect([back.state, Number(back.base_price), await stockOf(archived.id)]).toEqual(['archived', 1_000, 0]);
  });

  it.each(['create', 'upsert'])('un producto que archivó un deshacer, en una hoja «%s» sin elegir nada: si vuelve, su «Cantidad» entra o la fila lo dice, igual en la vista previa', async (movement) => {
    const a = await createStore('A');
    const sku = `VUELVE-${uid()}`;
    const fields = ['sku', 'name', 'base_price', 'cost_price', 'stock_quantity'];
    const first = await preview(a, 'products', fields, [[sku, `Vuelve ${sku}`, 1_000, 400, 5]]);
    await load(a, first);
    await entriesOf(a, first, 1);
    expect(await undo(a, first)).toBe('reverted');
    const archived = await db().products.findFirst({ where: { store_id: a.store_id, sku } });

    const p = await preview(a, 'products', fields, [[sku, `Vuelve ${sku}`, 1_000, 400, 8]]);
    await db().import_tables.updateMany({ where: { run_id: p.run.id }, data: { movement } });
    await inStore(a, () => validation.revalidateTable(p.run, p.table_id));
    const shown = await inStore(a, async () => app.get(ImportStockEntryCheck, { strict: false }).preview(await runOf(p)));
    const { results, counters } = await load(a, p);
    expect(counters).toMatchObject({ errors: 0 });
    const now = await db().products.findUnique({ where: { id: archived.id } });
    const stock = await stockOf(archived.id);
    if (now.state === 'active') {
      expect(stock).toBe(8);
      expect(shown).toMatchObject({ entries_count: 1, total: '3200.00' });
    } else {
      expect([stock, results[0].outcome]).toEqual([0, 'existing']);
      expect(shown?.entries_count ?? 0).toBe(0);
    }
  });

  it('marca y categorías del archivo se cambian y se deshacen; la que falta se crea', async () => {
    const a = await createStore('A');
    const old = await product(a);
    const brand = await db().brands.create({ data: { store_id: a.store_id, name: `Vieja ${uid()}`, slug: `vieja-${uid()}`, state: 'active' } });
    await db().products.update({ where: { id: old.id }, data: { brand_id: brand.id } });
    const before = await photo('products', [old.id]);
    const [marca, categoria] = [`Marca ${uid()}`, `Categoria ${uid()}`];
    const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'brand_name', 'category_names'], [[old.sku, old.name, 1_000, marca, categoria]]);
    await chooseAll(a, p, 'update');
    expect(changed((await rowsOf(a, p))[0])).toEqual({ brand_name: [brand.name, marca], category_names: [null, categoria] });
    expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
    const [now] = await photo('products', [old.id]);
    expect(now.brand_id).not.toBe(brand.id);
    expect(now.product_categories).toHaveLength(1);
    expect(await undo(a, p)).toBe('reverted');
    expect(await photo('products', [old.id])).toEqual(before);
  });

  // ─── Dos tiendas ────────────────────────────────────────────────────────

  it('cliente de otra tienda: «Actualizar» solo lo vincula, sin ver ni cambiar sus datos; «Reemplazar» no se ofrece; deshacer quita el vínculo', async () => {
    const a = await createStore('A');
    const b = await createStore('B', a.organization_id);
    const away = await customer(b, { document_type: 'CC', document_number: nit(), phone: `3${nit()}` });
    const before = await photo('users', [away.id]);
    const p = await preview(a, 'customers', ['document_type', 'document_number', 'first_name', 'last_name', 'phone'], [['CC', away.document_number, 'Intruso', 'Curioso', '3009998877']]);
    const [row] = await rowsOf(a, p);
    expect(row.existing_choices).toEqual(['keep', 'update', 'create_separate']);
    expect((await failure(chooseAll(a, p, 'replace', 'other_store'))).getStatus()).toBe(422);
    expect((await failure(choose(a, p, 0, 'replace'))).getStatus()).toBe(422);
    const linked = await choose(a, p, 0, 'update');
    expect(linked.action).toBe('update');
    expect(JSON.stringify(linked)).not.toContain(away.phone);
    expect(JSON.stringify(linked)).not.toContain(away.last_name);
    expect((await load(a, p)).counters).toMatchObject({ created: 0, updated: 1, errors: 0 });
    const [now] = await photo('users', [away.id]);
    expect(now.store_users.map((l: any) => l.store_id).sort()).toEqual([a.store_id, b.store_id].sort());
    expect({ ...now, store_users: null }).toEqual({ ...before[0], store_users: null });
    expect(await undo(a, p)).toBe('reverted');
    expect((await photo('users', [away.id]))[0].store_users.map((l: any) => l.store_id)).toEqual([b.store_id]);
  });

  it('dos tiendas con el mismo SKU: actualizar en una no toca la otra', async () => {
    const a = await createStore('A');
    const b = await createStore('B');
    const sku = `DOS-${uid()}`;
    const [own, other] = [await product(a, { sku }), await product(b, { sku })];
    const before = await photo('products', [other.id]);
    const p = await preview(a, 'products', ['sku', 'name', 'base_price'], [[sku, own.name, 7_000]]);
    await chooseAll(a, p, 'replace');
    expect((await load(a, p)).counters).toMatchObject({ updated: 1 });
    expect(Number((await db().products.findUnique({ where: { id: own.id } })).base_price)).toBe(7_000);
    expect(await photo('products', [other.id])).toEqual(before);
    expect((await failure(chooseAll(b, p, 'update'))).getStatus()).toBe(404);
  });

  // ─── Avisos entre filas y hojas (revisión 3c de u6-20) ──────────────────

  const CEDULA = '1020304050';
  it.each([
    { target: 'customers' as const, fields: ['document_type', 'document_number', 'first_name', 'last_name', 'legal_name'], one: ['CC', CEDULA, 'Ana', 'Uno', ''], two: ['NIT', `${CEDULA}-0`, 'Beto', 'Dos', 'Beto Dos SAS'], code: 'document_repeated_in_file' },
    { target: 'suppliers' as const, fields: ['document_type', 'tax_id', 'name', 'code'], one: ['CC', CEDULA, 'Prov Uno', 'U-1'], two: ['NIT', `${CEDULA}-0`, 'Prov Dos', 'U-2'], code: 'tax_id_repeated_in_file' },
  ])('$target: una cédula y el NIT de esa cédula, en dos filas y en dos hojas, avisan en las dos y se crean las dos', async ({ target, fields, one, two, code }) => {
    const { computeNitDv } = jest.requireActual('@common/utils/nit.util');
    const nitRow = two.map((cell) => cell.replace('-0', `-${computeNitDv(CEDULA)}`));
    const together = await createStore('A');
    const p = await preview(together, target, fields, [one, nitRow]);
    const rows = await rowsOf(together, p);
    expect(rows.map((r) => [r.action, codes(r).includes(code)])).toEqual([['create', true], ['create', true]]);
    expect((await load(together, p)).counters).toMatchObject({ created: 2, skipped: 0, errors: 0 });

    const apart = await createStore('B');
    const [p1, p2] = await previewSheets(apart, target, [{ fields, rows: [one] }, { fields, rows: [nitRow] }]);
    const both = [...(await rowsOf(apart, p1)), ...(await rowsOf(apart, p2))];
    expect(both.map((r) => [r.action, codes(r).includes(code)])).toEqual([['create', true], ['create', true]]);
    expect(both[0].issues.find((i) => i.code === code)?.message).toContain('Hoja 2');
    expect((await load(apart, p1)).counters).toMatchObject({ created: 2, skipped: 0, errors: 0 });
  });

  it('el mismo SKU en dos hojas se avisa antes de cargar, y el aviso se va al corregirlo', async () => {
    const a = await createStore('A');
    const fields = ['name', 'sku', 'base_price'];
    const sku = `H-${uid()}`;
    const [one, two] = await previewSheets(a, 'products', [{ fields, rows: [['Uno', sku, 1]] }, { fields, rows: [['Dos', sku, 2]] }]);
    expect(codes((await rowsOf(a, one))[0])).not.toContain('sku_repeated_in_file');
    const [second] = await rowsOf(a, two);
    expect(second.action).toBe('create');
    expect(second.issues.find((i) => i.code === 'sku_repeated_in_file')?.message).toContain('fila 2 de «Hoja 1»');
    expect(codes(await edit(a, two, 0, { sku: `${sku}-B` }))).not.toContain('sku_repeated_in_file');
    expect((await load(a, one)).counters).toMatchObject({ created: 2, errors: 0 });
  });
});
