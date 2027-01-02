/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('../apply/import-apply.fakes-spec').bullmqDouble());

import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import { Workbook } from 'exceljs';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { RequestContextService } from '@common/context/request-context.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { InventoryAdjustmentsService } from '../../inventory/adjustments/inventory-adjustments.service';
import { InventoryTransactionsService } from '../../inventory/transactions/inventory-transactions.service';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import { CostingMethodResolverService } from '../../inventory/shared/services/costing-method-resolver.service';
import { ImportArchiveRepository } from '../archive/import-archive.repository';
import { ImportArchiveWriterService } from '../archive/import-archive-writer.service';
import { versionedS3 } from '../archive/import-archive.world-spec';
import { importSourceArchiveKey } from '../cleanup/import-archive-key';
import { type ImportRunEntity, importRunEntitiesWhere } from '../common/import-run-entities.filter';
import { ImportStockEntryCheck } from '../accounting/import-stock-entry.check';
import { FakeRedis, FixedPermissions, ManualSignals } from '../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../apply/import-apply-lock.service';
import { bulkImportApp } from '../apply/import-apply.module.fakes-spec';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from '../apply/import-apply.providers';
import { ImportApplyRepository } from '../apply/import-apply.repository';
import { IMPORT_APPROVAL_IDLE_MS, ImportApplyReconciler } from '../apply/import-apply.reconciler';
import { ImportApplyRunner } from '../apply/import-apply.runner';
import { IMPORT_ENABLED_SCOPE, type ImportExistingChoice } from '../contracts/import-decisions';
import type { ImportTargetKey } from '../contracts/imports-contract';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { ImportReportsService } from '../reports/import-reports.service';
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
import { ImportRunControlService } from '../runs/import-run-control.service';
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
  // With the gate as it is (u6-29): the choices, the undo and nothing else.
  it('la compuerta de O2 está abierta sin que este spec la toque', () => {
    expect(IMPORT_ENABLED_SCOPE).toMatchObject({ existing_choices: ['keep', 'update', 'replace', 'create_separate'], undo: true, free_text: false, classifier: false });
  });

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
  /** What the person who loads may do. */
  const granted = new FixedPermissions('all');
  /** What the person who undoes may do. */
  const undoing = new FixedPermissions('all');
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
  async function previewSheets(store: SpecStore, target_key: ImportTargetKey, sheets: Sheet[], movement = 'create', permissions = PERMISSIONS): Promise<Preview[]> {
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
          movement,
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
      await inStore(store, () => validation.revalidateTable(run, table.id), permissions);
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
  /** Another operation holds the rows of `table` while `work` runs. */
  const held = async <T>(table: 'products' | 'users' | 'suppliers' | 'stock_levels', where: Record<string, unknown>, work: () => Promise<T>): Promise<T> => {
    const ids = (await db()[table].findMany({ where, select: { id: true } })).map((r: any) => r.id);
    return db().$transaction(
      async (tx: any) => {
        await tx.$queryRawUnsafe(`SELECT id FROM "${table}" WHERE id = ANY($1::int[]) FOR UPDATE`, ids);
        return work();
      },
      { maxWait: 10_000, timeout: 60_000 },
    );
  };
  /** «Reintentar filas con error», as the route does it. */
  async function retry(store: SpecStore, p: Preview): Promise<Preview> {
    const control = app.get(ImportRunControlService, { strict: false });
    const { public_id } = await inStore(store, () => control.retryErrors(p.run.public_id));
    await inStore(store, () => staging.reviewRetried(public_id));
    const run = await db().import_runs.findUniqueOrThrow({ where: { public_id } });
    const table = await db().import_tables.findFirstOrThrow({ where: { run_id: run.id } });
    const rows = await db().import_staging_rows.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } });
    return { run, table_id: table.id, refs: rows.map((r: any) => r.row_ref) };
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

  /** «Ver lo importado»: the filter of the list over what the real load wrote (e2-11). */
  const imported = (store: SpecStore, p: Preview, entity: ImportRunEntity = 'products') =>
    importRunEntitiesWhere(db(), store.store_id, p.run.public_id, entity);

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
      granted,
      new ManualSignals(),
      clock,
    );
    const store = new PrismaImportRevertStore();
    const tx = new PrismaImportRevertTransactions(prisma);
    queue = new MemoryQueue();
    const engine = new ImportRevertEngine(registry, store, tx, clock);
    undoService = new ImportRevertService(engine, store, tx, queue, clock, { notify: async () => [] } as any, new PrismaImportRevertInterruptedPages(new ImportApplyRepository(), registry));
    undoRunner = new ImportRevertRunner(engine, store, tx, new ImportApplyLockService(new FakeRedis() as any), undoing, new ManualSignals(), clock);
  });
  beforeEach(() => {
    // Global in the application, a double in this graph: the real one, for the stock the undo takes out.
    const costing = new CostingMethodResolverService(app.get(GlobalPrismaService, { strict: false }));
    jest
      .spyOn(StockLevelManager.prototype as any, 'resolveCostingMethodForStockUpdate')
      .mockImplementation((tx: any) => costing.resolveCostingMethod(current.organization_id, current.store_id, tx));
  });
  afterEach(() => {
    granted.granted = 'all';
    undoing.granted = 'all';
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

  it('en bloque: «Crear aparte» pide un código a cada fila, y el filtro «Posible repetido» solo elige esas', async () => {
    const a = await createStore('A');
    const name = `Té ${uid()}`;
    const [exact, alike] = [await product(a), await product(a, { name })];
    const p = await preview(a, 'products', ['sku', 'name', 'base_price'], [[exact.sku, exact.name, 2_000], ['', name, 3_000]]);
    expect(await chooseAll(a, p, 'update', 'possible')).toMatchObject({ updated: 1, left: 0 });
    expect((await rowsOf(a, p)).map((r) => [r.action, r.existing_choice])).toEqual([['skip', 'keep'], ['update', 'update']]);
    expect(await chooseAll(a, p, 'create_separate')).toMatchObject({ updated: 2, left: 0 });
    expect((await rowsOf(a, p)).map((r) => [r.action, r.existing_choice])).toEqual(Array(2).fill(['error', 'create_separate']));
    expect((await rowsOf(a, p)).map((r) => codes(r)[0])).toEqual(expect.arrayContaining(['separate_key_in_use', 'separate_key_required']));
    for (const row of [0, 1]) await edit(a, p, row, { sku: `AP-${uid()}` });
    const before = await photo('products', [exact.id, alike.id]);
    expect((await load(a, p)).counters).toMatchObject({ created: 2, updated: 0, errors: 0 });
    expect(await photo('products', [exact.id, alike.id])).toEqual(before);
  });

  it.each([
    {
      target: 'products' as const, fields: ['sku', 'name', 'base_price'], key: 'sku', create: product,
      cells: (r: any): Cells => [r.sku, r.name, 2_000], other: 'base_price', value: '2100',
    },
    {
      target: 'customers' as const, fields: ['document_type', 'document_number', 'first_name', 'last_name'], key: 'document_number',
      create: (s: SpecStore) => customer(s, { document_type: 'CC', document_number: nit() }), cells: (r: any): Cells => ['CC', r.document_number, 'Nueva', 'Persona'], other: 'first_name', value: 'Otra',
    },
    {
      target: 'suppliers' as const, fields: ['code', 'name', 'phone'], key: 'code', create: supplier,
      cells: (r: any): Cells => [r.code, r.name, '6011234567'], other: 'phone', value: '6017654321',
    },
  ])('$target: la elección es para ese registro: si la fila pasa a repetir otro vuelve a «Dejar como está»; si sigue en el mismo, se conserva', async ({ target, fields, key, create, cells, other, value }) => {
    const a = await createStore('A');
    const [first, second] = [await create(a), await create(a)];
    const p = await preview(a, target, fields, [cells(first)]);
    for (const choice of ['update', 'replace'] as const) {
      await edit(a, p, 0, { [key]: first[key] });
      expect(await choose(a, p, 0, choice)).toMatchObject({ action: 'update', existing_choice: choice, match: { existing_id: first.id } });
      expect(await edit(a, p, 0, { [other]: value })).toMatchObject({ action: 'update', existing_choice: choice, match: { existing_id: first.id } });
      expect(await edit(a, p, 0, { [key]: second[key] })).toMatchObject({ action: 'skip', existing_choice: 'keep', match: { existing_id: second.id } });
    }
    // Chosen again, now for that one.
    expect(await choose(a, p, 0, 'update')).toMatchObject({ action: 'update', existing_choice: 'update', match: { existing_id: second.id } });
    const { items } = await load(a, p);
    expect(items.map((i) => i.entity_id)).toEqual([second.id]);
  });

  // ─── Un proveedor de toda la organización (r7) ──────────────────────────

  const BANK = ['code', 'name', 'tax_id', 'phone', 'bank_name', 'bank_account_number'];
  it('con tiendas separadas, el proveedor compartido solo se deja como está o se crea aparte: su banco no cambia ni se borra', async () => {
    const a = await createStore('A');
    const shared = await supplier(a, { store_id: null, tax_id: nit(), phone: '6010000000', bank_name: 'Bancolombia', bank_account_number: '123' });
    const own = await supplier(a, { bank_name: 'Davivienda' });
    const before = await photo('suppliers', [shared.id]);
    const p = await preview(a, 'suppliers', BANK, [[shared.code, shared.name, shared.tax_id, '', 'Banco Ajeno', ''], [own.code, own.name, '', '', 'Nequi', '']]);
    const [row, mine] = await rowsOf(a, p);
    expect(row).toMatchObject({ action: 'skip', existing_choices: ['keep', 'create_separate'] });
    expect(messageOf(row, 'already_exists')).toContain('Desde esta tienda no se puede cambiar');
    expect(mine.existing_choices).toEqual(expect.arrayContaining(['update', 'replace']));
    for (const choice of ['update', 'replace'] as const) expect((await failure(choose(a, p, 0, choice))).getStatus()).toBe(422);
    expect(await chooseAll(a, p, 'replace')).toMatchObject({ updated: 1, left: 1 });
    expect((await rowsOf(a, p)).map((r) => [r.action, r.existing_choice])).toEqual([['skip', 'keep'], ['update', 'replace']]);
    expect((await load(a, p)).items.map((i) => i.entity_id)).toEqual([own.id]);
    expect(await photo('suppliers', [shared.id])).toEqual(before);
  });

  it('el proveedor que pasa a ser de la organización después de elegir «Reemplazar» tampoco cambia al cargar', async () => {
    const a = await createStore('A');
    const old = await supplier(a, { bank_name: 'Bancolombia' });
    const p = await preview(a, 'suppliers', ['code', 'name', 'bank_name'], [[old.code, old.name, 'Banco Ajeno']]);
    await chooseAll(a, p, 'replace');
    await db().suppliers.update({ where: { id: old.id }, data: { store_id: null } });
    expect((await load(a, p)).items).toEqual([]);
    expect((await photo('suppliers', [old.id]))[0].bank_name).toBe('Bancolombia');
  });

  it('con la organización operando junta, el proveedor compartido sí se actualiza', async () => {
    const a = await createStore('A');
    await db().organizations.update({ where: { id: a.organization_id }, data: { operating_scope: 'ORGANIZATION' } });
    const shared = await supplier(a, { store_id: null, bank_name: 'Bancolombia' });
    const p = await preview(a, 'suppliers', ['code', 'name', 'bank_name'], [[shared.code, shared.name, 'Nequi']]);
    await chooseAll(a, p, 'update');
    expect((await load(a, p)).items.map((i) => i.entity_id)).toEqual([shared.id]);
    expect((await photo('suppliers', [shared.id]))[0].bank_name).toBe('Nequi');
  });

  // ─── Entre la vista previa y la carga ───────────────────────────────────

  it('«Reintentar filas con error» conserva «Actualizar» y «Reemplazar», y la fila que encontró su registro ocupado se carga', async () => {
    const a = await createStore('A');
    const [one, two, free] = [await product(a, { description: 'Una' }), await product(a, { description: 'Dos' }), await product(a)];
    const before = await photo('products', [one.id, two.id]);
    const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'description'], [
      [one.sku, one.name, 2_000, ''],
      [two.sku, two.name, 3_000, ''],
      [free.sku, free.name, 4_000, 'Tres'],
    ]);
    await chooseAll(a, p, 'update');
    await choose(a, p, 1, 'replace');
    const first = await held('products', { id: { in: [one.id, two.id] } }, () => load(a, p));
    expect(first.counters).toMatchObject({ updated: 1, errors: 2 });
    expect(first.results.map((r) => [r.outcome, r.failure_code])).toEqual([['error', 'record_busy'], ['error', 'record_busy'], ['updated', null]]);
    // What the retry shows is what the record has TODAY.
    await db().products.update({ where: { id: one.id }, data: { base_price: 1_100 } });
    const child = await retry(a, p);
    const rows = await rowsOf(a, child);
    expect(rows.map((r) => [r.action, r.existing_choice, (r.match as { existing_id?: number })?.existing_id])).toEqual([['update', 'update', one.id], ['update', 'replace', two.id]]);
    expect(changed(rows[0])).toEqual({ base_price: ['1100', '2000'] });
    expect(changed(rows[1])).toEqual({ base_price: ['1000', '3000'], description: ['Dos', null] });
    expect((await runOf(child)).status).toBe('ready');
    expect((await load(a, child)).counters).toMatchObject({ created: 0, updated: 2, errors: 0 });
    const now = await db().products.findMany({ where: { id: { in: [one.id, two.id] } }, orderBy: { id: 'asc' } });
    expect(now.map((r: any) => [Number(r.base_price), r.description])).toEqual([[2_000, 'Una'], [3_000, null]]);
    expect(await undo(a, child)).toBe('reverted');
    expect((await photo('products', [two.id]))[0]).toEqual(before[1]);
  });

  it('un reintento cuyo registro cambia después de verse se deja como está, como en cualquier carga', async () => {
    const a = await createStore('A');
    const old = await supplier(a, { phone: '6010000000' });
    const p = await preview(a, 'suppliers', ['code', 'name', 'phone'], [[old.code, old.name, '6011111111'], [`N-${uid()}`, `Nuevo ${uid()}`, '']]);
    await chooseAll(a, p, 'update');
    expect((await held('suppliers', { id: old.id }, () => load(a, p))).counters).toMatchObject({ created: 1, updated: 0, errors: 1 });
    const child = await retry(a, p);
    await db().suppliers.update({ where: { id: old.id }, data: { phone: '6012222222' } });
    expect((await load(a, child)).results.map((r) => [r.outcome, r.failure_code])).toEqual([['existing', 'changed_since_preview']]);
    expect((await db().suppliers.findUnique({ where: { id: old.id } })).phone).toBe('6012222222');
  });

  it('al continuar solo cuentan los permisos de las filas que faltan: las elegidas ya cargadas no piden «Actualizar»', async () => {
    const a = await createStore('A');
    const old = await supplier(a);
    const p = await preview(a, 'suppliers', ['code', 'name'], [[old.code, 'Cambiado'], [`N-${uid()}`, `Nuevo ${uid()}`]]);
    await chooseAll(a, p, 'update');
    const onlyCreate = ['store:imports:use', 'store:inventory:suppliers:create'];
    const missing = () => inStore(a, async () => view.missingPermissionsOnContinue(await runOf(p)), onlyCreate);
    expect(await missing()).toEqual([expect.objectContaining({ target: 'suppliers', movement: 'upsert' })]);
    // The load stopped after the page of the first row.
    const [loaded] = await db().import_staging_rows.findMany({ where: { run_id: p.run.id }, orderBy: { id: 'asc' } });
    await db().import_tables.update({ where: { id: p.table_id }, data: { apply_cursor: { last_row_id: String(loaded.id), pages_done: 1, pages_seen: 1 } } });
    expect(await missing()).toEqual([]);
    granted.granted = onlyCreate;
    expect((await load(a, p)).items.map((i) => [i.action, i.row_ref])).toEqual([['created', p.refs[1]]]);
  });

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
    // Nor does the load itself, when the permission was taken away after «Importar».
    granted.granted = onlyCreate;
    const { items } = await load(a, p);
    expect(items).toEqual([]);
    expect((await db().suppliers.findUnique({ where: { id: old.id } })).name).toBe(old.name);
  });

  // ─── Direcciones, permisos de contacto y tipo de persona ────────────────

  const CONTACT = ['document_type', 'document_number', 'first_name', 'last_name', 'address_line_1', 'city', 'municipality_code', 'contact_consent'];
  const consentsOf = (record: any): string[] => record.store_users.map((l: any) => [l.whatsapp_consent, l.sms_consent, l.email_consent, l.ai_ads_consent].join());
  const saveAddress = (store: SpecStore, data: Record<string, unknown>) =>
    db().addresses.create({ data: { store_id: store.store_id, address_line1: 'Calle 1 # 2-3', city: 'Cali', country_code: 'CO', ...data } });

  it.each(['update', 'replace'] as const)('clientes, «%s»: la dirección con código DANE se agrega y el permiso de contacto cambia; deshacer quita la una y devuelve el otro', async (choice) => {
    const a = await createStore('A');
    const old = await customer(a, { document_type: 'CC', document_number: nit() });
    await saveAddress(a, { user_id: old.id, type: 'shipping', is_primary: true });
    const [before] = await photo('users', [old.id]);
    const p = await preview(a, 'customers', CONTACT, [['CC', old.document_number, old.first_name, old.last_name, 'Carrera 70 # 10-20', 'Medellín', '05001', 'Sí']]);
    await chooseAll(a, p, choice);
    const [row] = await rowsOf(a, p);
    expect(row.action).toBe('update');
    expect(changed(row)).toEqual({ address_line_1: [null, 'Carrera 70 # 10-20, Medellín'], contact_consent: [null, 'Sí'] });
    expect(codes(row)).toContain('address_added');
    expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
    const [now] = await photo('users', [old.id]);
    expect(now.addresses).toHaveLength(2);
    expect(now.addresses.find((x: any) => x.city === 'Medellín')).toMatchObject({ address_line1: 'Carrera 70 # 10-20', municipality_code: '05001', is_primary: false, store_id: a.store_id });
    expect(now.addresses.find((x: any) => x.city === 'Cali')).toEqual(before.addresses[0]);
    expect(consentsOf(now)).toEqual([expect.stringMatching(/^opted_in,opted_in,opted_in,/)]);
    expect(await undo(a, p)).toBe('reverted');
    const [back] = await photo('users', [old.id]);
    expect(back.addresses).toEqual(before.addresses);
    expect(consentsOf(back)).toEqual(consentsOf(before));
    expect({ ...back, store_users: null }).toEqual({ ...before, store_users: null });
  });

  it('un código DANE que no existe es error de su fila y no tumba la elección de las demás', async () => {
    const a = await createStore('A');
    const [bad, good] = [await customer(a, { document_type: 'CC', document_number: nit() }), await customer(a, { document_type: 'CC', document_number: nit() })];
    const p = await preview(a, 'customers', CONTACT, [
      ['CC', bad.document_number, bad.first_name, bad.last_name, 'Carrera 1', 'Medellín', '99999', ''],
      ['CC', good.document_number, 'Nombre', good.last_name, '', '', '', ''],
    ]);
    expect(await chooseAll(a, p, 'update')).toMatchObject({ updated: 2 });
    const rows = await rowsOf(a, p);
    expect(rows.map((r) => r.action)).toEqual(['error', 'update']);
    expect(codes(rows[0])).toContain('invalid_municipality');
    expect(await edit(a, p, 0, { municipality_code: '05001' })).toMatchObject({ action: 'update' });
    expect((await load(a, p)).counters).toMatchObject({ updated: 2, errors: 0 });
  });

  it('«Reemplazar» un cliente con la dirección y el permiso vacíos los conserva, y la fila lo dice', async () => {
    const a = await createStore('A');
    const old = await customer(a, { document_type: 'CC', document_number: nit() });
    await saveAddress(a, { user_id: old.id, type: 'shipping', is_primary: true });
    await db().store_users.updateMany({ where: { user_id: old.id }, data: { whatsapp_consent: 'opted_in' } });
    const p = await preview(a, 'customers', CONTACT, [['CC', old.document_number, 'Nombre', old.last_name, '', '', '', '']]);
    await chooseAll(a, p, 'replace');
    expect(codes((await rowsOf(a, p))[0])).toEqual(expect.arrayContaining(['address_kept', 'consent_kept']));
    expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
    const [now] = await photo('users', [old.id]);
    expect([now.first_name, now.addresses.length, now.store_users[0].whatsapp_consent]).toEqual(['Nombre', 1, 'opted_in']);
  });

  it('proveedores: «Actualizar» le pone la dirección nueva y con «Reemplazar» la vacía se la quita; deshacer devuelve la de antes', async () => {
    const a = await createStore('A');
    const fields = ['code', 'name', 'address_line1', 'city'];
    const cases: [ImportExistingChoice, Cells, unknown][] = [
      ['update', ['Avenida 9 # 1-1', 'Bogotá'], { address_line1: 'Avenida 9 # 1-1', city: 'Bogotá' }],
      ['update', ['', ''], { address_line1: 'Calle 1 # 2-3', city: 'Cali' }],
      ['replace', ['', ''], null],
    ];
    for (const [choice, address, expected] of cases) {
      const own = await saveAddress(a, { organization_id: a.organization_id });
      const old = await supplier(a, { address_id: own.id });
      const before = await photo('suppliers', [old.id]);
      const p = await preview(a, 'suppliers', fields, [[old.code, `Otro ${uid()}`, ...address]]);
      await chooseAll(a, p, choice);
      const [row] = await rowsOf(a, p);
      expect(row.action).toBe('update');
      expect('address_line1' in changed(row)).toBe(choice === 'replace' || address[0] !== '');
      expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
      const [now] = await photo('suppliers', [old.id]);
      if (expected === null) expect([now.address_id, now.addresses]).toEqual([null, null]);
      else expect(now.addresses).toMatchObject(expected as object);
      expect(await undo(a, p)).toBe('reverted');
      expect(await photo('suppliers', [old.id])).toEqual(before);
    }
  });

  it.each(['JURIDICA', 'Persona jurídica', ''])('una empresa con una sola columna de nombre («%s») cambia su razón social, y deshacer la devuelve', async (person) => {
    const a = await createStore('A');
    const old = await customer(a, { document_type: 'NIT', document_number: nit(), person_type: 'JURIDICA', first_name: '', last_name: '', legal_name: 'Acme SAS' });
    const before = await photo('users', [old.id]);
    const p = await preview(a, 'customers', ['document_type', 'document_number', 'person_type', 'full_name'], [['NIT', old.document_number, person, 'Acme Renovada SAS']]);
    await chooseAll(a, p, 'update');
    expect(changed((await rowsOf(a, p))[0])).toEqual({ legal_name: ['Acme SAS', 'Acme Renovada SAS'] });
    expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
    expect((await photo('users', [old.id]))[0]).toMatchObject({ person_type: 'JURIDICA', legal_name: 'Acme Renovada SAS' });
    expect(await undo(a, p)).toBe('reverted');
    expect(await photo('users', [old.id])).toEqual(before);
  });

  it('una persona natural con NIT no se vuelve empresa porque el archivo no diga el tipo; y una que sí lo diga necesita NIT', async () => {
    const a = await createStore('A');
    const natural = await customer(a, { document_type: 'NIT', document_number: nit(), first_name: 'Ana', last_name: 'Torres' });
    const p = await preview(a, 'customers', ['document_type', 'document_number', 'full_name', 'phone'], [['NIT', natural.document_number, 'Ana Torres', '3001112233']]);
    await chooseAll(a, p, 'update');
    expect(changed((await rowsOf(a, p))[0])).toEqual({ phone: [null, '3001112233'] });
    expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
    expect((await photo('users', [natural.id]))[0]).toMatchObject({ person_type: null, legal_name: null, first_name: 'Ana' });

    const cc = await customer(a, { document_type: 'CC', document_number: nit() });
    const q = await preview(a, 'customers', ['email', 'person_type', 'full_name'], [[cc.email, 'Jurídica', 'Ana Torres SAS']]);
    await chooseAll(a, q, 'update');
    const [refused] = await rowsOf(a, q);
    expect([refused.action, codes(refused).includes('legal_person_needs_nit')]).toEqual(['error', true]);
  });

  it('de jurídica a natural: el antes y después dice que pierde la razón social', async () => {
    const a = await createStore('A');
    const old = await customer(a, { document_type: 'NIT', document_number: nit(), person_type: 'JURIDICA', first_name: '', last_name: '', legal_name: 'Acme SAS' });
    const before = await photo('users', [old.id]);
    const p = await preview(a, 'customers', ['document_type', 'document_number', 'person_type', 'first_name', 'last_name'], [['NIT', old.document_number, 'Natural', 'Ana', 'Torres']]);
    await chooseAll(a, p, 'update');
    expect(changed((await rowsOf(a, p))[0])).toMatchObject({ legal_name: ['Acme SAS', null], first_name: [null, 'Ana'] });
    expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
    expect((await photo('users', [old.id]))[0]).toMatchObject({ person_type: 'NATURAL', legal_name: null, first_name: 'Ana', last_name: 'Torres' });
    expect(await undo(a, p)).toBe('reverted');
    expect(await photo('users', [old.id])).toEqual(before);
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
    // SKU and «Cantidad» only: the two counted, and not the one that already had it.
    expect(await imported(a, p)).toEqual({ id: { gte: more.id, lte: less.id } });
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

  /** Como dueño que no lleva la contabilidad del inventario, quiero saber igual que cambian mis cantidades (u5-04). */
  it('sin contabilidad del inventario: nuevos con stock y existentes que cambian, la vista previa dice las dos cosas, sin asientos', async () => {
    const a = await createStore('A');
    await db().store_settings.upsert({
      where: { store_id: a.store_id },
      create: { store_id: a.store_id, settings: { module_flows: { accounting: { enabled: true, inventory: false } } } },
      update: { settings: { module_flows: { accounting: { enabled: true, inventory: false } } } },
    });
    const old = await product(a);
    await stocked(a, old.id, 7);
    const fresh = `NUEVO-${uid()}`;
    const tag = uid();
    const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'stock_quantity', 'category_names', 'brand_name'], [
      [old.sku, old.name, 1_000, 12, '', ''],
      [fresh, 'Nuevo', 1_000, 4, `Cat ${tag} uno, Cat ${tag} dos`, `Marca ${tag}`],
    ]);
    await chooseAll(a, p, 'update');
    const seen = async () => inStore(a, async () => view.view(await runOf(p)));
    const none = { entries_count: 0, total: '0.00', debit_account: null, credit_account: null };
    const before = await seen();
    expect(before.stock_entry).toMatchObject({
      applies: false,
      entries_count: 0,
      initial_lines: { [String(p.table_id)]: 1 },
      location: expect.any(String),
      counts: { surplus: none, shrinkage: none, without_cost: 0 },
    });
    // Las categorías y marcas que anuncia son las que crea.
    expect(before.new_references).toEqual({ categories: 2, brands: 1 });
    await load(a, p);
    expect(await stockOf(old.id)).toBe(12);
    expect((await seen()).new_references).toEqual({ categories: 2, brands: 1 });
    expect(await db().categories.count({ where: { store_id: a.store_id, name: { contains: tag, mode: 'insensitive' } } })).toBe(2);
  });

  it('QUI-1471 · «#N/A» ni cambia ni borra lo que ya hay, con «Actualizar» ni con «Reemplazar»: la fila pide corregirlo', async () => {
    const a = await createStore('A');
    for (const choice of ['update', 'replace'] as const) {
      const old = await supplier(a, { phone: '6011111111' });
      const p = await preview(a, 'suppliers', ['code', 'name', 'phone'], [[old.code, old.name, '#N/A']]);
      await chooseAll(a, p, choice);
      const [row] = await rowsOf(a, p);
      expect(row.action).toBe('error');
      expect(codes(row)).toContain('sheet_error');
      expect((await edit(a, p, 0, { phone: '6012222222' })).action).toBe('update');
      await load(a, p);
      expect((await photo('suppliers', [old.id]))[0]).toMatchObject({ phone: '6012222222' });
    }
  });

  it('precio y cantidad del mismo producto en una fila: cambian los dos, y deshacer devuelve los dos', async () => {
    const a = await createStore('A');
    const old = await product(a);
    await stocked(a, old.id, 7);
    const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'stock_quantity'], [[old.sku, old.name, 1_500, 12]]);
    await chooseAll(a, p, 'update');
    expect(changed((await rowsOf(a, p))[0])).toEqual({ base_price: ['1000', '1500'], stock_quantity: ['7', '12'] });
    expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
    const price = async () => Number((await db().products.findUnique({ where: { id: old.id } })).base_price);
    expect([await price(), await stockOf(old.id)]).toEqual([1_500, 12]);
    expect(await imported(a, p)).toEqual({ id: { in: [old.id] } });
    expect(await undo(a, p)).toBe('reverted');
    expect(await imported(a, p)).toEqual({ id: { in: [] } });
    expect([await price(), await stockOf(old.id)]).toEqual([1_000, 7]);
  });

  it('si el conteo no entra, la fila que solo traía la cantidad queda «sin cambios» con su motivo; la que también traía precio queda actualizada', async () => {
    const a = await createStore('A');
    const [count, both] = [await product(a), await product(a)];
    for (const r of [count, both]) await stocked(a, r.id, 7);
    const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'stock_quantity'], [[count.sku, count.name, 1_000, 12], [both.sku, both.name, 1_500, 12]]);
    await chooseAll(a, p, 'update');
    const adjustments = app.get(InventoryAdjustmentsService, { strict: false });
    jest.spyOn(adjustments, 'createAdjustmentInTransaction').mockRejectedValue(Object.assign(new Error('lock timeout'), { code: '55P03' }));
    const { counters, results, items, run } = await load(a, p);
    expect(results.map((r) => [r.outcome, r.failure_code])).toEqual([['unchanged', 'stock_not_loaded'], ['updated', 'stock_not_loaded']]);
    // Of the updated ones the count says why too, apart from the created ones (u6-34).
    expect(run.tally.tables[0]).toMatchObject({ created_without_stock: 0, stock_reasons: {}, updated_without_stock: 1, updated_stock_reasons: { stock_busy: 1 } });
    expect(counters).toMatchObject({ updated: 1, skipped: 1, errors: 0 });
    expect(items.map((i) => [i.entity, i.entity_id])).toEqual([['products', both.id]]);
    const said = (await rowsOf(a, p)).map((r) => r.issues.find((i) => i.code === 'stock_not_loaded')?.message);
    expect(said[0]).toMatch(/^El producto quedó como estaba/);
    expect(said[1]).toMatch(/^Se guardó el producto, pero no su inventario/);
    expect([await stockOf(count.id), await stockOf(both.id)]).toEqual([7, 7]);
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

  /** The store asks for approval of every adjustment. */
  async function governed(a: SpecStore): Promise<void> {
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
  }

  it('una tienda con flujo de aprobación: tarjeta, solicitud, y el conteo entra una vez aprobado', async () => {
    const a = await createStore('A');
    const old = await product(a);
    await stocked(a, old.id, 7);
    await governed(a);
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

    // «Excluir conteos y ajustes»: the rest of the row is loaded and its stock stays.
    const q = await preview(a, 'products', ['sku', 'name', 'base_price', 'stock_quantity'], [[old.sku, old.name, 1_800, 20]]);
    await chooseAll(a, q, 'update');
    await db().import_decisions.updateMany({ where: { run_id: q.run.id, kind: 'approval' }, data: { status: 'resolved', chosen: { value: 'exclude' } } });
    await inStore(a, () => validation.revalidateTable(q.run, q.table_id));
    const [row] = await rowsOf(a, q);
    expect(changed(row)).toEqual({ base_price: ['1500', '1800'] });
    expect(codes(row)).toContain('count_excluded');
    expect((await load(a, q)).counters).toMatchObject({ updated: 1, errors: 0 });
    expect([Number((await db().products.findUnique({ where: { id: old.id } })).base_price), await stockOf(old.id)]).toEqual([1_800, 12]);
    expect(await db().workflow_approval_gates.count({ where: { store_id: a.store_id } })).toBe(1);
  });

  /**
   * Como dueño que actualiza cantidades en una tienda que exige aprobarlas,
   * quiero que la carga siga sola cuando las aprueban, para no quedarme
   * esperando una importación que nadie retoma (u5-04).
   */
  it('los conteos de Productos los retoma el reconciliador: cuenta las aprobadas y sigue sola, con el destino real', async () => {
    const a = await createStore('A');
    const items = [await product(a), await product(a)];
    for (const r of items) await stocked(a, r.id, 7);
    await governed(a);
    const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'stock_quantity'], items.map((r, i) => [r.sku, r.name, 1_000, 12 + i]));
    await chooseAll(a, p, 'update');
    await db().import_decisions.updateMany({ where: { run_id: p.run.id, kind: 'approval' }, data: { status: 'resolved', chosen: { value: 'request' } } });
    expect(registry.get('products')).not.toHaveProperty('requestApprovals');
    expect((await load(a, p)).run.status).toBe('needs_input');

    const launcher = { launch: jest.fn(async () => undefined) };
    const locks = new ImportApplyLockService(new FakeRedis() as any);
    const reconciler = new ImportApplyReconciler(
      new PrismaImportApplyTransactions(prisma), new ImportApplyRepository(), locks, { state: async () => null } as any,
      new FakeRedis() as any, registry, launcher as any,
    );
    let at = Date.now();
    const pass = async () => {
      at += IMPORT_APPROVAL_IDLE_MS;
      await reconciler.reconcile(new Date(at));
      return runOf(p);
    };
    const asked = await db().workflow_approval_gates.findMany({ where: { store_id: a.store_id }, orderBy: { id: 'asc' } });
    expect(asked).toHaveLength(2);
    await db().workflow_approval_gates.update({ where: { id: asked[0].id }, data: { status: 'approved' } });
    const half = await pass();
    expect(half.status).toBe('needs_input');
    expect(half.error_detail.approval).toMatchObject({ required: 2, approved: 1, pending: 1 });
    expect(launcher.launch).not.toHaveBeenCalled();
    // The same requests, not new ones.
    expect(await db().workflow_approval_gates.count({ where: { store_id: a.store_id } })).toBe(2);

    await db().workflow_approval_gates.update({ where: { id: asked[1].id }, data: { status: 'approved' } });
    expect((await pass()).status).toBe('queued');
    expect(launcher.launch).toHaveBeenCalledWith(expect.objectContaining({ public_id: p.run.public_id }), 'continue');
    expect((await load(a, p)).counters).toMatchObject({ updated: 2, errors: 0 });
    expect([await stockOf(items[0].id), await stockOf(items[1].id)]).toEqual([12, 13]);
  });

  // ─── Pendientes antes de encenderlo (u6-34) ─────────────────────────────

  /**
   * Como dueño, quiero que «Actualizar» y «Reemplazar» respeten las mismas
   * reglas que la aplicación, y que un conteo no borre lo que vendí mientras
   * se cargaba, para no tener que revisar mi catálogo después.
   */
  it('si el flujo rechaza el conteo, el inventario queda como estaba y el motivo queda en la fila y en el recuento', async () => {
    const a = await createStore('A');
    const [count, both] = [await product(a), await product(a)];
    for (const r of [count, both]) await stocked(a, r.id, 7);
    await governed(a);
    const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'stock_quantity'], [[count.sku, count.name, 1_000, 12], [both.sku, both.name, 1_500, 3]]);
    await chooseAll(a, p, 'update');
    await db().import_decisions.updateMany({ where: { run_id: p.run.id, kind: 'approval' }, data: { status: 'resolved', chosen: { value: 'request' } } });
    expect((await load(a, p)).run.status).toBe('needs_input');
    await db().workflow_approval_gates.updateMany({ where: { store_id: a.store_id }, data: { status: 'rejected' } });

    const { run, results, items } = await load(a, p);
    expect(run.status).toBe('completed');
    expect([await stockOf(count.id), await stockOf(both.id)]).toEqual([7, 7]);
    expect(await db().inventory_adjustments.count({ where: { product_id: { in: [count.id, both.id] } } })).toBe(0);
    expect(items.map((i) => [i.entity, i.entity_id])).toEqual([['products', both.id]]);
    expect(results.map((r) => [r.outcome, r.failure_code])).toEqual([['unchanged', 'stock_not_loaded'], ['updated', 'stock_not_loaded']]);
    expect(run.tally.tables[0].updated_stock_reasons).toEqual({ IMPORT_APPROVAL_REJECTED: 1 });
  });

  const roomOf = (store: SpecStore, product_id: number) =>
    db().lodging_unit_types.create({ data: { store_id: store.store_id, product_id, name: `Doble ${uid()}`, max_adults: 2, max_occupancy: 2 } });
  const noticeOf = (row: StagingRowView, code: string) => row.issues.find((i) => i.code === code);

  it('la noche de un tipo de habitación no cambia de nombre ni se reactiva: error en su fila; su precio sí, como en la aplicación', async () => {
    const [a, b] = [await createStore('A'), await createStore('B')];
    const night = { product_type: 'service', track_inventory: false };
    // Only what the undo of an import archived comes back: what a person archived cannot be chosen.
    const first = await preview(a, 'products', ['sku', 'name', 'base_price'], [[`GONE-${uid()}`, `Vuelve ${uid()}`, 1_000]]);
    const [{ entity_id }] = (await load(a, first)).items;
    expect(await undo(a, first)).toBe('reverted');
    const gone = await db().products.findUnique({ where: { id: entity_id } });
    expect(gone.state).toBe('archived');
    const [renamed, priced, plain] = [await product(a, night), await product(a, night), await product(a)];
    for (const r of [renamed, gone, priced]) await roomOf(a, r.id);
    // The same SKU in another store, where it is no room.
    const other = await product(b, { sku: renamed.sku });
    const ids = [renamed.id, gone.id];
    const before = await photo('products', ids);
    const p = await preview(a, 'products', ['sku', 'name', 'base_price'], [
      [renamed.sku, 'Otro nombre', 2_000],
      [gone.sku, gone.name, 2_000],
      [priced.sku, priced.name, 2_000],
      [plain.sku, 'Nombre nuevo', 2_000],
    ]);
    await chooseAll(a, p, 'update');
    const rows = await rowsOf(a, p);
    expect(rows.map((r) => codes(r).includes('lodging_product'))).toEqual([true, true, false, false]);
    expect(noticeOf(rows[0], 'lodging_product')).toMatchObject({ severity: 'error', message: expect.stringContaining('edítalo desde Hotelería') });

    const { items } = await load(a, p);
    expect(items.map((i) => i.entity_id).sort((x, y) => x - y)).toEqual([priced.id, plain.id]);
    expect(await photo('products', ids)).toEqual(before);
    expect((await photo('products', [plain.id]))[0]).toMatchObject({ name: 'Nombre nuevo', base_price: '2000' });

    const q = await preview(b, 'products', ['sku', 'name'], [[other.sku, 'Cambia aquí']]);
    await chooseAll(b, q, 'update');
    expect((await load(b, q)).counters).toMatchObject({ updated: 1, errors: 0 });
  });

  it('si el producto pasa a ser de una habitación después de la vista previa, la carga tampoco lo cambia', async () => {
    const a = await createStore('A');
    const old = await product(a, { product_type: 'service', track_inventory: false });
    const p = await preview(a, 'products', ['sku', 'name'], [[old.sku, 'Otro nombre']]);
    await chooseAll(a, p, 'update');
    await roomOf(a, old.id);
    const { results } = await load(a, p);
    expect(results.map((r) => [r.outcome, r.failure_code])).toEqual([['error', 'lodging_product']]);
    expect((await photo('products', [old.id]))[0].name).toBe(old.name);
  });

  it('un insumo no recibe precio ni oferta del archivo, y uno de uso interno no recibe oferta: la fila lo avisa y lo demás se carga', async () => {
    const a = await createStore('A');
    const [supply, legacy, internal, plain] = [
      await product(a, { usage_nature: 'supply', is_ingredient: true, is_sellable: false, base_price: 0 }),
      // Before `usage_nature` existed: marked only as an ingredient that is not sold.
      await product(a, { is_ingredient: true, is_sellable: false, base_price: 0 }),
      await product(a, { usage_nature: 'internal_use', is_sellable: false }),
      await product(a),
    ];
    const all = [supply, legacy, internal, plain];
    const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'sale_price', 'is_on_sale', 'description'], all.map((r) => [r.sku, r.name, 9_000, 8_000, 'Sí', 'Del archivo']));
    await chooseAll(a, p, 'update');
    const rows = await rowsOf(a, p);
    expect(rows.map((r) => noticeOf(r, 'sale_not_allowed')?.severity)).toEqual(['warning', 'warning', 'warning', undefined]);
    expect(noticeOf(rows[0], 'sale_not_allowed')?.message).toContain('«Insumo»');
    expect(noticeOf(rows[2], 'sale_not_allowed')?.message).toContain('«Uso interno»');
    expect(changed(rows[0])).toEqual({ description: [null, 'Del archivo'] });

    expect((await load(a, p)).counters).toMatchObject({ updated: 4, errors: 0 });
    const now = await photo('products', all.map((r) => r.id));
    expect(now.map((r) => [Number(r.base_price), Number(r.sale_price ?? 0), r.is_on_sale, r.description])).toEqual([
      [0, 0, false, 'Del archivo'],
      [0, 0, false, 'Del archivo'],
      [9_000, 0, false, 'Del archivo'],
      [9_000, 8_000, true, 'Del archivo'],
    ]);
  });

  it('«Reemplazar» con costo, tipo o «Controla inventario» vacíos los conserva y la fila lo dice; «Actualizar» no los toca ni avisa', async () => {
    const a = await createStore('A');
    const [one, two] = [await product(a, { track_inventory: true }), await product(a, { track_inventory: true })];
    const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'cost_price', 'product_type', 'track_inventory'], [one, two].map((r) => [r.sku, r.name, 2_000, '', '', '']));
    await chooseAll(a, p, 'replace');
    await choose(a, p, 1, 'update');
    const [replaced, updated] = await rowsOf(a, p);
    const said = ['cost_not_updated', 'product_type_not_changed', 'track_inventory_not_changed'];
    expect(said.map((code) => noticeOf(replaced, code)?.severity)).toEqual(['warning', 'warning', 'warning']);
    expect(codes(updated).filter((code) => said.includes(code))).toEqual([]);
    expect((await load(a, p)).counters).toMatchObject({ updated: 2, errors: 0 });
    for (const r of await photo('products', [one.id, two.id])) {
      expect([Number(r.cost_price), r.product_type, r.track_inventory, Number(r.base_price)]).toEqual([400, one.product_type, true, 2_000]);
    }
  });

  /** Some connection waits for a row of the database. */
  const waiting = async (atLeast = 1): Promise<void> => {
    for (let i = 0; i < 200; i += 1) {
      const [{ n }] = await db().$queryRawUnsafe(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
      if (n >= atLeast) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('nobody waited');
  };
  const sell = (client: any, product_id: number) =>
    client.$executeRawUnsafe(`UPDATE stock_levels SET quantity_on_hand = quantity_on_hand - 1, quantity_available = quantity_available - 1 WHERE product_id = $1`, product_id);

  it('una venta entre la comparación y la escritura del conteo no se pierde: espera y descuenta de lo contado', async () => {
    const [a, b] = [await createStore('A'), await createStore('B')];
    const [old, other] = [await product(a), await product(b)];
    await stocked(a, old.id, 7);
    await stocked(b, other.id, 7);
    const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'stock_quantity'], [[old.sku, old.name, 1_500, 12]]);
    await chooseAll(a, p, 'update');
    const adjustments = app.get(InventoryAdjustmentsService, { strict: false });
    const real = adjustments.createAdjustmentInTransaction.bind(adjustments);
    let sale: Promise<unknown> | undefined;
    jest.spyOn(adjustments, 'createAdjustmentInTransaction').mockImplementation(async (...args: any[]) => {
      // Compared already, not written yet: the sale goes in now, or waits for the page.
      sale ??= sell(db(), old.id);
      await Promise.race([sale, new Promise((resolve) => setTimeout(resolve, 700))]);
      return (real as any)(...args);
    });
    // A sale of another store does not wait for this load.
    const elsewhere = sell(db(), other.id);
    expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
    await Promise.all([sale, elsewhere]);
    expect([await stockOf(old.id), await stockOf(other.id)]).toEqual([11, 6]);
  });

  it('si la venta ya tenía las existencias, el conteo la espera sin bloquearse con ella y la fila va a revisión', async () => {
    const a = await createStore('A');
    const old = await product(a);
    await stocked(a, old.id, 7);
    const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'stock_quantity'], [[old.sku, old.name, 1_500, 12]]);
    await chooseAll(a, p, 'update');
    let loading: Promise<any> | undefined;
    await db().$transaction(
      async (tx: any) => {
        await tx.$queryRawUnsafe('SELECT id FROM stock_levels WHERE product_id = $1 FOR UPDATE', old.id);
        loading = load(a, p);
        loading.catch(() => undefined);
        await waiting();
        // The movement of a sale takes its product after its stock.
        await tx.$queryRawUnsafe('SELECT id FROM products WHERE id = $1 FOR KEY SHARE', old.id);
        await sell(tx, old.id);
      },
      { maxWait: 10_000, timeout: 60_000 },
    );
    const { results } = await loading;
    expect(results.map((r: any) => [r.outcome, r.failure_code])).toEqual([['existing', 'changed_since_preview']]);
    expect([await stockOf(old.id), (await photo('products', [old.id]))[0].base_price]).toEqual([6, '1000']);
  });

  it('dos cargas sobre los mismos productos, con las filas al revés, no se bloquean entre sí', async () => {
    const a = await createStore('A');
    const old: any[] = [];
    for (let i = 0; i < 5; i += 1) old.push(await product(a));
    for (const r of old) await stocked(a, r.id, 7);
    const sheet = (list: any[], quantity: number) =>
      preview(a, 'products', ['sku', 'name', 'base_price', 'stock_quantity'], list.map((r) => [r.sku, r.name, 1_500, quantity]));
    const [p, q] = [await sheet(old, 12), await sheet([...old].reverse(), 20)];
    await chooseAll(a, p, 'update');
    await chooseAll(a, q, 'update');
    const warned = jest.spyOn(Logger.prototype, 'warn');
    // Each load with its own keys, as if they were of two servers.
    const own = runner;
    const second = new ImportApplyRunner(
      new ImportApplyRepository(), new ImportApplyLockService(new FakeRedis() as any), registry, new PrismaImportApplyTransactions(prisma), granted, new ManualSignals(), new SystemImportApplyClock(),
    );
    let loads: Promise<any[]> | undefined;
    try {
      // Somebody holds the one in the middle until both are inside the page.
      await db().$transaction(
        async (tx: any) => {
          await tx.$queryRawUnsafe('SELECT id FROM products WHERE id = $1 FOR UPDATE', old[2].id);
          const first = load(a, p);
          await waiting(1);
          runner = second;
          loads = Promise.all([first, load(a, q)]);
          loads.catch(() => undefined);
          await waiting(2);
        },
        { maxWait: 10_000, timeout: 60_000 },
      );
      const [one, two] = await (loads as Promise<any[]>);
      expect(warned.mock.calls.map(([message]) => String(message)).filter((m) => /deadlock/i.test(m))).toEqual([]);
      // Either may win: the lock of the page lets everything go before waiting. Exactly one does, whole,
      // and whoever comes second finds another number than the one it showed.
      const [won, lost, counted] = one.counters.updated > 0 ? [one, two, 12] : [two, one, 20];
      expect(won.counters).toMatchObject({ updated: 5, errors: 0 });
      expect(lost.counters).toMatchObject({ updated: 0, errors: 0 });
      for (const r of old) expect(await stockOf(r.id)).toBe(counted);
    } finally {
      runner = own;
    }
  });

  /**
   * A POS sale with the real stock service: first the lines of the cart (each
   * one holds its product by the foreign key), then the reservations in the
   * order of the cart.
   */
  const posSale = (store: SpecStore, cart: any[], between: (reserved: number) => Promise<unknown>): Promise<void> => {
    const manager = app.get(StockLevelManager, { strict: false });
    return inStore(store, () =>
      db().$transaction(
        async (tx: any) => {
          const location = await tx.inventory_locations.findFirstOrThrow({ where: { store_id: store.store_id } });
          const order = await tx.orders.create({ data: { store_id: store.store_id, order_number: `POS-${uid()}` } });
          await tx.order_items.createMany({
            data: cart.map((r) => ({ order_id: order.id, product_id: r.id, product_name: r.name, quantity: 1, unit_price: 1_000, total_price: 1_000 })),
          });
          for (const [reserved, r] of cart.entries()) {
            await between(reserved);
            await manager.reserveStock(r.id, undefined, location.id, 1, 'order', order.id, store.user_id, false, tx, undefined, false, undefined, true);
          }
        },
        { maxWait: 10_000, timeout: 60_000 },
      ),
    );
  };
  const reservedOf = async (product_id: number): Promise<number> =>
    (await db().stock_levels.findMany({ where: { product_id } })).reduce((sum: number, l: any) => sum + Number(l.quantity_reserved), 0);
  /** The load starts inside the sale, which goes on once the page waits for it or has ended. */
  const crossed = async (store: SpecStore, p: Preview, cart: any[], at: number) => {
    const warned = jest.spyOn(Logger.prototype, 'warn');
    let loading: Promise<any> | undefined;
    await posSale(store, cart, async (reserved) => {
      if (reserved !== at) return;
      loading = load(store, p);
      loading.catch(() => undefined);
      await Promise.race([waiting().catch(() => undefined), loading.catch(() => undefined)]);
    });
    const loaded = await (loading as Promise<any>);
    expect(warned.mock.calls.map(([message]) => String(message)).filter((m) => /deadlock/i.test(m))).toEqual([]);
    return loaded;
  };

  it('un producto que ya es adición de otro no se archiva al deshacer la importación que lo creó', async () => {
    const a = await createStore('A');
    const skus = [`AD-${uid()}`, `LB-${uid()}`];
    const p = await preview(a, 'products', ['sku', 'name', 'base_price'], [[skus[0], `Queso ${uid()}`, 2_000], [skus[1], `Libre ${uid()}`, 3_000]]);
    expect((await load(a, p)).counters).toMatchObject({ created: 2, errors: 0 });
    const made = await db().products.findMany({ where: { store_id: a.store_id, sku: { in: skus } } });
    const idOf = (sku: string) => made.find((r: any) => r.sku === sku).id;
    const group = await db().product_option_groups.create({ data: { store_id: a.store_id, name: 'Adiciones' } });
    await db().product_options.create({ data: { store_id: a.store_id, group_id: group.id, name: 'Queso', component_type: 'product', component_product_id: idOf(skus[0]) } });
    expect(await undo(a, p)).toBe('partially_reverted');
    const states = await db().products.findMany({ where: { id: { in: made.map((r: any) => r.id) } }, select: { sku: true, state: true } });
    expect(Object.fromEntries(states.map((r: any) => [r.sku, r.state === 'archived']))).toEqual({ [skus[0]]: false, [skus[1]]: true });
  });

  it('u6-29 · una venta que ya anotó su línea y luego reserva, a la vez que el conteo del mismo producto: las dos terminan', async () => {
    const a = await createStore('A');
    const old = await product(a);
    await stocked(a, old.id, 7);
    const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'stock_quantity'], [[old.sku, old.name, 1_500, 12]]);
    await chooseAll(a, p, 'update');
    expect((await crossed(a, p, [old], 0)).counters).toMatchObject({ updated: 1, errors: 0 });
    expect([await stockOf(old.id), await reservedOf(old.id)]).toEqual([12, 1]);
    expect((await photo('products', [old.id]))[0].base_price).toBe('1500');
  });

  it('u6-29 · una venta de varios productos en el orden contrario al de la página: ni la venta ni la carga se pierden', async () => {
    const a = await createStore('A');
    const old = [await product(a), await product(a), await product(a)];
    for (const r of old) await stocked(a, r.id, 7);
    const sheet = () => preview(a, 'products', ['sku', 'name', 'base_price', 'stock_quantity'], old.map((r) => [r.sku, r.name, 1_500, 12]));
    // With only its lines, and with one product already reserved.
    for (const [at, reserved] of [[0, 1], [1, 2]] as const) {
      for (const r of old) await db().stock_levels.updateMany({ where: { product_id: r.id }, data: { quantity_on_hand: 7 } });
      await db().products.updateMany({ where: { id: { in: old.map((r) => r.id) } }, data: { base_price: 1_000 } });
      const p = await sheet();
      await chooseAll(a, p, 'update');
      expect([at, (await crossed(a, p, [...old].reverse(), at)).counters]).toMatchObject([at, { updated: 3, errors: 0 }]);
      for (const r of old) expect([at, await stockOf(r.id), await reservedOf(r.id)]).toEqual([at, 12, reserved]);
    }
  });

  it('u6-29 · un producto que todavía no tiene existencias en la bodega: el conteo espera la venta y entra', async () => {
    const a = await createStore('A');
    const old = await product(a, { stock_quantity: 0 });
    const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'stock_quantity'], [[old.sku, old.name, 1_500, 12]]);
    await chooseAll(a, p, 'update');
    expect((await crossed(a, p, [old], 0)).counters).toMatchObject({ updated: 1, errors: 0 });
    expect([await stockOf(old.id), await reservedOf(old.id)]).toEqual([12, 1]);
  });

  it('u6-29 · un producto que otra operación no suelta queda como estaba y lo dice; los demás de la página se cargan', async () => {
    const a = await createStore('A');
    const old = [await product(a), await product(a), await product(a)];
    const p = await preview(a, 'products', ['sku', 'name', 'base_price'], old.map((r) => [r.sku, r.name, 1_500]));
    await chooseAll(a, p, 'update');
    const { results, counters } = await held('products', { id: old[1].id }, () => load(a, p));
    expect(results.map((r: any) => [r.outcome, r.failure_code])).toEqual([['updated', null], ['error', 'record_busy'], ['updated', null]]);
    expect(counters).toMatchObject({ updated: 2, errors: 1 });
    expect((await photo('products', old.map((r) => r.id))).map((r) => r.base_price)).toEqual(['1500', '1000', '1500']);
  });

  /**
   * Como dueño que sube su conteo mientras la tienda sigue vendiendo, quiero que
   * una cantidad que se carga después de su página no borre una venta hecha en
   * el medio, y que la fila me diga que vuelva a contar (u5-40).
   *
   * Pasos en pantalla: Importar → «Actualizar» → la cantidad pasa de 10 a 12 →
   * Cargar → alguien vende 1 mientras carga → el producto queda en 9 y su fila
   * dice que hubo movimientos.
   */
  describe('la cantidad que se carga después de su página (u5-40)', () => {
    /** The page saves its products and has no time left for their stock. */
    class LateClock extends SystemImportApplyClock {
      private ahead = 0;
      override now(): number {
        return super.now() + this.ahead;
      }
      pass(ms: number): void {
        this.ahead += ms;
      }
    }

    interface Moments {
      /** The page is committed and its late stock has not started. */
      afterPage?: () => Promise<unknown>;
      /** Right after the commit of the first late round that wrote: what it throws, the runner gets. */
      afterRound?: () => void;
      signals?: ManualSignals;
    }

    /** `load` with a runner whose pages leave all their stock for later; answers also the rows each round tried to count. */
    async function loadLate(store: SpecStore, p: Preview, { afterPage, afterRound, signals = new ManualSignals() }: Moments = {}) {
      const handler = registry.get('products') as any;
      const clock = new LateClock();
      let page = false;
      let round = false;
      for (const method of ['applyPage', 'applyExisting'] as const) {
        const real = handler[method].bind(handler);
        jest.spyOn(handler, method).mockImplementation(async (...args: any[]) => {
          const out = await real(...args);
          page = true;
          clock.pass(14_000);
          return out;
        });
      }
      const adjustments = app.get(InventoryAdjustmentsService, { strict: false });
      const write = adjustments.createAdjustmentInTransaction.bind(adjustments);
      jest.spyOn(adjustments, 'createAdjustmentInTransaction').mockImplementation(async (...args: any[]) => {
        round = true;
        return (write as any)(...args);
      });
      const claimed: number[][] = [];
      if (handler.claimCounts) {
        // What the test already put in its place, if anything.
        const claim = handler.claimCounts.getMockImplementation?.() ?? handler.claimCounts.bind(handler);
        jest.spyOn(handler, 'claimCounts').mockImplementation(async (counts: any, ctx: any) => {
          claimed.push(counts.map(({ row }: any) => row.row_number));
          return claim(counts, ctx);
        });
      }
      class WatchedTransactions extends PrismaImportApplyTransactions {
        override async run<T>(fn: (tx: any) => Promise<T>, options: any): Promise<T> {
          const out = await super.run(fn, options);
          if (page) {
            page = false;
            await afterPage?.();
          } else if (round && afterRound) {
            const tell = afterRound;
            afterRound = undefined;
            tell();
          }
          return out;
        }
      }
      const own = runner;
      runner = new ImportApplyRunner(
        new ImportApplyRepository(), new ImportApplyLockService(new FakeRedis() as any), registry, new WatchedTransactions(prisma), granted, signals, clock,
      );
      try {
        return { ...(await load(store, p)), claimed };
      } finally {
        runner = own;
      }
    }

    const FIELDS = ['sku', 'name', 'base_price', 'stock_quantity'];
    /** Products with 10 units the person approves counting as 12; `price` also changes the ones it names. */
    async function counted(store: SpecStore, n: number, price: Record<number, number> = {}) {
      const old: any[] = [];
      for (let i = 0; i < n; i += 1) {
        old.push(await product(store));
        await stocked(store, old[i].id, 10);
      }
      const p = await preview(store, 'products', FIELDS, old.map((r, i) => [r.sku, r.name, price[i] ?? 1_000, 12]));
      await chooseAll(store, p, 'update');
      expect((await rowsOf(store, p)).map((r) => changed(r).stock_quantity)).toEqual(old.map(() => ['10', '12']));
      return { old, p };
    }
    const noticeOf = (row: StagingRowView): any => row.issues.find((i) => i.code === 'stock_not_loaded');
    const reasons = async (p: Preview): Promise<(string | null)[]> =>
      (await db().import_staging_rows.findMany({ where: { run_id: p.run.id }, orderBy: { id: 'asc' } })).map(
        (r: any) => (r.errors ?? []).find((e: any) => e.code === 'stock_not_loaded')?.reason ?? null,
      );
    const cursorOf = async (p: Preview) => (await db().import_tables.findUniqueOrThrow({ where: { id: p.table_id } })).apply_cursor;
    const totals = (entries: any[]) => entries.map((e) => Number(e.total_debit)).sort((x, y) => x - y);

    it('se vende 1 en el medio: queda en 9, sin asiento de conteo y con su motivo; los demás de la página se cuentan', async () => {
      const a = await createStore('A');
      const { old, p } = await counted(a, 4, { 1: 1_500 });
      const [sold, both, calm, held4] = old;
      let free: () => void = () => undefined;
      let holding: Promise<unknown> | undefined;
      let loaded: Awaited<ReturnType<typeof loadLate>>;
      try {
        loaded = await loadLate(a, p, {
          afterPage: async () => {
            await sell(db(), sold.id);
            await sell(db(), both.id);
            // The fourth stays taken, so there is another round for whoever may still go in.
            await new Promise<void>((locked, failed) => {
              holding = db().$transaction(
                async (tx: any) => {
                  await tx.$queryRawUnsafe('SELECT id FROM stock_levels WHERE product_id = $1 FOR UPDATE', held4.id);
                  locked();
                  await new Promise<void>((resolve) => (free = resolve));
                },
                { maxWait: 10_000, timeout: 60_000 },
              );
              holding?.catch(failed);
            });
          },
        });
      } finally {
        free();
        await holding;
      }
      const { results, counters, items, run, claimed } = loaded;
      expect(await Promise.all(old.map((r) => stockOf(r.id)))).toEqual([9, 9, 12, 10]);
      expect(totals(await entriesOf(a, p, 1))).toEqual([800]);
      expect(await db().inventory_adjustments.count({ where: { product_id: { in: [sold.id, both.id, held4.id] } } })).toBe(0);
      expect(items.filter((i) => i.entity === 'inventory_adjustments')).toHaveLength(1);
      expect(results.map((r) => [r.outcome, r.failure_code])).toEqual([
        ['unchanged', 'stock_not_loaded'],
        ['updated', 'stock_not_loaded'],
        ['updated', null],
        ['unchanged', 'stock_not_loaded'],
      ]);
      expect(await reasons(p)).toEqual(['stock_moved', 'stock_moved', null, 'stock_busy']);
      const said = (await rowsOf(a, p)).map((r) => noticeOf(r)?.message);
      expect(said[0]).toMatch(/^El producto quedó como estaba.*hubo movimientos.*vuelve a contarlo/);
      expect(said[1]).toMatch(/^Se guardó el producto, pero no su inventario.*hubo movimientos.*vuelve a contarlo/);
      expect(counters).toMatchObject({ updated: 2, skipped: 2, errors: 0 });
      expect(run.tally.tables[0]).toMatchObject({ updated_without_stock: 1, updated_stock_reasons: { stock_moved: 1 } });
      expect(run.tally.tables[0]).toMatchObject({ unchanged_without_stock: 2, unchanged_stock_reasons: { stock_moved: 1, stock_busy: 1 } });
      expect(run.tally.total).toMatchObject({ received: 4, outcomes: { updated: 2, unchanged: 2 }, updated_without_stock: 1, unchanged_without_stock: 2 });
      // The download brings the same rows the count names, each with its reason.
      const reports = app.get(ImportReportsService, { strict: false });
      const { buffer } = await inStore(a, () => reports.errors(p.run.public_id), [...PERMISSIONS, 'store:products:read']);
      const book = new Workbook();
      await book.xlsx.load(buffer as unknown as ArrayBuffer);
      const lines: string[] = [];
      book.getWorksheet('Filas con error')!.eachRow((line, n) => n > 1 && lines.push(`${line.getCell(3).text}|${line.getCell(10).text}|${line.getCell(8).text}`));
      expect(lines).toEqual([
        expect.stringMatching(/:2\|.*movimientos/), expect.stringMatching(/:3\|.*movimientos/), expect.stringMatching(/:5\|.*estaba usando el producto/),
      ]);
      // Whoever moved is not tried again; only the busy one is, in every round there is.
      expect(claimed).toEqual([[2, 3, 4, 5], [5], [5], [5]]);
    });

    it('nadie vende: entra una sola vez, con su asiento por 2, y deshacer vuelve a 10', async () => {
      const a = await createStore('A');
      const { old: [old], p } = await counted(a, 1);
      const { results, counters, items, run } = await loadLate(a, p);
      expect(await stockOf(old.id)).toBe(12);
      expect(totals(await entriesOf(a, p, 1))).toEqual([800]);
      expect(await db().inventory_adjustments.count({ where: { product_id: old.id } })).toBe(1);
      expect(items.map((i) => i.entity)).toEqual(['inventory_adjustments']);
      expect(results.map((r) => [r.outcome, r.failure_code])).toEqual([['updated', null]]);
      expect(counters).toMatchObject({ updated: 1, skipped: 0, errors: 0 });
      expect(await cursorOf(p)).toMatchObject({ written: 1, errors: 0 });
      // The count only names them when there is something to say.
      expect(run.tally.tables[0]).toMatchObject({ outcomes: { updated: 1, unchanged: 0 } });
      expect(run.tally.tables[0]).not.toHaveProperty('updated_without_stock');
      expect(await reasons(p)).toEqual([null]);
      expect(await undo(a, p)).toBe('reverted');
      expect(await stockOf(old.id)).toBe(10);
      await undoneOnce(a, 1, 800);
    });

    /** Its historical archive (u6-02), before the load: what each row says every time its job runs. */
    async function archived(store: SpecStore, p: Preview, fields: string[], rows: Cells[]) {
      const { s3, bucket } = versionedS3();
      const source = await db().import_sources.findFirstOrThrow({ where: { run_id: p.run.id } });
      const archive_key = importSourceArchiveKey({ store_id: store.store_id, organization_id: store.organization_id, public_id: p.run.public_id }, source.id);
      bucket.seed(archive_key, Buffer.from([fields, ...rows].map((cells) => cells.join(';')).join('\n')), 'text/csv');
      await db().import_sources.update({ where: { id: source.id }, data: { archive_key, file_name: 'lista.csv', mime: 'text/csv' } });
      await db().import_tables.update({ where: { id: p.table_id }, data: { row_ledger: { received: rows.length, first_row: 2, last_row: rows.length + 1, discarded: [] } } });
      const writer = new ImportArchiveWriterService(new ImportArchiveRepository(prisma), s3);
      return async (): Promise<string[]> => {
        await writer.execute({ id: p.run.id, store_id: store.store_id });
        expect((await runOf(p)).archive_status).toBe('complete');
        const entries = await db().import_archive_entries.findMany({ where: { archive: { run_id: p.run.id } }, orderBy: { row_number: 'asc' } });
        return entries.map((e: any) => e.state);
      };
    }

    it.each([
      ['en su página', false],
      ['después de su página', true],
    ])('archivo histórico: el conteo de un producto que ya existía, cargado %s, dice «Carga deshecha» al deshacerlo, también con el staging purgado (u6-02)', async (_when, late) => {
      const a = await createStore('A');
      const { old, p } = await counted(a, 2);
      const states = await archived(a, p, FIELDS, old.map((r) => [r.sku, r.name, 1_000, 12]));
      const { items, results } = late ? await loadLate(a, p) : await load(a, p);
      expect(items.map((i) => i.entity)).toEqual(['inventory_adjustments', 'inventory_adjustments']);
      expect(results.map((r) => [r.outcome, r.entity])).toEqual([['updated', 'products'], ['updated', 'products']]);
      expect(await states()).toEqual(['loaded', 'loaded']);
      expect(await undo(a, p)).toBe('reverted');
      expect(await states()).toEqual(['reverted', 'reverted']);
      const again = async () => {
        await db().import_runs.update({ where: { id: p.run.id }, data: { archive_status: 'pending' } });
        return states();
      };
      await db().import_staging_rows.deleteMany({ where: { run_id: p.run.id } });
      expect(await again()).toEqual(['reverted', 'reverted']);
      // Neither when nothing tells which row its stock was of.
      await db().import_run_items.updateMany({ where: { run_id: p.run.id }, data: { row_ref: null } });
      expect(await again()).toEqual(['reverted', 'reverted']);
    });

    it('archivo histórico: con el inventario bloqueado al deshacer, la fila sigue cargada, también con el producto ya devuelto (u6-02)', async () => {
      const a = await createStore('A');
      const { old: [old], p } = await counted(a, 1, { 0: 1_500 });
      const states = await archived(a, p, FIELDS, [[old.sku, old.name, 1_500, 12]]);
      await load(a, p);
      // Everything counted was sold: there is no stock left to take back.
      for (let sold = 0; sold < 12; sold += 1) await sell(db(), old.id);
      const ended = await undo(a, p);
      const items = await db().import_run_items.findMany({ where: { run_id: p.run.id }, orderBy: { entity: 'asc' } });
      // The undo keeps both: the price does not go back without its stock.
      expect([ended, ...items.map((i: any) => [i.entity, i.revert_status, i.revert_reason])]).toEqual([
        'completed', ['inventory_adjustments', 'blocked', 'stock_moved_after'], ['products', 'blocked', 'used_downstream'],
      ]);
      expect(await states()).toEqual(['loaded']);
      // Forced: even with the product back, its stock is still in the store.
      await db().import_run_items.updateMany({ where: { run_id: p.run.id, entity: 'products' }, data: { revert_status: 'reverted' } });
      await db().import_runs.update({ where: { id: p.run.id }, data: { archive_status: 'pending' } });
      expect(await states()).toEqual(['loaded']);
    });

    /** The store is new: all its entries are of the load and of its undo, one reversal for each. */
    const undoneOnce = async (store: SpecStore, entries: number, each?: number) => {
      const read = () => db().accounting_entries.findMany({ where: { organization_id: store.organization_id }, orderBy: { id: 'asc' } });
      const all = await read();
      const loads = all.filter((e: any) => e.reversal_of_entry_id === null);
      const back = all.filter((e: any) => e.reversal_of_entry_id !== null);
      expect(loads).toHaveLength(entries);
      expect(back.map((e: any) => e.reversal_of_entry_id).sort((x: number, y: number) => x - y)).toEqual(loads.map((e: any) => e.id));
      if (each) expect(totals(all)).toEqual(all.map(() => each));
    };
    /** The process ends right after the commit of the page: nothing of its late stock ran. */
    const cutAfterPage = async (store: SpecStore, p: Preview) => {
      const cut = await loadLate(store, p, {
        afterPage: async () => {
          throw new Error('worker killed');
        },
      });
      // With only counts nothing was loaded yet: the import is ready to load again.
      expect(['partial', 'ready']).toContain(cut.outcome);
      expect(cut.claimed).toEqual([]);
      return cut;
    };

    it('la carga se corta entre la página y las rondas, y «Continuar»: un producto que ya existía queda contado una vez (u5-32)', async () => {
      const a = await createStore('A');
      const { old, p } = await counted(a, 2, { 1: 1_500 });
      const cut = await cutAfterPage(a, p);
      expect(await reasons(p)).toEqual(['stock_no_time', 'stock_no_time']);
      expect(cut.counters).toMatchObject({ updated: 1, skipped: 1 });
      expect(await cursorOf(p)).toMatchObject({ written: 1 });

      const { outcome, counters, results, run } = await load(a, p);
      expect(outcome).toBe('completed');
      expect(await Promise.all(old.map((r) => stockOf(r.id)))).toEqual([12, 12]);
      expect(totals(await entriesOf(a, p, 2))).toEqual([800, 800]);
      expect(await db().inventory_adjustments.count({ where: { product_id: { in: old.map((r) => r.id) } } })).toBe(2);
      expect(results.map((r) => [r.outcome, r.failure_code, r.entity_id])).toEqual(old.map((r) => ['updated', null, r.id]));
      expect(counters).toMatchObject({ updated: 2, skipped: 0, errors: 0 });
      expect(await cursorOf(p)).toMatchObject({ written: 2, errors: 0 });
      expect(await reasons(p)).toEqual([null, null]);
      expect(run.tally.tables[0]).not.toHaveProperty('unchanged_without_stock');
      expect(await undo(a, p)).toBe('reverted');
      expect(await Promise.all(old.map((r) => stockOf(r.id)))).toEqual([10, 10]);
      await undoneOnce(a, 2, 800);
    });

    it('productos nuevos con el mismo corte: existencias completas, un asiento por producto y deshacer los deja en 0 (u5-32)', async () => {
      const a = await createStore('A');
      const skus = [1, 2, 3].map((i) => `CORTE-${uid()}-${i}`);
      const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'cost_price', 'stock_quantity'], skus.map((sku, i) => [sku, `Nuevo ${sku}`, 1_000, 400, i + 2]));
      await cutAfterPage(a, p);
      const saved = await db().products.findMany({ where: { store_id: a.store_id, sku: { in: skus } }, orderBy: { id: 'asc' } });
      expect(await Promise.all(saved.map((r: any) => stockOf(r.id)))).toEqual([0, 0, 0]);
      // Going on twice loads it once.
      const { counters, results } = await load(a, p);
      await load(a, p);
      expect(await Promise.all(saved.map((r: any) => stockOf(r.id)))).toEqual([2, 3, 4]);
      expect(totals(await entriesOf(a, p, 3))).toEqual([800, 1_200, 1_600]);
      expect(await reasons(p)).toEqual([null, null, null]);
      expect(results.map((r) => [r.outcome, r.failure_code])).toEqual(Array(3).fill(['created', null]));
      expect(counters).toMatchObject({ created: 3, updated: 0, errors: 0 });
      expect(await undo(a, p)).toBe('reverted');
      expect(await Promise.all(saved.map((r: any) => stockOf(r.id)))).toEqual([0, 0, 0]);
      await undoneOnce(a, 3);
    });

    it('el corte, una venta y «Continuar»: el conteo no entra y la fila conserva su aviso (u5-32)', async () => {
      const a = await createStore('A');
      const { old: [sold, calm], p } = await counted(a, 2);
      await cutAfterPage(a, p);
      await sell(db(), sold.id);
      const { results, run } = await load(a, p);
      expect([await stockOf(sold.id), await stockOf(calm.id)]).toEqual([9, 12]);
      expect(await reasons(p)).toEqual(['stock_moved', null]);
      expect(results.map((r) => [r.outcome, r.failure_code])).toEqual([['unchanged', 'stock_not_loaded'], ['updated', null]]);
      expect(run.tally.tables[0]).toMatchObject({ unchanged_without_stock: 1, unchanged_stock_reasons: { stock_moved: 1 } });
      expect(await db().inventory_adjustments.count({ where: { product_id: sold.id } })).toBe(0);
    });

    it('el corte, alguien carga a mano el inventario del producto nuevo y lo vende todo: «Continuar» no lo agrega otra vez (u5-32)', async () => {
      const a = await createStore('A');
      const sku = `MANO-${uid()}`;
      const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'cost_price', 'stock_quantity'], [[sku, 'A mano', 1_000, 400, 5]]);
      await cutAfterPage(a, p);
      const { id } = await db().products.findFirstOrThrow({ where: { store_id: a.store_id, sku } });
      await db().inventory_transactions.createMany({ data: [['stock_in', 5], ['sale', -5]].map(([type, quantity_change]) => ({ organization_id: a.organization_id, product_id: id, type, quantity_change })) as any });
      await load(a, p);
      expect([await stockOf(id), await reasons(p)]).toEqual([0, ['stock_moved']]);
      expect(await db().inventory_adjustments.count({ where: { product_id: id } })).toBe(0);
    });

    /** The row as the person leaves it in Revisar while the import is back in «Lista». */
    const editing = async (store: SpecStore, p: Preview, change: (revision: number) => Promise<unknown>) => {
      const { status, revision } = await db().import_runs.findUniqueOrThrow({ where: { id: p.run.id } });
      expect(status).toBe('ready');
      await inStore(store, () => change(revision));
    };

    it('el corte, la persona excluye una fila en Revisar y vuelve a cargar: esa no se cuenta, la otra sí (u5-32)', async () => {
      const a = await createStore('A');
      const { old: [out, stays], p } = await counted(a, 2);
      await cutAfterPage(a, p);
      const [first] = await rowsOf(a, p);
      await editing(a, p, (revision) => staging.setRowExcluded(p.run.public_id, p.table_id, first.row_ref, revision, true));
      const { outcome, results, counters } = await load(a, p);
      expect([outcome, await stockOf(out.id), await stockOf(stays.id)]).toEqual(['completed', 10, 12]);
      expect(await db().inventory_adjustments.count({ where: { product_id: out.id } })).toBe(0);
      expect(totals(await entriesOf(a, p, 1))).toEqual([800]);
      expect(results.map((r) => r.outcome)).toEqual(['excluded', 'updated']);
      expect(counters).toMatchObject({ updated: 1, skipped: 0, errors: 0 });
    });

    it('el corte, la persona vuelve a elegir «Actualizar» en una fila: las dos se cuentan una vez (u5-32)', async () => {
      const a = await createStore('A');
      const { old, p } = await counted(a, 2);
      await cutAfterPage(a, p);
      const [first] = await rowsOf(a, p);
      await editing(a, p, (revision) => staging.setRowExcluded(p.run.public_id, p.table_id, first.row_ref, revision, true));
      await editing(a, p, (revision) => staging.setRowExcluded(p.run.public_id, p.table_id, first.row_ref, revision, false));
      // Its notice left with the check: only the other one still has it.
      expect(await reasons(p)).toEqual([null, 'stock_no_time']);
      const { outcome, results, counters } = await load(a, p);
      expect([outcome, await reasons(p)]).toEqual(['completed', [null, null]]);
      expect(await Promise.all(old.map((r) => stockOf(r.id)))).toEqual([12, 12]);
      expect(await db().inventory_adjustments.count({ where: { product_id: { in: old.map((r) => r.id) } } })).toBe(2);
      expect(totals(await entriesOf(a, p, 2))).toEqual([800, 800]);
      expect(results.map((r) => [r.outcome, r.failure_code])).toEqual([['updated', null], ['updated', null]]);
      expect(counters).toMatchObject({ updated: 2, skipped: 0, errors: 0 });
      expect(await undo(a, p)).toBe('reverted');
      expect(await Promise.all(old.map((r) => stockOf(r.id)))).toEqual([10, 10]);
    });

    it('un archivado con el mismo SKU y movimientos viejos no deja al nuevo sin inventario (u5-32)', async () => {
      const a = await createStore('A');
      const gone = await product(a);
      await db().inventory_transactions.create({ data: { organization_id: a.organization_id, product_id: gone.id, type: 'stock_in', quantity_change: 5 } as any });
      const sku = `ARCH-${uid()}`;
      const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'cost_price', 'stock_quantity'], [[sku, 'Nuevo', 1_000, 400, 5]]);
      await cutAfterPage(a, p);
      const { id } = await db().products.findFirstOrThrow({ where: { store_id: a.store_id, sku } });
      await db().products.update({ where: { id: gone.id }, data: { sku, state: 'archived' } });
      // The product itself moved before this load: nobody loaded by hand what is missing.
      await db().inventory_transactions.create({ data: { organization_id: a.organization_id, product_id: id, type: 'stock_in', quantity_change: 0, created_at: new Date(Date.now() - 86_400_000) } as any });
      await load(a, p);
      expect([await stockOf(id), await reasons(p)]).toEqual([5, [null]]);
    });

    it('el servidor se apaga entre rondas: no sigue, y «Continuar» lo completa (u5-32)', async () => {
      const a = await createStore('A');
      const { old: [old], p } = await counted(a, 1, { 0: 1_500 });
      const signals = new ManualSignals();
      let release: () => Promise<void> = async () => undefined;
      afterClaim(1, async () => {
        await release();
        signals.shutdown = true;
      });
      const { claimed, outcome } = await loadLate(a, p, { signals, afterPage: async () => void (release = await hold(old.id)) });
      expect([outcome, claimed, await stockOf(old.id), await reasons(p)]).toEqual(['chained', [[2]], 10, ['stock_busy']]);
      await load(a, p);
      expect([await stockOf(old.id), await reasons(p)]).toEqual([12, [null]]);
    });

    it('se pierde la respuesta del commit de la página: su inventario entra una vez en la misma carga (u5-32)', async () => {
      const a = await createStore('A');
      const { old: [old], p } = await counted(a, 1);
      const { outcome, counters } = await loadLate(a, p, {
        afterPage: async () => {
          throw Object.assign(new Error('Transaction already closed: a query cannot be executed on an expired transaction.'), { code: 'P2028' });
        },
      });
      expect([outcome, await stockOf(old.id), await reasons(p)]).toEqual(['completed', 12, [null]]);
      expect(counters).toMatchObject({ updated: 1, skipped: 0, errors: 0 });
      expect(await cursorOf(p)).toMatchObject({ written: 1, errors: 0 });
      expect(totals(await entriesOf(a, p, 1))).toEqual([800]);
    });

    /** Another operation has the stock of `product_id` until `free`. */
    const hold = async (product_id: number) => {
      let free: () => void = () => undefined;
      let done: Promise<unknown> = Promise.resolve();
      await new Promise<void>((locked, failed) => {
        done = db().$transaction(
          async (tx: any) => {
            await tx.$queryRawUnsafe('SELECT id FROM stock_levels WHERE product_id = $1 FOR UPDATE', product_id);
            locked();
            await new Promise<void>((resolve) => (free = resolve));
          },
          { maxWait: 10_000, timeout: 60_000 },
        );
        done.catch(failed);
      });
      return async () => {
        free();
        await done;
      };
    };
    /** Runs `then` when the round `n` ends its look at the counts. */
    const afterClaim = (n: number, then: () => Promise<unknown> | void) => {
      const handler = registry.get('products') as any;
      const real = handler.claimCounts.bind(handler);
      let calls = 0;
      return jest.spyOn(handler, 'claimCounts').mockImplementation(async (...args: any[]) => {
        const busy = await real(...args);
        if (++calls === n) await then();
        return busy;
      });
    };

    it('todo ocupado en una ronda y libre en la siguiente: entra (u5-32)', async () => {
      const a = await createStore('A');
      const { old: [old], p } = await counted(a, 1);
      let release: () => Promise<void> = async () => undefined;
      afterClaim(1, () => release());
      const { claimed } = await loadLate(a, p, { afterPage: async () => void (release = await hold(old.id)) });
      expect([claimed, await stockOf(old.id), await reasons(p)]).toEqual([[[2], [2]], 12, [null]]);
    });

    it('«Descartar» entre rondas: no sigue; y «Continuar» después lo completa (u5-32)', async () => {
      const a = await createStore('A');
      const { old: [old], p } = await counted(a, 1, { 0: 1_500 });
      const signals = new ManualSignals();
      let release: () => Promise<void> = async () => undefined;
      afterClaim(1, async () => {
        await release();
        signals.cancelled.add(p.run.public_id);
      });
      const { claimed, outcome } = await loadLate(a, p, { signals, afterPage: async () => void (release = await hold(old.id)) });
      expect([outcome, claimed, await stockOf(old.id), await reasons(p)]).toEqual(['partial', [[2]], 10, ['stock_busy']]);
      await load(a, p);
      expect([await stockOf(old.id), await reasons(p)]).toEqual([12, [null]]);
    });

    it('alguien toma las existencias después de reservarlas la ronda: la comparación espera lo mismo que la página y queda ocupado (u5-32)', async () => {
      const a = await createStore('A');
      const { old: [old], p } = await counted(a, 1);
      const handler = registry.get('products') as any;
      let release: () => Promise<void> = async () => undefined;
      jest.spyOn(handler, 'claimCounts').mockResolvedValue(new Set());
      try {
        const { outcome } = await loadLate(a, p, { afterPage: async () => void (release = await hold(old.id)) });
        expect([outcome, await reasons(p)]).toEqual(['completed', ['stock_busy']]);
      } finally {
        await release();
      }
      expect(await stockOf(old.id)).toBe(10);
    });

    it('dos variantes contadas y venta de una sola en el medio: entra la otra (u5-32)', async () => {
      const a = await createStore('A');
      const parent = await product(a);
      const [s, m] = await Promise.all(['S', 'M'].map((size) => db().product_variants.create({ data: { product_id: parent.id, sku: `${parent.sku}-${size}`, name: size, attributes: { Talla: size }, price_override: 1_000, cost_price: 400 } })));
      for (const v of [s, m]) await stocked(a, parent.id, 10, v.id);
      const p = await preview(a, 'products', ['parent_sku', 'sku', 'variant_size', 'base_price', 'stock_quantity'], [[parent.sku, s.sku, 'S', 1_000, 12], [parent.sku, m.sku, 'M', 1_000, 12]]);
      await chooseAll(a, p, 'update');
      await loadLate(a, p, {
        afterPage: () => db().$executeRawUnsafe('UPDATE stock_levels SET quantity_on_hand = quantity_on_hand - 1, quantity_available = quantity_available - 1 WHERE product_variant_id = $1', s.id),
      });
      expect([await stockOf(parent.id, s.id), await stockOf(parent.id, m.id)]).toEqual([9, 12]);
      expect(await reasons(p)).toEqual(['stock_moved', null]);
    });

    it('se pierde la respuesta del commit de esa ronda: un solo conteo y un solo asiento', async () => {
      const a = await createStore('A');
      const { old: [old], p } = await counted(a, 1);
      let lost = 0;
      const { results, counters } = await loadLate(a, p, {
        afterRound: () => {
          lost += 1;
          throw Object.assign(new Error('Transaction already closed: a query cannot be executed on an expired transaction.'), { code: 'P2028' });
        },
      });
      expect(lost).toBe(1);
      expect(await stockOf(old.id)).toBe(12);
      expect(await db().inventory_adjustments.count({ where: { product_id: old.id } })).toBe(1);
      expect(totals(await entriesOf(a, p, 1))).toEqual([800]);
      expect(results.map((r) => [r.outcome, r.failure_code])).toEqual([['updated', null]]);
      expect(counters).toMatchObject({ updated: 1, skipped: 0, errors: 0 });
      expect(await cursorOf(p)).toMatchObject({ written: 1, errors: 0 });
    });

    it('la venta ya tiene las existencias cuando empieza la ronda: la espera sin abrazo mortal, y tampoco se cuenta', async () => {
      const a = await createStore('A');
      const { old: [old], p } = await counted(a, 1);
      const warned = jest.spyOn(Logger.prototype, 'warn');
      let sale: Promise<unknown> | undefined;
      await loadLate(a, p, {
        afterPage: () =>
          new Promise<void>((locked, failed) => {
            sale = db().$transaction(
              async (tx: any) => {
                await tx.$queryRawUnsafe('SELECT id FROM stock_levels WHERE product_id = $1 FOR UPDATE', old.id);
                locked();
                await waiting();
                await tx.$queryRawUnsafe('SELECT id FROM products WHERE id = $1 FOR KEY SHARE', old.id);
                await sell(tx, old.id);
              },
              { maxWait: 10_000, timeout: 60_000 },
            );
            sale?.catch(failed);
          }),
      });
      await sale;
      expect(await stockOf(old.id)).toBe(9);
      expect(await reasons(p)).toEqual(['stock_moved']);
      expect(await db().inventory_adjustments.count({ where: { product_id: old.id } })).toBe(0);
      expect(warned.mock.calls.map(([message]) => String(message)).filter((m) => /deadlock/i.test(m))).toEqual([]);
    });

    it('sin existencias en la bodega: si nadie las mueve se cuenta, y si entra mercancía en el medio no', async () => {
      const a = await createStore('A');
      const old = [await product(a, { stock_quantity: 0 }), await product(a, { stock_quantity: 0 })];
      const p = await preview(a, 'products', FIELDS, old.map((r) => [r.sku, r.name, 1_000, 12]));
      await chooseAll(a, p, 'update');
      await loadLate(a, p, { afterPage: () => stocked(a, old[1].id, 5) });
      expect(await Promise.all(old.map((r) => stockOf(r.id)))).toEqual([12, 5]);
      expect(await reasons(p)).toEqual([null, 'stock_moved']);
    });

    it('un conteo que baja existencias, sin tiempo dentro del registro del movimiento: la ronda siguiente lo carga una sola vez (u5-51)', async () => {
      const a = await createStore('A');
      const old = await product(a, { stock_quantity: 10 });
      const p = await preview(a, 'products', FIELDS, [[old.sku, old.name, 1_000, 4]]);
      await chooseAll(a, p, 'update');
      const real = InventoryTransactionsService.prototype.createTransaction;
      const started = Date.now.bind(Date);
      let ahead = 0;
      jest.spyOn(Date, 'now').mockImplementation(() => started() + ahead);
      let calls = 0;
      jest.spyOn(InventoryTransactionsService.prototype, 'createTransaction').mockImplementation(async function (this: InventoryTransactionsService, data, tx) {
        calls += 1;
        if (calls === 1) ahead += 14_000;
        return real.call(this, data, tx);
      });
      await loadLate(a, p);
      expect(calls).toBe(2);
      expect(await stockOf(old.id)).toBe(4);
      expect(await reasons(p)).toEqual([null]);
      const where = { product_id: old.id };
      expect([
        await db().inventory_adjustments.count({ where }), await db().inventory_movements.count({ where }), await db().inventory_transactions.count({ where }),
      ]).toEqual([1, 1, 1]);
    });

    it('un conteo que no dice de qué cantidad parte no se escribe después de su página: queda con su aviso', async () => {
      const a = await createStore('A');
      const p = await preview(a, 'products', FIELDS, [[`NUEVO-${uid()}`, 'Nuevo contado', 1_000, 4]]);
      const { column_map } = await db().import_tables.findUniqueOrThrow({ where: { id: p.table_id } });
      await db().import_tables.update({
        where: { id: p.table_id },
        data: { column_map: column_map.map((c: any) => (c.field === 'stock_quantity' ? { ...c, movement: 'stock_count' } : c)) },
      });
      const { items } = await loadLate(a, p);
      expect(items.map((i) => i.entity)).toEqual(['products']);
      expect(await stockOf(items[0].entity_id)).toBe(0);
      expect(await reasons(p)).toEqual(['stock_no_time']);
    });

    it('productos nuevos cuyo inventario entró después de su página: deshacer deja existencia 0 y cada asiento con su reversión; repetirlo no agrega nada', async () => {
      const a = await createStore('A');
      const skus = [1, 2, 3].map((i) => `NUEVO-${uid()}-${i}`);
      const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'cost_price', 'stock_quantity'], skus.map((sku, i) => [sku, `Nuevo ${sku}`, 1_000, 400, i + 2]));
      const { counters } = await loadLate(a, p);
      expect(counters).toMatchObject({ created: 3, errors: 0 });
      expect(await reasons(p)).toEqual([null, null, null]);
      const saved = await db().products.findMany({ where: { store_id: a.store_id, sku: { in: skus } }, orderBy: { id: 'asc' } });
      const stocks = async () => Promise.all(saved.map((r: any) => stockOf(r.id)));
      expect(await stocks()).toEqual([2, 3, 4]);
      const entered = await entriesOf(a, p, 3);
      expect(totals(entered)).toEqual([800, 1_200, 1_600]);
      const inventory = entered[0].accounting_entry_lines.find((l: any) => Number(l.debit_amount) > 0).account_id;

      const books = async () => {
        // The store is new: every entry of its organization is of this load or of its undo.
        const all = await db().accounting_entries.findMany({ where: { organization_id: a.organization_id }, include: { accounting_entry_lines: true }, orderBy: { id: 'asc' } });
        const lines = all.flatMap((e: any) => e.accounting_entry_lines).filter((l: any) => l.account_id === inventory);
        return {
          loads: all.filter((e: any) => e.reversal_of_entry_id === null).map((e: any) => e.id),
          reversed: all.flatMap((e: any) => e.reversal_of_entry_id ?? []).sort((x: number, y: number) => x - y),
          inventory: lines.reduce((sum: number, l: any) => sum + Number(l.debit_amount) - Number(l.credit_amount), 0),
          adjustments: await db().inventory_adjustments.count({ where: { product_id: { in: saved.map((r: any) => r.id) } } }),
          items: (await db().import_run_items.findMany({ where: { run_id: p.run.id } })).map((i: any) => i.revert_status),
        };
      };
      expect(await books()).toMatchObject({ loads: entered.map((e: any) => e.id).sort((x: number, y: number) => x - y), reversed: [], inventory: 3_600 });

      expect(await undo(a, p)).toBe('reverted');
      expect(await stocks()).toEqual([0, 0, 0]);
      const after = await books();
      expect(after).toMatchObject({ reversed: after.loads, inventory: 0, items: Array(6).fill('reverted') });
      expect(after.loads).toHaveLength(3);

      // The same job again, and asking for another undo: nothing more is written.
      const { data, id } = queue.jobs[queue.jobs.length - 1];
      await inStore(a, () => undoRunner.execute(data, id)).catch(() => undefined);
      await undo(a, p).catch(() => undefined);
      expect(await books()).toEqual(after);
      expect(await stocks()).toEqual([0, 0, 0]);
    });
  });

  // ─── El impuesto de un producto que ya existe (u6-29, T37.5) ─────────────

  describe('cambiar el impuesto lo aprueba el dueño o el contador', () => {
    const TAX_FIELDS = ['sku', 'name', 'base_price', 'tax_category_names'];
    const TAXES = [...PERMISSIONS, 'store:products:taxes:approve'];
    const NOT_APPROVED = 'El impuesto no cambió: lo aprueba el dueño o el contador';

    async function taxed(store: SpecStore) {
      // Responsible for IVA: otherwise no product may have it.
      const settings = { fiscal_data: { tax_regime: 'COMUN', tax_responsibilities: ['O-48'] } };
      await db().store_settings.upsert({ where: { store_id: store.store_id }, create: { store_id: store.store_id, settings }, update: { settings } });
      const make = (name: string, tax_type: string, rate: number) =>
        db().tax_categories.create({
          data: { store_id: store.store_id, organization_id: store.organization_id, name, tax_type, tax_rates: { create: { store_id: store.store_id, name, rate } } },
        });
      return { inc: await make('INC 8 %', 'inc', 0.08), iva: await make('IVA 19 %', 'iva', 0.19) };
    }
    const assign = (product_id: number, tax_category_id: number, is_inclusive = true) => db().product_tax_assignments.create({ data: { product_id, tax_category_id, is_inclusive } });
    const taxOf = async (id: number) => {
      const found = await db().products.findUniqueOrThrow({ where: { id }, include: { product_tax_assignments: { include: { tax_categories: true }, orderBy: { tax_category_id: 'asc' } } } });
      return { price: Number(found.base_price), excluded: found.iva_excluded, taxes: found.product_tax_assignments.map((t: any) => [t.tax_categories.name, t.is_inclusive]) };
    };
    const audits = async (store: SpecStore): Promise<any[]> =>
      db().audit_logs.findMany({ where: { store_id: store.store_id, action: 'PRODUCT_TAX_CHANGED' }, orderBy: { id: 'asc' } });
    const undoneItems = async (p: Preview) =>
      (await db().import_run_items.findMany({ where: { run_id: p.run.id }, orderBy: { id: 'asc' } })).map((i: any) => [i.entity, i.revert_status, i.revert_reason]);

    const READER = [...PERMISSIONS, 'store:products:read'];
    /** «Descargar errores»: row, state and message of each line. */
    async function downloaded(store: SpecStore, p: Preview): Promise<string[][]> {
      const reports = app.get(ImportReportsService, { strict: false });
      const { buffer } = await inStore(store, () => reports.errors(p.run.public_id), READER);
      const book = new Workbook();
      await book.xlsx.load(buffer as unknown as ArrayBuffer);
      const lines: string[][] = [];
      book.getWorksheet('Filas con error')!.eachRow((line, n) => n > 1 && lines.push([line.getCell(3).text, line.getCell(10).text, line.getCell(8).text]));
      return lines;
    }

    /** The two ways a file reaches a product of the store. */
    const WAYS = [
      {
        way: 'elegido en Revisar',
        open: async (store: SpecStore, rows: Cells[], permissions: string[]) => {
          const p = (await previewSheets(store, 'products', [{ fields: TAX_FIELDS, rows }], 'create', permissions))[0];
          await chooseAll(store, p, 'update', undefined, permissions);
          return p;
        },
      },
      {
        way: 'con una hoja que actualiza',
        open: async (store: SpecStore, rows: Cells[], permissions: string[]) =>
          (await previewSheets(store, 'products', [{ fields: TAX_FIELDS, rows }], 'upsert', permissions))[0],
      },
    ];

    describe.each(WAYS)('$way', ({ open }) => {
      it('con permiso: el impuesto cambia, queda un registro por producto en un solo lote y deshacer lo devuelve exacto', async () => {
        const [a, b] = [await createStore('A'), await createStore('B')];
        const { inc, iva } = await taxed(a);
        const [one, two, same] = [await product(a), await product(a), await product(a)];
        await assign(one.id, inc.id);
        await assign(same.id, iva.id);
        const p = await open(a, [one, two, same].map((r): Cells => [r.sku, r.name, 2_000, iva.name]), TAXES);
        expect((await rowsOf(a, p)).flatMap(codes)).not.toContain('tax_not_approved');
        const before = await Promise.all([one, two, same].map((r) => taxOf(r.id)));

        granted.granted = TAXES;
        expect((await load(a, p)).counters).toMatchObject({ updated: 3, errors: 0 });
        expect((await taxOf(one.id)).taxes.map(([name]: any[]) => name)).toEqual([iva.name]);
        expect(await taxOf(two.id)).toMatchObject({ price: 2_000, taxes: [[iva.name, expect.any(Boolean)]] });
        const logs = await audits(a);
        expect(logs.map((l) => [l.resource, l.resource_id, l.user_id, l.metadata.via])).toEqual([
          ['products', one.id, a.user_id, 'excel'],
          ['products', two.id, a.user_id, 'excel'],
        ]);
        expect(new Set(logs.map((l) => l.metadata.batch_id))).toEqual(new Set([p.run.public_id]));
        expect(JSON.stringify(logs[0].old_values)).toContain(inc.name);
        expect(JSON.stringify(logs[0].new_values)).toContain(iva.name);

        await undo(a, p);
        expect(await Promise.all([one, two, same].map((r) => taxOf(r.id)))).toEqual(before);
        const back = (await audits(a)).slice(2);
        expect(back.map((l) => [l.resource_id, l.metadata.via, l.metadata.reverts_batch_id]).sort()).toEqual([
          [one.id, 'revert', p.run.public_id],
          [two.id, 'revert', p.run.public_id],
        ].sort());
        expect(new Set(back.map((l) => l.metadata.batch_id)).size).toBe(1);
        expect(await audits(b)).toEqual([]);
      });

      it('sin permiso: el precio cambia, el impuesto no, y la fila lo dice desde Revisar', async () => {
        const a = await createStore('A');
        const { inc, iva } = await taxed(a);
        const [old, only] = [await product(a), await product(a, { base_price: 2_000 })];
        await assign(old.id, inc.id);
        const p = await open(a, [[old.sku, old.name, 2_000, iva.name], [only.sku, only.name, 2_000, iva.name]], PERMISSIONS);
        expect((await rowsOf(a, p)).map((r) => messageOf(r, 'tax_not_approved'))).toEqual([NOT_APPROVED, NOT_APPROVED]);
        granted.granted = PERMISSIONS;
        expect((await load(a, p)).counters).toMatchObject({ errors: 0 });
        expect(await taxOf(old.id)).toEqual({ price: 2_000, excluded: false, taxes: [[inc.name, true]] });
        expect((await taxOf(only.id)).taxes).toEqual([]);
        // Said once, not twice.
        expect((await stagedCodes(p)).map((found) => found.filter((c) => c === 'tax_not_approved').length)).toEqual([1, 1]);
        // The result counts the two, also the one that only changed its tax, and the download brings them.
        expect(await noticedIn(p)).toBe(2);
        expect((await downloaded(a, p)).map(([ref, , message]) => [ref, message])).toEqual(p.refs.map((ref) => [ref, NOT_APPROVED]));
        expect(await audits(a)).toEqual([]);
      });

      it('manda el permiso de quien confirma: el que se perdió después de Revisar, o el que no se puede comprobar, no cambia el impuesto', async () => {
        const a = await createStore('A');
        const { iva } = await taxed(a);
        for (const now of [PERMISSIONS, undefined]) {
          const old = await product(a);
          const p = await open(a, [[old.sku, old.name, 2_000, iva.name]], TAXES);
          expect((await rowsOf(a, p)).flatMap(codes)).not.toContain('tax_not_approved');
          granted.granted = now ?? PERMISSIONS;
          if (!now) {
            // The page does not know what the person may do.
            const handler = registry.require('products') as any;
            for (const method of ['applyPage', 'applyExisting']) {
              const real = handler[method].bind(handler);
              jest.spyOn(handler, method).mockImplementation((...args: any[]) =>
                real(...args.map((arg) => (arg?.options ? { ...arg, options: { ...arg.options, granted: undefined } } : arg))),
              );
            }
          }
          expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
          expect(await taxOf(old.id)).toEqual({ price: 2_000, excluded: false, taxes: [] });
          expect((await stagedCodes(p))[0].filter((c) => c === 'tax_not_approved')).toHaveLength(1);
          expect(await noticedIn(p)).toBe(1);
          jest.restoreAllMocks();
        }
        expect(await audits(a)).toEqual([]);
      });

      it('excluido de IVA + un IVA en el archivo: deja de estarlo, Revisar lo dice, y deshacer devuelve los dos juntos', async () => {
        const a = await createStore('A');
        const { inc, iva } = await taxed(a);
        const [old, other, empty] = [await product(a, { iva_excluded: true }), await product(a, { iva_excluded: true }), await product(a)];
        await assign(old.id, inc.id);
        const p = await open(a, [[old.sku, old.name, 2_000, iva.name], [other.sku, other.name, 2_000, inc.name], [empty.sku, empty.name, 2_000, '']], TAXES);
        const said = (await rowsOf(a, p)).map((r) => JSON.stringify([changed(r), r.issues]));
        expect(said[0]).toMatch(/[Ee]xcluido de IVA/);
        expect(said[2]).not.toMatch(/[Ee]xcluido de IVA/);
        granted.granted = TAXES;
        expect((await load(a, p)).counters).toMatchObject({ updated: 3, errors: 0 });
        expect(await taxOf(old.id)).toMatchObject({ excluded: false, taxes: [[iva.name, expect.any(Boolean)]] });
        // Only an IVA ends it, and an empty cell never starts it.
        expect(await taxOf(other.id)).toMatchObject({ excluded: true, taxes: [[inc.name, expect.any(Boolean)]] });
        expect(await taxOf(empty.id)).toMatchObject({ excluded: false, taxes: [] });
        await undo(a, p);
        expect(await taxOf(old.id)).toEqual({ price: 1_000, excluded: true, taxes: [[inc.name, true]] });
        expect(await taxOf(other.id)).toEqual({ price: 1_000, excluded: true, taxes: [] });
      });

      it('deshacer sin el permiso: ese producto queda completo como lo dejó la carga; el otro sí vuelve', async () => {
        const a = await createStore('A');
        const { iva } = await taxed(a);
        const [old, free] = [await product(a), await product(a)];
        const p = await open(a, [[old.sku, old.name, 2_000, iva.name], [free.sku, free.name, 2_000, '']], TAXES);
        granted.granted = TAXES;
        expect((await load(a, p)).counters).toMatchObject({ updated: 2, errors: 0 });
        undoing.granted = PERMISSIONS;
        await undo(a, p);
        expect(await taxOf(old.id)).toMatchObject({ price: 2_000, taxes: [[iva.name, expect.any(Boolean)]] });
        expect((await taxOf(free.id)).price).toBe(1_000);
        expect(await undoneItems(p)).toEqual([['products', 'blocked', 'tax_not_approved'], ['products', 'reverted', null]]);
        expect(await audits(a)).toHaveLength(1);
      });
    });

    const openChosen = WAYS[0].open;

    it('una hoja que actualiza y solo trae otro impuesto: la fila queda sin cambios, con su aviso; la que además trae otro precio sí se actualiza (u5-38)', async () => {
      const [a, b] = [await createStore('A'), await createStore('B')];
      const { inc, iva } = await taxed(a);
      const [only, both] = [await product(a), await product(a)];
      await assign(only.id, inc.id);
      const foreign = await product(b);
      const p = (
        await previewSheets(a, 'products', [{ fields: TAX_FIELDS, rows: [[only.sku, only.name, Number(only.base_price), iva.name], [both.sku, both.name, 2_000, iva.name]] }], 'upsert', PERMISSIONS)
      )[0];
      granted.granted = PERMISSIONS;
      const { results, counters } = await load(a, p);
      expect(results.map((r) => r.outcome)).toEqual(['unchanged', 'updated']);
      expect(counters).toMatchObject({ created: 0, updated: 1, errors: 0 });
      expect([(await taxOf(only.id)).taxes, (await taxOf(both.id)).taxes, (await taxOf(both.id)).price]).toEqual([[['INC 8 %', true]], [], 2_000]);
      expect((await db().import_run_items.findMany({ where: { run_id: p.run.id, entity: 'products' } })).map((i: any) => i.entity_id)).toEqual([both.id]);
      expect(await noticedIn(p)).toBe(2);
      expect(await downloaded(a, p)).toEqual([[p.refs[0], 'Sin cambios, con aviso', NOT_APPROVED], [p.refs[1], 'Cargada con aviso', NOT_APPROVED]]);
      expect(await db().import_run_items.count({ where: { entity: 'products', entity_id: foreign.id } })).toBe(0);
    });

    it('solo cambia el impuesto y sin permiso: un único mensaje en Revisar, y el resultado y la descarga lo dicen (u2-14)', async () => {
      const [a, b] = [await createStore('A'), await createStore('B')];
      const taxes = await taxed(a);
      const foreign = await taxed(b);
      const [only, equal, counted] = [await product(a), await product(a), await product(a)];
      await assign(equal.id, taxes.iva.id);
      await stocked(a, counted.id, 7);
      const p = (
        await previewSheets(a, 'products', [{
          fields: [...TAX_FIELDS, 'stock_quantity'],
          rows: [only, equal, counted].map((r): Cells => [r.sku, r.name, 1_000, taxes.iva.name, r === counted ? 7 : '']),
        }])
      )[0];
      await chooseAll(a, p, 'update');
      const twin = await product(b);
      const other = await openChosen(b, [[twin.sku, twin.name, 1_000, foreign.iva.name]], PERMISSIONS);
      const said = (await rowsOf(a, p)).map((r) => codes(r).filter((c) => c === 'tax_not_approved' || c === 'nothing_to_change'));
      // The second one has that tax already: that one does say what the store has. The third brings the count it has.
      expect(said).toEqual([['tax_not_approved'], ['nothing_to_change'], ['tax_not_approved']]);

      granted.granted = PERMISSIONS;
      const { results, counters } = await load(a, p);
      expect(counters).toMatchObject({ updated: 0, errors: 0 });
      expect(results.map((r) => r.outcome)).toEqual(['unchanged', 'unchanged', 'unchanged']);
      expect((await taxOf(only.id)).taxes).toEqual([]);
      expect(await noticedIn(p)).toBe(2);
      const line = (row: number) => [p.refs[row], 'Sin cambios, con aviso', NOT_APPROVED];
      expect(await downloaded(a, p)).toEqual([line(0), line(2)]);
      // The import of the other store is its own.
      expect((await stagedCodes(other))[0]).toContain('tax_not_approved');
      expect((await runOf(other)).tally).toBeNull();
      await load(b, other);
      expect([await noticedIn(other), (await downloaded(b, other)).map(([ref]) => ref)]).toEqual([1, other.refs]);
      expect(await noticedIn(p)).toBe(2);
    });

    it('fila escrita a mano en Revisar: con cambios o solo con su impuesto, el número es el de la descarga (u2-14)', async () => {
      const a = await createStore('A');
      const { iva } = await taxed(a);
      const [first, changes, only] = [await product(a), await product(a), await product(a)];
      const p = await openChosen(a, [[first.sku, first.name, 1_000, iva.name]], PERMISSIONS);
      const { revision } = await runOf(p);
      const { row_refs } = await inStore(a, () => staging.addRows(p.run.public_id, p.table_id, { revision, count: 2 }));
      p.refs.push(...row_refs);
      for (const [row, record, price] of [[1, changes, '2000'], [2, only, '1000']] as const) {
        await edit(a, p, row, { sku: record.sku, name: record.name, base_price: price, tax_category_names: iva.name });
        await choose(a, p, row, 'update');
      }
      granted.granted = PERMISSIONS;
      expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
      expect(await downloaded(a, p)).toEqual([
        [p.refs[0], 'Sin cambios, con aviso', NOT_APPROVED],
        [p.refs[1], 'Cargada con aviso', NOT_APPROVED],
        [p.refs[2], 'Sin cambios, con aviso', NOT_APPROVED],
      ]);
      expect(await noticedIn(p)).toBe(3);
    });

    it('la fila del archivo quedó por fuera y la escrita a mano se cargó: también se cuenta (u2-14)', async () => {
      const a = await createStore('A');
      const { iva } = await taxed(a);
      const [first, mine] = [await product(a), await product(a)];
      const p = await preview(a, 'products', TAX_FIELDS, [[first.sku, first.name, 1_000, '']]);
      const { revision } = await runOf(p);
      p.refs.push(...(await inStore(a, () => staging.addRows(p.run.public_id, p.table_id, { revision, count: 1 }))).row_refs);
      await edit(a, p, 1, { sku: mine.sku, name: mine.name, base_price: '2000', tax_category_names: iva.name });
      await choose(a, p, 1, 'update');
      granted.granted = PERMISSIONS;
      const { results } = await load(a, p);
      expect(results.map((r) => r.outcome)).toEqual(['existing']);
      expect([await noticedIn(p), (await downloaded(a, p)).map(([ref]) => ref)]).toEqual([1, [p.refs[1]]]);
    });

    it('quien sí puede aprobar impuestos abre Revisar: lee qué hacer, y el impuesto no cambia en silencio (u2-14)', async () => {
      const a = await createStore('A');
      const { iva } = await taxed(a);
      const old = await product(a);
      const p = await openChosen(a, [[old.sku, old.name, 2_000, iva.name]], PERMISSIONS);
      const read = async (permissions: string[]) =>
        inStore(a, async () => (await view.rowsPage(await runOf(p), p.table_id, { limit: 100 } as any)).rows[0], permissions);
      expect(messageOf(await read(PERMISSIONS), 'tax_not_approved')).toBe(NOT_APPROVED);
      const told = messageOf(await read(TAXES), 'tax_not_approved');
      expect(told).toContain('sube solo estas filas en una importación nueva');
      expect(told).not.toContain('lo aprueba el dueño');
      granted.granted = TAXES;
      expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
      expect(await taxOf(old.id)).toMatchObject({ price: 2_000, taxes: [] });
      expect(await audits(a)).toEqual([]);

      // What it says works: a new import, reviewed with the permission, changes it.
      const again = await openChosen(a, [[old.sku, old.name, 2_000, iva.name]], TAXES);
      expect((await rowsOf(a, again)).flatMap(codes)).not.toContain('tax_not_approved');
      expect((await load(a, again)).counters).toMatchObject({ updated: 1, errors: 0 });
      expect((await taxOf(old.id)).taxes.map(([name]: any[]) => name)).toEqual([iva.name]);
    });

    it.each(WAYS)('quien dejó de ser superadministrador no cambia impuestos, y el escritor del Excel ya no lo ve como tal, $way (u2-14)', async ({ open }) => {
      const a = await createStore('A');
      const { iva } = await taxed(a);
      const old = await product(a);
      const p = await open(a, [[old.sku, old.name, 2_000, iva.name]], TAXES);
      granted.granted = PERMISSIONS;
      // The job was queued while the person was one.
      const isolated = RequestContextService.runIsolated.bind(RequestContextService);
      const writer = (registry.require('products') as any).writer;
      const upload = writer.uploadProducts.bind(writer);
      const seen: unknown[] = [];
      jest.spyOn(writer, 'uploadProducts').mockImplementation((...args: any[]) => {
        seen.push(RequestContextService.getContext()?.is_super_admin);
        return upload(...args);
      });
      const execute = runner.execute.bind(runner);
      jest.spyOn(runner, 'execute').mockImplementation((...args: any[]) =>
        isolated({ ...RequestContextService.getContext(), is_super_admin: true } as any, () => (execute as any)(...args)),
      );
      expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
      expect(await taxOf(old.id)).toMatchObject({ price: 2_000, taxes: [] });
      expect((await stagedCodes(p))[0].filter((c) => c === 'tax_not_approved')).toHaveLength(1);
      expect(await audits(a)).toEqual([]);
      // Chosen rows do not go through the writer of the Excel.
      expect(seen).toEqual(open === openChosen ? [] : [false]);
    });

    it('deshacer sin el permiso deja también sus variantes y sus existencias', async () => {
      const a = await createStore('A');
      const { iva } = await taxed(a);
      const parent = await product(a, { track_inventory: true });
      const size = await db().product_variants.create({ data: { product_id: parent.id, sku: `${parent.sku}-S`, name: 'S', attributes: { Talla: 'S' } } });
      await stocked(a, parent.id, 7, size.id);
      const single = await product(a);
      await stocked(a, single.id, 7);
      const p = (
        await previewSheets(a, 'products', [{
          fields: ['sku', 'name', 'base_price', 'tax_category_names', 'parent_sku', 'variant_size', 'stock_quantity'],
          rows: [
            [parent.sku, parent.name, 2_000, iva.name, '', '', ''],
            [size.sku, parent.name, 2_500, '', parent.sku, 'S', 12],
            [single.sku, single.name, 2_000, iva.name, '', '', 12],
          ],
        }], 'create', TAXES)
      )[0];
      await chooseAll(a, p, 'update', undefined, TAXES);
      granted.granted = TAXES;
      expect((await load(a, p)).counters).toMatchObject({ errors: 0 });
      expect([await stockOf(parent.id, size.id), await stockOf(single.id)]).toEqual([12, 12]);
      undoing.granted = PERMISSIONS;
      await undo(a, p);
      expect((await undoneItems(p)).filter(([, status]: any[]) => status !== 'blocked')).toEqual([]);
      expect([await stockOf(parent.id, size.id), await stockOf(single.id)]).toEqual([12, 12]);
      // Whoever may approve it undoes the rest.
      undoing.granted = 'all';
      await undo(a, p);
      expect([await stockOf(parent.id, size.id), await stockOf(single.id)]).toEqual([7, 7]);
      expect((await taxOf(single.id)).taxes).toEqual([]);
    });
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
    expect(await imported(a, p)).toEqual({ id: { in: [parent.id] } });
    const [now, xl] = await variantsOf(parent.id);
    expect([now.id, Number(now.price_override), await stockOf(parent.id, now.id)]).toEqual([s.id, 1_200, 9]);
    expect([xl.attributes, Number(xl.price_override), await stockOf(parent.id, xl.id)]).toEqual([{ Talla: 'XL' }, 1_300, 6]);
    expect(Number((await db().products.findUnique({ where: { id: parent.id } })).base_price)).toBe(1_000);
  });

  it.each([
    // The first row also carries the product: its price says whose it is.
    { s: 50_000, m: 50_000, shown: [['S: 1000', 'S: 50000'], ['1000', '50000']] },
    { s: 50_000, m: 1_000, shown: [['S: 1000', 'S: 50000'], undefined] },
  ])('una fila por talla, sin la del producto: el precio de la primera también se muestra y se escribe ($s y $m)', async ({ s, m, shown }) => {
    const a = await createStore('A');
    const parent = await shirt(a, ['S', 'M']);
    const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'variant_size'], [
      [`${parent.sku}-S`, parent.name, s, 'S'],
      [`${parent.sku}-M`, parent.name, m, 'M'],
    ]);
    await chooseAll(a, p, 'update');
    expect((await rowsOf(a, p)).map((r) => changed(r).base_price)).toEqual(shown);
    const { counters, items } = await load(a, p);
    expect(counters).toMatchObject({ errors: 0 });
    // Only prices of sizes: no item of the product, and it is still in «Ver lo importado».
    expect(items.map((i) => i.entity)).not.toContain('products');
    expect(await imported(a, p)).toEqual({ id: { in: [parent.id] } });
    const price = async () => (await variantsOf(parent.id)).map((v) => (v.price_override === null ? null : Number(v.price_override)));
    expect(await price()).toEqual([m === 1_000 ? null : m, s]);
    expect(Number((await db().products.findUnique({ where: { id: parent.id } })).base_price)).toBe(1_000);
    expect(await undo(a, p)).toBe('reverted');
    expect(await price()).toEqual([null, null]);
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

  it('un producto que archivó un deshacer no vuelve si otro ya tomó el SKU de una de sus variantes', async () => {
    const a = await createStore('A');
    const sku = `TALLAS-${uid()}`;
    const fields = ['sku', 'name', 'base_price', 'variant_size'];
    const first = await preview(a, 'products', fields, [[sku, `Tallas ${sku}`, 1_000, 'S; M']]);
    expect((await load(a, first)).counters).toMatchObject({ created: 1 });
    expect(await undo(a, first)).toBe('reverted');
    const p = await preview(a, 'products', ['sku', 'name', 'base_price'], [[sku, `Tallas ${sku}`, 1_500]]);
    await product(a, { sku: `${sku}-S` });
    await chooseAll(a, p, 'update');
    const [row] = await rowsOf(a, p);
    expect([row.action, codes(row).includes('key_in_use')]).toEqual(['error', true]);
  });

  it('una marca que archivó una persona no se promete: la fila lo dice en la vista previa', async () => {
    const a = await createStore('A');
    const old = await product(a);
    const name = `Archivada ${uid()}`;
    const brand = await db().brands.create({ data: { store_id: a.store_id, name, slug: name.toLowerCase().replace(' ', '-'), state: 'archived' } });
    const p = await preview(a, 'products', ['sku', 'name', 'base_price', 'brand_name'], [[old.sku, old.name, 2_000, name]]);
    await chooseAll(a, p, 'update');
    const [row] = await rowsOf(a, p);
    expect([row.action, codes(row).includes('reference_missing')]).toEqual(['error', true]);
    expect(row.issues.find((i) => i.code === 'reference_missing')).toMatchObject({ field: 'brand_name', message: expect.stringContaining(`«${name}» está archivada`) });
    await db().brands.update({ where: { id: brand.id }, data: { state: 'active' } });
    await inStore(a, () => validation.revalidateTable(p.run, p.table_id));
    expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
    expect((await db().products.findUnique({ where: { id: old.id } })).brand_id).toBe(brand.id);
  });

  it('QUI-1471 · la fila de una variante con otra marca o categoría dice que no cambian, nunca «lo mismo que ya tienes»', async () => {
    const a = await createStore('A');
    const parent = await shirt(a, ['S', 'M']);
    const [brand, category] = [`Marca ${uid()}`, `Categoria ${uid()}`];
    await db().brands.create({ data: { store_id: a.store_id, name: brand, slug: `marca-${uid()}`, state: 'active' } });
    const p = await preview(a, 'products', ['parent_sku', 'sku', 'variant_size', 'brand_name', 'category_names'], [
      [parent.sku, `${parent.sku}-S`, 'S', brand, category],
      [parent.sku, `${parent.sku}-M`, 'M', '', ''],
    ]);
    await chooseAll(a, p, 'update');
    const [other, same] = await rowsOf(a, p);
    expect(noticeOf(other, 'variant_product_data_kept')).toMatchObject({ severity: 'warning', message: expect.stringContaining('la marca y la categoría') });
    expect(codes(other)).not.toContain('nothing_to_change');
    expect(other.issues.map((i: { message: string }) => i.message).join()).not.toContain('lo mismo que ya tienes');
    expect(noticeOf(same, 'variant_product_data_kept')).toBeUndefined();
    expect(same.issues.map((i: { message: string }) => i.message).join()).toContain('lo mismo que ya tienes');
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
    expect(await imported(a, p, 'customers')).toEqual({ id: { in: [away.id] } });
    expect(await imported(b, p, 'customers')).toEqual({ id: { in: [] } });
    const [now] = await photo('users', [away.id]);
    expect(now.store_users.map((l: any) => l.store_id).sort()).toEqual([a.store_id, b.store_id].sort());
    expect({ ...now, store_users: null }).toEqual({ ...before[0], store_users: null });
    expect(await undo(a, p)).toBe('reverted');
    expect((await photo('users', [away.id]))[0].store_users.map((l: any) => l.store_id)).toEqual([b.store_id]);
  });

  it('QUI-1471 · cliente archivado en otra tienda: «Actualizar» lo reactiva y lo agrega a esta, y lo avisa antes; deshacer lo deja archivado', async () => {
    const a = await createStore('A');
    const b = await createStore('B', a.organization_id);
    const away = await customer(b, { document_type: 'CC', document_number: nit(), state: 'archived' });
    const p = await preview(a, 'customers', ['document_type', 'document_number', 'first_name', 'last_name'], [['CC', away.document_number, 'Ana', 'Ruiz']]);
    const linked = await choose(a, p, 0, 'update');
    expect(JSON.stringify(linked)).toContain('archivado en otra tienda');
    expect(JSON.stringify(linked)).not.toContain(away.last_name);
    expect((await load(a, p)).counters).toMatchObject({ created: 0, updated: 1, errors: 0 });
    const state = async () => {
      const [now] = await photo('users', [away.id]);
      return [now.state, now.first_name, now.store_users.map((l: any) => l.store_id).sort()];
    };
    expect(await state()).toEqual(['active', away.first_name, [a.store_id, b.store_id].sort()]);
    expect(await undo(a, p)).toBe('reverted');
    expect(await state()).toEqual(['archived', away.first_name, [b.store_id]]);
  });

  // ─── Deshacer cuando otro ya tomó la llave ──────────────────────────────

  const reverts = async (p: Preview) =>
    (await db().import_run_items.findMany({ where: { run_id: p.run.id }, orderBy: { id: 'asc' } })).map((i: any) => [i.entity_id, i.revert_status, i.revert_reason]);

  it('clientes: deshacer no repone el documento ni el correo que otro ya tomó; ese queda como está con su motivo y el resto se deshace', async () => {
    const a = await createStore('A');
    const make = () => customer(a, { document_type: 'CC', document_number: nit() });
    const [byDocument, byEmail, free] = [await make(), await make(), await make()];
    const p = await preview(a, 'customers', ['document_type', 'document_number', 'first_name', 'last_name', 'email'], [
      ['CC', nit(), 'Nueva', 'Uno', byDocument.email],
      ['CC', byEmail.document_number, 'Nueva', 'Dos', `otro-${uid()}@harness.test`],
      ['CC', nit(), 'Nueva', 'Tres', free.email],
    ]);
    await chooseAll(a, p, 'update');
    expect((await load(a, p)).counters).toMatchObject({ updated: 3, errors: 0 });
    const tookDocument = await customer(a, { document_type: 'CC', document_number: byDocument.document_number });
    await customer(a, { document_type: 'CC', document_number: nit(), email: byEmail.email.toUpperCase() });

    const shown: any = await inStore(a, () => undoService.preview(p.run.public_id, { scope: 'all' }));
    expect(JSON.stringify(shown)).toContain('key_taken');
    expect(await undo(a, p)).toBe('partially_reverted');
    expect(await reverts(p)).toEqual([[byDocument.id, 'blocked', 'key_taken'], [byEmail.id, 'blocked', 'key_taken'], [free.id, 'reverted', null]]);
    const now = await photo('users', [byDocument.id, byEmail.id, free.id]);
    expect(now.map((r) => r.first_name)).toEqual(['Nueva', 'Nueva', 'Cliente']);
    expect(now[2].document_number).toBe(free.document_number);
    expect(await db().users.count({ where: { organization_id: a.organization_id, document_number: byDocument.document_number } })).toBe(1);

    // Free again: the same undo brings it back.
    await db().users.update({ where: { id: tookDocument.id }, data: { document_number: nit() } });
    await undo(a, p);
    expect((await photo('users', [byDocument.id]))[0].document_number).toBe(byDocument.document_number);
  });

  it('productos: el SKU de antes de una variante que ya usa otro producto no se repone; el resto sí', async () => {
    const a = await createStore('A');
    const [parent, other] = [await shirt(a, ['S']), await shirt(a, ['S'])];
    const variants = [(await variantsOf(parent.id))[0], (await variantsOf(other.id))[0]];
    for (const v of variants) await db().product_variants.update({ where: { id: v.id }, data: { barcode: barcode() } });
    const coded = [(await variantsOf(parent.id))[0], (await variantsOf(other.id))[0]];
    const p = await preview(a, 'products', ['name', 'sku', 'barcode', 'base_price'], [
      [parent.name, `V-${uid()}`, coded[0].barcode, 1_000],
      [other.name, `V-${uid()}`, coded[1].barcode, 1_000],
    ]);
    await chooseAll(a, p, 'update');
    expect((await rowsOf(a, p)).map((r) => [r.action, Object.keys(changed(r))])).toEqual(Array(2).fill(['update', ['sku']]));
    expect((await load(a, p)).counters).toMatchObject({ updated: 2, errors: 0 });
    expect((await variantsOf(parent.id))[0].sku).not.toBe(coded[0].sku);
    const taker = await product(a, { sku: coded[0].sku });
    expect(await undo(a, p)).toBe('partially_reverted');
    const items = await db().import_run_items.findMany({ where: { run_id: p.run.id, entity: 'product_variants' }, orderBy: { id: 'asc' } });
    expect(items.map((i: any) => [i.entity_id, i.revert_status, i.revert_reason])).toEqual([[coded[0].id, 'blocked', 'key_taken'], [coded[1].id, 'reverted', null]]);
    expect(items[0].revert_ref).toEqual({ ref_table: 'products', ref_id: taker.id });
    expect((await variantsOf(parent.id))[0].sku).not.toBe(coded[0].sku);
    expect((await variantsOf(other.id))[0].sku).toBe(coded[1].sku);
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

  it('el SKU que arma «S; M; L» en una hoja y viene escrito en otra también se avisa', async () => {
    const a = await createStore('A');
    const sku = `ARMA-${uid()}`;
    const [, two] = await previewSheets(a, 'products', [
      { fields: ['name', 'sku', 'base_price', 'variant_size'], rows: [['Camisa', sku, 1, 'S; M; L']] },
      { fields: ['name', 'sku', 'base_price'], rows: [['Suelta', `${sku}-M`, 2], ['Otra', `${sku}-XL`, 2]] },
    ]);
    const rows = await rowsOf(a, two);
    expect(rows.map((r) => codes(r).includes('sku_repeated_in_file'))).toEqual([true, false]);
    expect(rows[0].issues.find((i) => i.code === 'sku_repeated_in_file')?.message).toContain(`${sku}-M ya está en la fila 2 de «Hoja 1»`);
  });

  // ─── u5-23 · la dirección incompleta es un aviso (D21) ──────────────────
  //
  // Como dueño que sube su Excel de proveedores con Nombre, NIT y Ciudad,
  // quiero que entren todos aunque falte la dirección, y que cada fila me diga
  // qué dato no se guardó, para no perder proveedores ni datos sin saberlo.
  //
  // Pasos en pantalla: Importar → subir el Excel → Revisar: 30 filas nuevas con
  // el aviso «La ciudad no se guardó: falta la dirección» → Importar → 30
  // creados, 0 con error → Proveedores: los 30 están, sin dirección.

  const suppliersOf = (store: SpecStore): Promise<any[]> =>
    db().suppliers.findMany({ where: { organization_id: store.organization_id }, include: { addresses: true }, orderBy: { id: 'asc' } });
  const addressesOf = (store: SpecStore): Promise<number> =>
    db().addresses.count({ where: { OR: [{ store_id: store.store_id }, { organization_id: store.organization_id }] } });
  const stagedCodes = async (p: Preview): Promise<string[][]> =>
    (await db().import_staging_rows.findMany({ where: { run_id: p.run.id }, orderBy: { id: 'asc' } })).map((r: any) => (r.errors ?? []).map((i: any) => i.code));
  /** Loaded rows with a notice, as the result of the import counts them. */
  const noticedIn = async (p: Preview): Promise<number> =>
    (await db().import_runs.findUnique({ where: { id: p.run.id }, select: { tally: true } })).tally.total.loaded_with_notice ?? 0;
  const messageOf = (row: StagingRowView, code: string) => row.issues.find((i) => i.code === code)?.message;

  it('30 proveedores con Nombre, NIT y Ciudad: entran los 30, sin dirección y cada uno con su aviso', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'suppliers', ['name', 'tax_id', 'city'], Array.from({ length: 30 }, (_, i) => [`Proveedor ${i + 1}`, nit(), 'Cali']));
    const rows = await rowsOf(a, p);
    expect(rows).toHaveLength(30);
    for (const row of rows) {
      expect([row.action, row.issues.find((i) => i.code === 'incomplete_address')]).toEqual([
        'create',
        expect.objectContaining({ severity: 'warning', message: 'La ciudad no se guardó: falta la dirección' }),
      ]);
    }
    expect((await load(a, p)).counters).toMatchObject({ created: 30, errors: 0, skipped: 0 });
    const saved = await suppliersOf(a);
    expect([saved.length, saved.every((s) => s.address_id === null), await addressesOf(a)]).toEqual([30, true, 0]);
  });

  it('proveedor con dirección y sin ciudad: entra sin dirección; con las dos, la dirección se guarda como siempre', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'suppliers', ['code', 'name', 'address_line1', 'city'], [['X-1', 'Sin ciudad', 'Calle 5', ''], ['X-2', 'Completo', 'Calle 6', 'Cali']]);
    const rows = await rowsOf(a, p);
    expect(rows.map((r) => messageOf(r, 'incomplete_address'))).toEqual(['La dirección no se guardó: falta la ciudad', undefined]);
    expect((await load(a, p)).counters).toMatchObject({ created: 2, errors: 0 });
    const [half, whole] = await suppliersOf(a);
    expect([half.address_id, await addressesOf(a)]).toEqual([null, 1]);
    expect(whole.addresses).toMatchObject({ address_line1: 'Calle 6', city: 'Cali' });
  });

  it('cliente con dirección y sin ciudad: entra sin dirección y con aviso', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'customers', ['first_name', 'last_name', 'document_type', 'document_number', 'address_line_1', 'state'], [['Ana', 'Ruiz', 'CC', nit(), 'Calle 5', 'Valle']]);
    const [row] = await rowsOf(a, p);
    expect([row.action, messageOf(row, 'missing_city')]).toEqual(['create', 'La dirección y el departamento no se guardaron: falta la ciudad']);
    const { counters, items } = await load(a, p);
    expect(counters).toMatchObject({ created: 1, errors: 0 });
    expect((await photo('users', [items[0].entity_id]))[0].addresses).toEqual([]);
  });

  const HALF = ['code', 'name', 'address_line1', 'city'];
  it.each([
    { how: '«Actualizar» con solo otra ciudad', choice: 'update' as const, fields: ['code', 'name', 'city'], cells: ['Bogotá'], says: 'La ciudad no se guardó: falta la dirección. La que ya tiene queda como está.' },
    { how: '«Reemplazar» con solo otra ciudad', choice: 'replace' as const, fields: HALF, cells: ['', 'Bogotá'], says: 'La ciudad no se guardó: falta la dirección. La que ya tiene queda como está.' },
    { how: '«Reemplazar» con la misma ciudad y la dirección vacía', choice: 'replace' as const, fields: HALF, cells: ['', 'Cali'], says: 'La ciudad no se guardó: falta la dirección. La que ya tiene queda como está.' },
    { how: '«Reemplazar» con solo el país', choice: 'replace' as const, fields: [...HALF, 'country_code'], cells: ['', '', 'CO'], says: 'El país no se guardó: faltan la dirección y la ciudad. La que ya tiene queda como está.' },
  ])('proveedor que ya existe, $how: la dirección guardada no cambia ni se borra, y el resto sí', async ({ choice, fields, cells, says }) => {
    const a = await createStore('A');
    const own = await saveAddress(a, { organization_id: a.organization_id });
    const old = await supplier(a, { address_id: own.id });
    const p = await preview(a, 'suppliers', fields, [[old.code, 'Nombre nuevo', ...cells]]);
    await chooseAll(a, p, choice);
    const [row] = await rowsOf(a, p);
    expect([row.action, messageOf(row, 'incomplete_address'), Object.keys(changed(row))]).toEqual(['update', says, ['name']]);
    expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
    const [now] = await photo('suppliers', [old.id]);
    expect([now.name, now.address_id, now.addresses.address_line1, now.addresses.city, await addressesOf(a)]).toEqual(['Nombre nuevo', own.id, 'Calle 1 # 2-3', 'Cali', 1]);
  });

  it('proveedor que ya existe: la ciudad guardada completa la dirección nueva como hoy, y sin ciudad guardada sale el aviso', async () => {
    const a = await createStore('A');
    const own = await saveAddress(a, { organization_id: a.organization_id });
    const [withCity, without] = [await supplier(a, { address_id: own.id }), await supplier(a)];
    const p = await preview(a, 'suppliers', ['code', 'name', 'address_line1'], [[withCity.code, 'Uno', 'Calle 99'], [without.code, 'Dos', 'Calle 99']]);
    await chooseAll(a, p, 'update');
    expect((await rowsOf(a, p)).map((r) => messageOf(r, 'incomplete_address'))).toEqual([undefined, 'La dirección no se guardó: falta la ciudad']);
    expect((await load(a, p)).counters).toMatchObject({ updated: 2, errors: 0 });
    const [one, two] = await photo('suppliers', [withCity.id, without.id]);
    expect(one.addresses).toMatchObject({ address_line1: 'Calle 99', city: 'Cali' });
    expect([two.name, two.address_id]).toEqual(['Dos', null]);
  });

  it.each(['update', 'replace'] as const)('cliente que ya existe, «%s» con dirección y sin ciudad: la guardada no cambia, el resto sí, y la fila lo dice', async (choice) => {
    const a = await createStore('A');
    const old = await customer(a, { document_type: 'CC', document_number: nit() });
    await saveAddress(a, { user_id: old.id, type: 'shipping', is_primary: true });
    const [before] = await photo('users', [old.id]);
    const p = await preview(a, 'customers', CONTACT, [['CC', old.document_number, 'Nombre', old.last_name, 'Carrera 70', '', '', '']]);
    await chooseAll(a, p, choice);
    const [row] = await rowsOf(a, p);
    expect([row.action, messageOf(row, 'missing_city')]).toEqual(['update', 'La dirección no se guardó: falta la ciudad. La que ya tiene queda como está.']);
    expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
    const [now] = await photo('users', [old.id]);
    expect([now.first_name, now.addresses]).toEqual(['Nombre', before.addresses]);
  });

  // ─── u5-23 · un cliente en dos filas con dos direcciones ────────────────

  const PLACE = ['document_type', 'document_number', 'first_name', 'last_name', 'email', 'address_line_1', 'city'];
  const REPEATED = 'document_repeated_in_file';
  const LEFT_OUT = 'duplicate_in_file';
  const repeatedCard = (p: Preview): Promise<any> =>
    db().import_decisions.findFirst({ where: { run_id: p.run.id, table_id: p.table_id, kind: 'duplicate', status: { not: 'obsolete' } } });
  /** Answer of the card of the repeated rows. */
  const answerRepeated = async (store: SpecStore, p: Preview, value: 'keep_first' | 'keep_last' | 'review') => {
    const { id } = await repeatedCard(p);
    const { revision } = await runOf(p);
    await inStore(store, () => staging.decide(p.run.public_id, id, { revision, value }));
  };
  const verdicts = async (store: SpecStore, p: Preview) => (await rowsOf(store, p)).map((row) => [row.action, codes(row)]);
  const citiesOf = async (id: number): Promise<string[]> => (await photo('users', [id]))[0].addresses.map((x: any) => x.city).sort();
  it.each([
    { where: 'en una hoja', sheets: 1, type: '', mail: false },
    { where: 'en una hoja con tipo de documento', sheets: 1, type: 'CC', mail: false },
    { where: 'en una hoja con tipo y correo', sheets: 1, type: 'CC', mail: true },
    { where: 'en una hoja con correo y sin tipo', sheets: 1, type: '', mail: true },
    { where: 'en dos hojas', sheets: 2, type: 'CC', mail: true },
  ])('el mismo cliente en dos filas con direcciones distintas, $where: el aviso no pide excluir y quedan las dos; deshacer lo retira', async ({ sheets: count, type, mail }) => {
    const a = await createStore('A');
    const who = [type, nit(), 'Sara', 'Ruiz', mail ? `dos-${uid()}@harness.test` : ''];
    const [one, two] = [[...who, 'Calle 1 # 2-3', 'Bogotá'], [...who, 'Carrera 9 # 8-7', 'Cali']];
    const sheets = await previewSheets(a, 'customers', count === 1 ? [{ fields: PLACE, rows: [one, two] }] : [{ fields: PLACE, rows: [one] }, { fields: PLACE, rows: [two] }]);
    for (const p of sheets) expect(await repeatedCard(p)).toBeNull();
    const rows = (await Promise.all(sheets.map((p) => rowsOf(a, p)))).flat();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect([row.action, codes(row)]).toEqual(['create', [REPEATED]]);
      expect(messageOf(row, REPEATED)).toContain('se agregará como otra dirección');
      expect(messageOf(row, REPEATED)).not.toContain('excluye');
    }
    const { counters, items } = await load(a, sheets[0]);
    expect(counters).toMatchObject({ created: 1, updated: 1, errors: 0 });
    const ids = [...new Set(items.map((i) => i.entity_id as number))];
    expect(ids).toHaveLength(1);
    expect((await photo('users', ids))[0].addresses.map((x: any) => x.city).sort()).toEqual(['Bogotá', 'Cali']);
    expect(await undo(a, sheets[0])).toBe('reverted');
    expect((await photo('users', ids))[0].state).toBe('archived');
  });

  it('el mismo cliente en dos filas iguales: el aviso de siempre', async () => {
    const a = await createStore('A');
    const same = ['', nit(), 'Sara', 'Ruiz', '', 'Calle 1 # 2-3', 'Bogotá'];
    const [one, two] = await previewSheets(a, 'customers', [{ fields: PLACE, rows: [same] }, { fields: PLACE, rows: [same] }]);
    for (const row of [...(await rowsOf(a, one)), ...(await rowsOf(a, two))]) expect(messageOf(row, REPEATED)).toContain('excluye una de las dos');

    const b = await createStore('B');
    const p = await preview(b, 'customers', PLACE, [same, same]);
    expect((await rowsOf(b, p)).map((r) => [r.action, codes(r).includes('duplicate_in_file')])).toEqual([['error', true], ['error', true]]);
  });

  it('tres filas A, B y A: la tarjeta deja una sola A y quedan las dos direcciones, sin tocarla', async () => {
    const a = await createStore('A');
    const who = ['CC', nit(), 'Sara', 'Ruiz', ''];
    const [north, south] = [[...who, 'Calle 1 # 2-3', 'Bogotá'], [...who, 'Carrera 9 # 8-7', 'Cali']];
    const p = await preview(a, 'customers', PLACE, [north, south, north]);
    expect(await verdicts(a, p)).toEqual([['skip', [LEFT_OUT]], ['create', [REPEATED]], ['create', [REPEATED]]]);
    // The row that stays is not a repeated one.
    expect((await repeatedCard(p)).suggested.details).toEqual({ keys: 1, rows: 2 });
    await answerRepeated(a, p, 'keep_first');
    expect(await verdicts(a, p)).toEqual([['create', [REPEATED]], ['create', [REPEATED]], ['skip', [LEFT_OUT]]]);
    await answerRepeated(a, p, 'review');
    expect((await verdicts(a, p)).map(([action]) => action)).toEqual(['error', 'create', 'error']);
    // «Repetidos en el archivo» shows the rows the card counts, also after editing one of them (u5-31).
    const shown = async () => (await inStore(a, async () => view.rowsPage((await runOf(p)) as any, p.table_id, { repeated: true }))).rows.map((r) => r.row_number);
    const [first, , third] = (await rowsOf(a, p)).map((r) => r.row_number);
    expect(await shown()).toEqual([first, third]);
    await edit(a, p, 2, { first_name: 'Sarah' });
    expect((await repeatedCard(p)).suggested.details).toEqual({ keys: 1, rows: 2 });
    expect(await shown()).toEqual([first, third]);
    await answerRepeated(a, p, 'keep_last');
    const { counters, items } = await load(a, p);
    expect(counters).toMatchObject({ created: 1, updated: 1, errors: 0 });
    expect(await citiesOf(items[0].entity_id)).toEqual(['Bogotá', 'Cali']);
  });

  it.each([
    { how: 'la misma dirección', cells: ['calle 1 # 2-3', 'BOGOTA'] },
    { how: 'sin dirección en la primera', cells: ['', ''] },
    { how: 'solo la ciudad en la primera', cells: ['', 'Cali'] },
  ])('el mismo cliente en dos filas de una hoja, $how: la tarjeta de siempre se queda con la última, sin error', async ({ cells }) => {
    const a = await createStore('A');
    const who = ['CC', nit(), 'Sara', 'Ruiz', ''];
    const p = await preview(a, 'customers', PLACE, [[...who, ...cells], [...who, 'Calle 1 # 2-3', 'Bogotá']]);
    expect(await verdicts(a, p)).toEqual([['skip', [LEFT_OUT]], ['create', []]]);
    expect(await repeatedCard(p)).toMatchObject({ status: 'resolved', chosen: { value: 'keep_last' }, suggested: { details: { keys: 1, rows: 2 } } });
    const { counters, items } = await load(a, p);
    expect(counters).toMatchObject({ created: 1, errors: 0 });
    expect(await citiesOf(items[0].entity_id)).toEqual(['Bogotá']);
  });

  it('al editar una celda las filas quedan igual que al validar la tabla entera', async () => {
    const a = await createStore('A');
    const who = ['CC', nit(), 'Sara', 'Ruiz', ''];
    const p = await preview(a, 'customers', PLACE, [[...who, 'Calle 1', 'Bogotá'], [...who, 'Calle 1', 'Bogotá'], [...who, 'Carrera 9', 'Cali']]);
    const same = async () => {
      const edited = await verdicts(a, p);
      await inStore(a, async () => validation.revalidateTable((await runOf(p)) as any, p.table_id));
      expect(await verdicts(a, p)).toEqual(edited);
      return edited.map(([action]) => action);
    };
    expect(await same()).toEqual(['skip', 'create', 'create']);
    await edit(a, p, 0, { city: 'Pasto' });
    expect(await same()).toEqual(['create', 'create', 'create']);
    expect(await repeatedCard(p)).toBeNull();
    await edit(a, p, 2, { address_line_1: 'Calle 1', city: 'Pasto' });
    expect(await same()).toEqual(['skip', 'create', 'create']);
    // The last one brings no address now: the ones that do stay (u5-24).
    await edit(a, p, 2, { address_line_1: '' });
    expect(await same()).toEqual(['create', 'create', 'skip']);
  });

  it.each([
    { how: 'A, B y sin dirección', order: ['A', 'B', ''], stay: ['create', 'create', 'skip'] },
    { how: 'A, sin dirección y B', order: ['A', '', 'B'], stay: ['create', 'skip', 'create'] },
    { how: 'sin dirección, A y B', order: ['', 'A', 'B'], stay: ['skip', 'create', 'create'] },
    { how: 'A, A y sin dirección', order: ['A', 'A', ''], stay: ['skip', 'create', 'skip'] },
  ])('u5-24 · tres filas del mismo cliente, $how: ninguna dirección se pierde sin que nadie lo elija', async ({ order, stay }) => {
    const a = await createStore('A');
    const who = ['CC', nit(), 'Sara', 'Ruiz', ''];
    const places: Record<string, Cells> = { A: ['Calle 1 # 2-3', 'Bogotá'], B: ['Carrera 9 # 8-7', 'Cali'], '': ['', ''] };
    const p = await preview(a, 'customers', PLACE, order.map((place) => [...who, ...places[place]]));
    expect((await verdicts(a, p)).map(([action]) => action)).toEqual(stay);
    const kept = stay.filter((action) => action === 'create').length;
    expect((await repeatedCard(p)).suggested.details).toEqual({ keys: 1, rows: 4 - kept });
    const { counters, items } = await load(a, p);
    expect(counters).toMatchObject({ created: 1, updated: kept - 1, errors: 0 });
    expect(await citiesOf(items[0].entity_id)).toEqual([...new Set(order.filter(Boolean))].map((place) => places[place][1]));
  });

  it('u5-24 · dos clientes reconocidos por su correo con el mismo documento y «Actualizar»: la que queda por fuera dice que se repite, en Revisar y en el resultado', async () => {
    const a = await createStore('A');
    const people = [await customer(a), await customer(a)];
    const shared = nit();
    const p = await preview(a, 'customers', ['document_type', 'document_number', 'first_name', 'last_name', 'email'],
      people.map((one, i) => ['CC', shared, `Nuevo ${i}`, one.last_name, one.email]));
    // Left as they are, they only say they exist.
    expect((await rowsOf(a, p)).flatMap(codes)).not.toContain(LEFT_OUT);
    await chooseAll(a, p, 'update');
    const rows = await rowsOf(a, p);
    expect(rows.map((row) => row.action)).toEqual(['skip', 'update']);
    expect(codes(rows[0])).toEqual(['already_exists', LEFT_OUT]);
    expect(messageOf(rows[0], LEFT_OUT)).toContain('se repite en el archivo');
    expect(rows[0].match).toMatchObject({ by: 'email', existing_id: people[0].id });
    await inStore(a, async () => validation.revalidateTable((await runOf(p)) as any, p.table_id));
    expect(codes((await rowsOf(a, p))[0])).toEqual(['already_exists', LEFT_OUT]);
    expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
    const outcomes = await db().import_row_outcomes.findMany({ where: { run_id: p.run.id }, orderBy: { row_number: 'asc' } });
    expect(outcomes.map((o: any) => [o.outcome, o.failure_code])).toEqual([['existing', LEFT_OUT], ['updated', null]]);
  });

  it('la segunda fila trae otro nombre, correo o teléfono: el aviso dice que no se usan, y no se usan', async () => {
    const a = await createStore('A');
    const document = nit();
    const [mail, other] = [`uno-${uid()}@harness.test`, `otro-${uid()}@harness.test`];
    const fields = [...PLACE, 'phone'];
    const p = await preview(a, 'customers', fields, [
      ['CC', document, 'Sara', 'Ruiz', mail, 'Calle 1', 'Bogotá', '3001112233'],
      ['CC', document, 'Sara', 'Ruiz', mail, 'Calle 2', 'Cali', '+57 300 111 2233'],
      ['CC', document, 'Sarita', 'Ruiz', other, 'Calle 3', 'Pasto', '3009998877'],
    ]);
    const said = (await rowsOf(a, p)).map((row) => messageOf(row, REPEATED));
    expect(said[0]).not.toContain('no se usa');
    expect(said[1]).not.toContain('no se usa');
    expect(said[2]).toContain('El nombre, el correo y el teléfono de esta fila no se usan: el cliente queda con los datos de la primera.');
    const { counters, items } = await load(a, p);
    expect(counters).toMatchObject({ created: 1, updated: 2, errors: 0 });
    const [saved] = await photo('users', [items[0].entity_id]);
    expect([saved.first_name, saved.email, saved.phone, saved.addresses.length]).toEqual(['Sara', mail, '3001112233', 3]);

    const luis = nit();
    const q = await preview(a, 'customers', fields, [
      ['CC', luis, 'Luis', 'Paz', '', 'Calle 1', 'Bogotá', '3001112233'],
      ['CC', luis, 'Luis', 'Paz', '', 'Calle 2', 'Cali', '3005550000'],
    ]);
    expect(messageOf((await rowsOf(a, q))[0], REPEATED)).toContain('El teléfono de la fila 3 no se usa:');
  });

  describe('un cliente en dos filas y la carga cortada después de la primera (u5-32)', () => {
    const CELLS = ['document_type', 'document_number', 'first_name', 'last_name', 'phone', 'address_line_1', 'city'];
    const rowsFor = (document: string) => [['CC', document, 'Sara', 'Ruiz', '3001112233', 'Calle 1 # 2-3', 'Bogotá'], ['CC', document, 'Sara', 'Ruiz', '3001112233', 'Carrera 9 # 8-7', 'Cali']];
    /** The writer saves the first row and the process ends: nothing of the page says so. */
    const cutAfterFirst = async (store: SpecStore, p: Preview) => {
      const handler = registry.get('customers') as any;
      const real = handler.applyPage.bind(handler);
      const spy = jest.spyOn(handler, 'applyPage').mockImplementation(async (rows: any, ctx: any) => {
        await real(rows.slice(0, 1), ctx);
        throw new Error('worker killed');
      });
      expect((await load(store, p)).outcome).toBe('partial');
      spy.mockRestore();
    };
    /** Its addresses stay with it in the archive; `loose` = the ones nobody has. */
    const undone = async (store: SpecStore, p: Preview, id: number) => {
      expect(await undo(store, p)).toBe('reverted');
      const [saved] = await photo('users', [id]);
      return { state: saved.state, addresses: saved.addresses.length, loose: await db().addresses.count({ where: { store_id: store.store_id, user_id: null } }) };
    };
    /** «Crear y actualizar» keeps one row per customer in a sheet: there, the second one comes in another sheet. */
    const sheetsFor = (store: SpecStore, document: string, movement: 'create' | 'upsert') => {
      const rows = rowsFor(document);
      return previewSheets(store, 'customers', movement === 'create' ? [{ fields: CELLS, rows }] : rows.map((row) => ({ fields: CELLS, rows: [row] })), movement);
    };

    it.each([
      ['create', 'sin corte', false, true], ['create', 'con «Continuar»', true, true], ['create', 'sin «Continuar»', true, false],
      ['upsert', 'sin corte', false, true], ['upsert', 'con «Continuar»', true, true], ['upsert', 'sin «Continuar»', true, false],
    ] as const)('nuevo, hoja «%s», %s: un solo ítem «created», y deshacer lo archiva sin direcciones sueltas', async (movement, _how, cut, finish) => {
      const a = await createStore('A');
      const document = nit();
      const [p] = await sheetsFor(a, document, movement);
      if (cut) await cutAfterFirst(a, p);
      if (finish) {
        const { outcome, items, counters } = await load(a, p);
        expect(outcome).toBe('completed');
        expect(items.map((i) => [i.entity, i.action, i.before])).toEqual([['customers', 'created', null]]);
        expect(counters).toMatchObject({ created: 1, updated: 1, errors: 0 });
      }
      const { id } = await db().users.findFirstOrThrow({ where: { organization_id: a.organization_id, document_number: document } });
      expect((await citiesOf(id)).length).toBe(finish ? 2 : 1);
      expect(await undone(a, p, id)).toEqual({ state: 'archived', addresses: finish ? 2 : 1, loose: 0 });
    });

    it('uno que ya existía, con el mismo corte: sigue «updated» y deshacer lo deja como estaba, activo', async () => {
      const a = await createStore('A');
      const document = nit();
      const old = await customer(a, { document_type: 'CC', document_number: document, first_name: 'Sara', last_name: 'Ruiz', phone: '3001112233' });
      const before = await photo('users', [old.id]);
      const [p] = await sheetsFor(a, document, 'upsert');
      await cutAfterFirst(a, p);
      const { items } = await load(a, p);
      expect(items.map((i) => [i.entity_id, i.action])).toEqual([[old.id, 'updated']]);
      expect(await citiesOf(old.id)).toEqual(['Bogotá', 'Cali']);
      expect(await undo(a, p)).toBe('reverted');
      expect(await photo('users', [old.id])).toEqual(before);
    });
  });

  it('un cliente que ya existe en dos filas con dos direcciones: sigue la tarjeta de siempre y «Actualizar» no da error', async () => {
    const a = await createStore('A');
    const old = await customer(a, { document_type: 'CC', document_number: nit() });
    const who = ['CC', old.document_number, 'Nombre', old.last_name, ''];
    const p = await preview(a, 'customers', PLACE, [[...who, 'Calle 1', 'Bogotá'], [...who, 'Calle 2', 'Cali']]);
    expect((await repeatedCard(p)).suggested.details).toEqual({ keys: 1, rows: 2 });
    await chooseAll(a, p, 'update');
    expect((await verdicts(a, p)).map(([action]) => action)).toEqual(['skip', 'update']);
    // Before loading, both rows say which address is not saved (u3-22).
    const [left, kept] = await rowsOf(a, p);
    expect(messageOf(left, REPEATED)).toBe('La dirección de esta fila, «Calle 1, Bogotá», no se guarda: del cliente que ya tienes solo se usa la fila 3. Si la necesitas, agrégala en su ficha.');
    expect(messageOf(kept, REPEATED)).toBe('La fila 2 trae otra dirección de este cliente, «Calle 1, Bogotá», que no se guarda: solo se usa esta fila. Si la necesitas, agrégala en su ficha.');
    expect((await load(a, p)).counters).toMatchObject({ updated: 1, errors: 0 });
    expect(await citiesOf(old.id)).toEqual(['Cali']);
  });

  it('un documento repetido y una dirección que no se guarda en la misma hoja: ninguna fila pierde su aviso (u5-30)', async () => {
    const a = await createStore('A');
    const old = await customer(a, { document_type: 'CC', document_number: nit() });
    const [who, document] = [['CC', old.document_number, 'Nombre', old.last_name, ''], nit()];
    const p = await preview(a, 'customers', PLACE, [
      [...who, 'Calle 1', 'Bogotá'], [...who, 'Calle 2', 'Cali'],
      ['CC', document, 'Sara', 'Ruiz', '', 'Calle 3', 'Pasto'], ['CC', document, 'Sara', 'Ruiz', '', 'Calle 4', 'Neiva'],
    ]);
    await chooseAll(a, p, 'update');
    const rows = await rowsOf(a, p);
    // The row left out says both things: it is repeated, and its address is not saved.
    expect(codes(rows[0])).toEqual(expect.arrayContaining(['duplicate_in_file', REPEATED]));
    expect(rows.map((row) => messageOf(row, REPEATED))).toEqual([
      expect.stringContaining('no se guarda'), expect.stringContaining('no se guarda'),
      expect.stringContaining('trae el mismo documento'), expect.stringContaining('trae el mismo documento'),
    ]);
  });

  it('la dirección que se queda fuera ya la tiene el cliente, o es la misma, o la fila se deja como está: nada que avisar', async () => {
    const a = await createStore('A');
    const old = await customer(a, { document_type: 'CC', document_number: nit() });
    await saveAddress(a, { user_id: old.id, type: 'shipping', is_primary: true });
    const who = ['CC', old.document_number, 'Nombre', old.last_name, ''];
    const known = await preview(a, 'customers', PLACE, [[...who, 'Calle 1 # 2-3', 'Cali'], [...who, 'Calle 2', 'Pasto']]);
    expect((await rowsOf(a, known)).map((row) => messageOf(row, REPEATED))).toEqual([undefined, undefined]);
    await chooseAll(a, known, 'update');
    expect((await rowsOf(a, known)).map((row) => messageOf(row, REPEATED))).toEqual([undefined, undefined]);
    const same = await preview(a, 'customers', PLACE, [[...who, 'Calle 2', 'Pasto'], [...who, 'CALLE 2', 'Pasto']]);
    await chooseAll(a, same, 'update');
    expect((await rowsOf(a, same)).map((row) => messageOf(row, REPEATED))).toEqual([undefined, undefined]);
  });

  it.each([
    { target: 'customers' as const, fields: ['first_name', 'last_name', 'city'], cells: ['Ana', 'Ruiz', 'Cali'], says: 'La ciudad no se guardó: falta la dirección' },
    { target: 'suppliers' as const, fields: ['name', 'tax_id', 'state_province'], cells: ['Uno', nit(), 'Valle'], says: 'El departamento no se guardó: faltan la dirección y la ciudad' },
    { target: 'suppliers' as const, fields: ['name', 'tax_id', 'postal_code'], cells: ['Uno', nit(), '760001'], says: 'El código postal no se guardó: faltan la dirección y la ciudad' },
  ])('$target con solo $fields.2 de la dirección: entra sin dirección y dice qué no se guardó', async ({ target, fields, cells, says }) => {
    const a = await createStore('A');
    const p = await preview(a, target, fields, [cells]);
    const [row] = await rowsOf(a, p);
    expect([row.action, messageOf(row, 'incomplete_address')]).toEqual(['create', says]);
    expect((await load(a, p)).counters).toMatchObject({ created: 1, errors: 0 });
    expect(await addressesOf(a)).toBe(0);
  });

  it('«Actualizar» con solo la ciudad o el departamento: avisa lo que no se guardó, y calla lo que ya está guardado', async () => {
    const a = await createStore('A');
    const people = [await customer(a, { document_type: 'CC', document_number: nit() }), await customer(a, { document_type: 'CC', document_number: nit() })];
    for (const { id } of people) await saveAddress(a, { user_id: id, type: 'shipping', is_primary: true });
    const p = await preview(a, 'customers', ['document_type', 'document_number', 'first_name', 'last_name', 'city'], [
      ['CC', people[0].document_number, 'Uno', people[0].last_name, 'Pasto'],
      ['CC', people[1].document_number, 'Dos', people[1].last_name, 'CALI'],
    ]);
    await chooseAll(a, p, 'update');
    expect((await rowsOf(a, p)).map((row) => messageOf(row, 'incomplete_address'))).toEqual(['La ciudad no se guardó: falta la dirección. La que ya tiene queda como está.', undefined]);
    expect((await load(a, p)).counters).toMatchObject({ updated: 2, errors: 0 });
    for (const { id } of people) expect(await citiesOf(id)).toEqual(['Cali']);

    const old = await supplier(a);
    const q = await preview(a, 'suppliers', ['code', 'name', 'state_province'], [[old.code, 'Nuevo', 'Valle']]);
    await chooseAll(a, q, 'update');
    expect((await rowsOf(a, q)).map((row) => [row.action, messageOf(row, 'incomplete_address')])).toEqual([['update', 'El departamento no se guardó: faltan la dirección y la ciudad']]);
  });

  it('dos direcciones no tapan un correo que se repite en otra persona', async () => {
    const a = await createStore('A');
    const [document, email] = [nit(), `tres-${uid()}@harness.test`];
    const p = await preview(a, 'customers', PLACE, [
      ['CC', document, 'Sara', 'Ruiz', email, 'Calle 1', 'Bogotá'],
      ['', document, 'Sara', 'Ruiz', '', 'Carrera 9', 'Cali'],
      ['CC', nit(), 'Otra', 'Persona', email, 'Calle 7', 'Pasto'],
    ]);
    expect((await rowsOf(a, p)).map((r) => [r.action, codes(r).includes('duplicate_in_file')])).toEqual([['error', true], ['create', false], ['error', true]]);
  });

  // ─── u5-23 · archivados por un deshacer (3b m7 de u6-17) ────────────────

  it.each([
    { target: 'customers' as const, table: 'users' as const, fields: ['document_type', 'document_number', 'first_name', 'last_name'], cells: (key: string, name: string) => ['CC', key, name, 'Ruiz'], name: 'first_name' },
    { target: 'suppliers' as const, table: 'suppliers' as const, fields: ['code', 'name'], cells: (key: string, name: string) => [key, name], name: 'name' },
  ])('$target: uno que archivó un deshacer, «Actualizar» en otra importación lo reactiva sin duplicarlo', async ({ target, table, fields, cells, name }) => {
    const a = await createStore('A');
    const key = nit();
    const first = await preview(a, target, fields, [cells(key, 'Antes')]);
    const [{ entity_id }] = (await load(a, first)).items;
    expect(await undo(a, first)).toBe('reverted');
    expect((await photo(table, [entity_id]))[0].state).toBe('archived');
    const count = await db()[table].count({ where: { organization_id: a.organization_id } });

    const p = await preview(a, target, fields, [cells(key, 'Ahora')]);
    await chooseAll(a, p, 'update');
    const [row] = await rowsOf(a, p);
    expect(row.action).toBe('update');
    expect(Object.values(changed(row))).toContainEqual(['Archivado', 'Activo']);
    expect((await load(a, p)).counters).toMatchObject({ updated: 1, created: 0, errors: 0 });
    expect((await photo(table, [entity_id]))[0]).toMatchObject({ state: 'active', [name]: 'Ahora' });
    expect(await db()[table].count({ where: { organization_id: a.organization_id } })).toBe(count);
  });

  // ─── u5-23 · un NIT que queda en dos proveedores (3a m1 de u6-17) ───────

  const NIT_REPEATED = 'tax_id_repeated_in_file';
  it('dos proveedores que ya existen con el mismo NIT nuevo: las dos filas avisan antes de cargar, y al dejar una el aviso se va', async () => {
    const a = await createStore('A');
    const [one, two] = [await supplier(a), await supplier(a)];
    const shared = nit();
    const p = await preview(a, 'suppliers', ['code', 'name', 'tax_id'], [[one.code, one.name, shared], [two.code, two.name, shared]]);
    expect((await rowsOf(a, p)).flatMap(codes)).not.toContain(NIT_REPEATED);
    await chooseAll(a, p, 'update');
    const rows = await rowsOf(a, p);
    expect(rows.map((r) => [r.action, messageOf(r, NIT_REPEATED)])).toEqual([
      ['update', expect.stringContaining('La fila 3 deja el mismo NIT en otro proveedor')],
      ['update', expect.stringContaining('La fila 2 deja el mismo NIT en otro proveedor')],
    ]);
    await choose(a, p, 1, 'keep');
    expect((await rowsOf(a, p)).flatMap(codes)).not.toContain(NIT_REPEATED);
    await choose(a, p, 1, 'replace');
    // It is a notice: what is allowed today still loads.
    expect((await load(a, p)).counters).toMatchObject({ updated: 2, errors: 0 });
    expect((await photo('suppliers', [one.id, two.id])).map((s) => s.tax_id)).toEqual([shared, shared]);
  });

  it('un proveedor nuevo y uno que se actualiza con el mismo NIT también avisan los dos', async () => {
    const a = await createStore('A');
    const old = await supplier(a);
    const shared = nit();
    const p = await preview(a, 'suppliers', ['code', 'name', 'tax_id'], [[old.code, old.name, shared], [`N-${uid()}`, 'Nuevo', shared]]);
    await choose(a, p, 0, 'update');
    expect((await rowsOf(a, p)).map((r) => [r.action, codes(r).includes(NIT_REPEATED)])).toEqual([['update', true], ['create', true]]);
  });

  it('un NIT que otro proveedor tomó después de la vista previa: la fila se carga y lo dice; el de otra organización no cuenta', async () => {
    const [a, b] = [await createStore('A'), await createStore('B')];
    const [one, two] = [await supplier(a), await supplier(a)];
    const [taken, elsewhere] = [nit(), nit()];
    const p = await preview(a, 'suppliers', ['code', 'name', 'tax_id'], [[one.code, one.name, taken], [two.code, two.name, elsewhere]]);
    await chooseAll(a, p, 'update');
    expect((await rowsOf(a, p)).flatMap(codes)).not.toContain('tax_id_other_supplier');
    const owner = await supplier(a, { tax_id: taken });
    await supplier(b, { tax_id: elsewhere });
    expect((await load(a, p)).counters).toMatchObject({ updated: 2, errors: 0 });
    expect((await stagedCodes(p)).map((found) => found.includes('tax_id_other_supplier'))).toEqual([true, false]);
    expect(messageOf((await rowsOf(a, p))[0], 'tax_id_other_supplier')).toContain(owner.name);
    expect(await noticedIn(p)).toBe(1);
    expect((await photo('suppliers', [one.id]))[0].tax_id).toBe(taken);
  });

  it('u6-18 · los totales de Revisar cuentan cada opción y la carga da lo mismo: crear 51, actualizar 28, dejar 1', async () => {
    const a = await createStore('A');
    const name = `Pan ${uid()}`;
    const known: Awaited<ReturnType<typeof product>>[] = [];
    for (let i = 0; i < 29; i += 1) known.push(await product(a));
    await product(a, { name });
    const p = await preview(a, 'products', ['sku', 'name', 'base_price'], [
      ...known.map((k): Cells => [k.sku, k.name, 2_000]),
      ['', name, 3_000],
      ...Array.from({ length: 50 }, (_, i): Cells => [`N-${uid()}`, `Nuevo ${uid()}`, 2_000 + i]),
    ]);
    const totals = async () => {
      const { tables } = await inStore(a, async () => view.view(await runOf(p)));
      const { counts, existing } = tables[0] as any;
      return { create: counts.create, update: counts.update, skip: counts.skip, error: counts.error, existing };
    };
    const none = { update: 0, replace: 0, create_separate: 0, keep: 0 };
    const other_store = none;

    expect(await chooseAll(a, p, 'update', 'existing')).toMatchObject({ updated: 29, left: 0 });
    expect(await totals()).toEqual({
      create: 50, update: 29, skip: 1, error: 0,
      existing: { existing: 29, possible: 1, other_store: 0, choices: { existing: { ...none, update: 29 }, possible: { ...none, keep: 1 }, other_store } },
    });
    await choose(a, p, 1, 'replace');
    await choose(a, p, 0, 'create_separate');
    expect((await totals()).existing.choices.existing).toEqual({ update: 27, replace: 1, create_separate: 1, keep: 0 });
    await choose(a, p, 1, 'update');
    await edit(a, p, 0, { sku: `AP-${uid()}` });
    expect(await totals()).toEqual({
      create: 51, update: 28, skip: 1, error: 0,
      existing: { existing: 28, possible: 1, other_store: 0, choices: { existing: { ...none, update: 28 }, possible: { ...none, keep: 1 }, other_store } },
    });
    expect((await load(a, p)).counters).toMatchObject({ created: 51, updated: 28, errors: 0 });
  });
});
