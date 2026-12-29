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
import { ProductsService } from '../../products/products.service';
import { FakeRedis, FixedPermissions, ManualSignals } from '../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../apply/import-apply-lock.service';
import { bulkImportApp } from '../apply/import-apply.module.fakes-spec';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from '../apply/import-apply.providers';
import { ImportApplyRepository } from '../apply/import-apply.repository';
import { ImportApplyRunner } from '../apply/import-apply.runner';
import type { ImportTargetKey } from '../contracts/imports-contract';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { PrismaImportRevertInterruptedPages } from '../revert/import-revert-interrupted';
import { ImportRevertRunner } from '../revert/import-revert.runner';
import { ImportRevertEngine, ImportRevertQueuePort, ImportRevertService, PrismaImportRevertStore, PrismaImportRevertTransactions, type ImportRevertJobData } from '../revert/import-revert.service';
import { ImportRunViewService, type StagingRowView } from '../staging/import-run-view.service';
import { ImportStagingService } from '../staging/import-staging.service';
import { ImportStagingValidationService } from '../staging/import-staging-validation.service';

/**
 * u5-55 · cantidad inicial de los productos que se venden por peso
 * (odd/tasks/importador-universal.md §18.4.2; R1, R5; S1).
 *
 * Como dueño de una quesería, quiero subir mi lista con «12,375 kg» de queso y
 * que quede igual que si lo hubiera creado a mano por kilo, para venderlo por
 * peso el mismo día sin sacar cuentas.
 *
 * Pasos en pantalla: Importar → subir la lista → Revisar pregunta «¿Se vende
 * por peso?» y muestra 12,375 kg → 12.375 g → «Sí» → Importar → en Productos
 * el queso vale $32.000 por kg y tiene 12.375 g de inventario.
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
  /** «_name»: a column of no field. */
  fields: string[];
  headers?: string[];
  rows: Cells[];
}

const JOB = 'import-apply-u555';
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

describeDestructiveE2E('u5-55 · productos que se venden por peso (Postgres)', () => {
  jest.setTimeout(120_000);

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
  let products: ProductsService;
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
    for (const [index, { fields, headers, rows }] of sheets.entries()) {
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
          column_map: fields.map((field, column_index) => ({ column_index, header: headers?.[column_index] ?? field, field: field.startsWith('_') ? null : field, ...(field === 'stock_quantity' ? { movement: 'initial_stock' } : {}) })),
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
  const preview = async (store: SpecStore, target: ImportTargetKey, fields: string[], rows: Cells[], headers?: string[]): Promise<Preview> =>
    (await previewSheets(store, target, [{ fields, headers, rows }]))[0];

  const runOf = (p: Preview) => db().import_runs.findUniqueOrThrow({ where: { id: p.run.id } });
  const rowsOf = async (store: SpecStore, p: Preview): Promise<StagingRowView[]> =>
    inStore(store, async () => (await view.rowsPage(await runOf(p), p.table_id, { limit: 100 } as any)).rows);
  const edit = async (store: SpecStore, p: Preview, row: number, cells: Record<string, string | null>) => {
    const { revision } = await runOf(p);
    const { column_map } = await db().import_tables.findUniqueOrThrow({ where: { id: p.table_id } });
    const byColumn = Object.fromEntries(Object.entries(cells).map(([field, value]) => [String(column_map.findIndex((c: any) => c.field === field)), value]));
    return (await inStore(store, () => staging.editRow(p.run.public_id, p.table_id, p.refs[row], { revision, cells: byColumn }))).row as StagingRowView;
  };
  const codes = (row: StagingRowView) => row.issues.map((i) => i.code);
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

  const stockOf = async (product_id: number, product_variant_id: number | null = null): Promise<number> =>
    (await db().stock_levels.findMany({ where: { product_id, product_variant_id } })).reduce((sum: number, l: any) => sum + Number(l.quantity_on_hand), 0);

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
    products = app.get(ProductsService, { strict: false });
    for (const sql of INDEXES) await db().$executeRawUnsafe(sql);
    // The catalogue of units lives in the migrations.
    const units = [['g', 'Gramo', 'mass', 1], ['kg', 'Kilogramo', 'mass', 1000], ['lb', 'Libra', 'mass', 500], ['ml', 'Mililitro', 'volume', 1], ['L', 'Litro', 'volume', 1000], ['mm', 'Milímetro', 'length', 1], ['m', 'Metro', 'length', 1000]];
    for (const [code, name, dimension, factor_to_base] of units) {
      await db().units_of_measure.upsert({ where: { code }, create: { code, name, dimension, factor_to_base, is_base: factor_to_base === 1 }, update: {} });
    }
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


  const PRODUCT = ['name', 'sku', 'base_price', 'cost_price', 'stock_quantity', '_unit'];
  const HEADERS = ['Producto', 'SKU', 'Precio', 'Costo', 'Cantidad', 'Unidad'];
  const cardOf = async (p: Preview): Promise<any> =>
    (await db().import_decisions.findMany({ where: { run_id: p.run.id, kind: 'format', status: { not: 'obsolete' } } })).find((d: any) => d.suggested?.column === 'measure');
  const answer = async (store: SpecStore, p: Preview, value: string) => {
    const [{ revision }, card] = [await runOf(p), await cardOf(p)];
    await inStore(store, () => staging.decide(p.run.public_id, card.id, { revision, value }));
  };
  /** What the person sees of a product, and what the sale and the inventory read of it. */
  const seen = async (store: SpecStore, sku: string) => {
    const p = await db().products.findFirstOrThrow({ where: { store_id: store.store_id, sku }, include: { product_sale_uoms: { include: { uom: true } }, stock_levels: true } });
    const units = new Map((await db().units_of_measure.findMany()).map((u: any) => [u.id, u.code]));
    const stock = p.stock_levels.reduce((sum: number, l: any) => sum + Number(l.quantity_on_hand), 0);
    return {
      pricing_type: p.pricing_type, stock_unit: units.get(p.stock_uom_id) ?? null, purchase_unit: units.get(p.purchase_uom_id) ?? null,
      factor: p.purchase_to_stock_factor === null ? null : Number(p.purchase_to_stock_factor), scale: p.price_unit_quantity,
      sale_units: p.product_sale_uoms.map((s: any) => [s.uom.code, s.is_principal]),
      price: Number(p.base_price), cost: Number(p.cost_price), track: p.track_inventory, total: p.stock_quantity, stock, value: stock * Number(p.cost_price),
    };
  };
  /** The product editor with «se vende por kg» (`sale-unit-form.util.ts::toPayload`, `costPerStockUnit`). */
  async function byHand(store: SpecStore, sku: string): Promise<void> {
    const id = async (code: string) => (await db().units_of_measure.findUniqueOrThrow({ where: { code } })).id;
    const [kg, g] = [await id('kg'), await id('g')];
    await inStore(store, () =>
      products.create({
        name: `A mano ${sku}`, sku, base_price: 32_000, cost_price: 21, pricing_type: 'weight', stock_uom_id: g, purchase_uom_id: kg,
        price_unit_quantity: 1_000, sale_uoms: [{ uom_id: kg, is_principal: true }], track_inventory: true, stock_quantity: 12_375, state: 'active', product_type: 'physical',
      } as any),
    );
  }

  it.each([
    ['coma', '12,375'],
    ['punto', '12.3750'],
    ['la unidad en la celda', '12,375 kg'],
  ])('12,375 kg (%s) queda igual que el producto creado a mano, con su asiento, y se deshace', async (_name, quantity) => {
    const a = await createStore('A');
    const [sku, hand] = [`Q-${uid()}`, `M-${uid()}`];
    const p = await preview(a, 'products', PRODUCT, [['Queso costeño', sku, 32_000, 21_000, quantity, 'kg'], ['Gaseosa', `G-${uid()}`, 3_000, 2_000, 24, 'und']], HEADERS);
    const card = await cardOf(p);
    expect(card).toMatchObject({ impact: 'high', status: 'open' });
    expect(card.suggested.details.examples).toEqual([
      { name: 'Queso costeño', quantity: 12.375, unit: 'kg', stock_quantity: 12_375, stock_unit: 'g', price: 32_000, price_unit: 'kg', cost: 21_000, stock_cost: 21, stock_value: 259_875, exact: true },
    ]);
    expect(codes((await rowsOf(a, p))[0])).toContain('measure_pending');

    await answer(a, p, card.options[0].value);
    const [cheese, soda] = await rowsOf(a, p);
    expect([cheese.status, codes(cheese)]).toEqual(['warning', ['sold_by_measure']]);
    expect(codes(soda)).toEqual([]);

    expect((await load(a, p)).counters).toMatchObject({ created: 2, errors: 0 });
    await byHand(a, hand);
    const imported = await seen(a, sku);
    expect(imported).toEqual(await seen(a, hand));
    expect(imported).toMatchObject({ pricing_type: 'weight', stock_unit: 'g', scale: 1_000, sale_units: [['kg', true]], price: 32_000, cost: 21, stock: 12_375, value: 259_875 });
    const entries = await entriesOf(a, p, 2);
    const totals = entries.map((e: any) => [Number(e.total_debit), Number(e.total_credit)]).sort((x, y) => x[0] - y[0]);
    expect(totals).toEqual([[48_000, 48_000], [259_875, 259_875]]);

    expect(await undo(a, p)).toBe('reverted');
    expect((await db().products.findFirstOrThrow({ where: { store_id: a.store_id, sku } })).state).toBe('archived');
    expect((await seen(a, sku)).stock).toBe(0);
  });

  it('por unidad sigue el error claro, y corregir la cantidad quita la pregunta', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'products', PRODUCT, [['Silla', `S-${uid()}`, 90_000, 50_000, '2,5', '']], HEADERS);
    const card = await cardOf(p);
    expect(card.options.map((o: any) => o.label)).toEqual(['Sí, en kilos', 'Sí, en libras', 'Sí, en litros', 'Sí, en metros', 'No, se venden por unidad']);
    await answer(a, p, 'unit');
    const [row] = await rowsOf(a, p);
    expect([row.status, row.issues.map((i) => i.message)]).toEqual(['error', ['El valor de «Cantidad» no es un número entero.']]);
    const fixed = await edit(a, p, 0, { stock_quantity: '2' });
    expect([fixed.status, await cardOf(p)]).toEqual(['valid', undefined]);
  });

  it('sin unidad en el archivo, la persona dice cuál: solo cambia lo que trae decimales', async () => {
    const a = await createStore('A');
    const [oil, bolt] = [`A-${uid()}`, `T-${uid()}`];
    const p = await preview(a, 'products', PRODUCT, [['Aceite a granel', oil, 9_000, 6_000, '7,5', ''], ['Tornillo', bolt, 200, 100, 30, '']], HEADERS);
    const card = await cardOf(p);
    await answer(a, p, card.options.find((o: any) => o.label === 'Sí, en litros').value);
    expect((await load(a, p)).counters).toMatchObject({ created: 2, errors: 0 });
    expect(await seen(a, oil)).toMatchObject({ pricing_type: 'unit', stock_unit: 'ml', scale: 1_000, sale_units: [['L', true]], price: 9_000, cost: 6, stock: 7_500, value: 45_000 });
    expect(await seen(a, bolt)).toMatchObject({ pricing_type: 'unit', stock_unit: null, scale: 1, sale_units: [], stock: 30, cost: 100 });
  });

  it('lo que no da exacto se dice: el costo con dos decimales y la cantidad que no llega a un gramo', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'products', PRODUCT, [['Queso', `Q-${uid()}`, 32_000, 18_505, '12,375', 'kg'], ['Azafrán', `Z-${uid()}`, 32_000, 21_000, '0,12345', 'kg']], HEADERS);
    await answer(a, p, (await cardOf(p)).options[0].value);
    const [cheese, saffron] = await rowsOf(a, p);
    expect(cheese.issues.find((i) => i.code === 'measure_cost_rounded')?.message).toBe(
      'El costo por kg no da exacto por g: se guarda 18,51. Este inventario queda en 229.061,25 y con el costo del archivo sería 228.999,38.',
    );
    expect([saffron.status, codes(saffron)]).toEqual(['error', ['measure_not_exact']]);
  });

  it('«12,375» por unidad queda con error: nunca doce mil unidades', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'products', PRODUCT, [['Queso', `Q-${uid()}`, 32_000, 21_000, '12,375', 'kg']], HEADERS);
    await answer(a, p, 'unit');
    const [row] = await rowsOf(a, p);
    expect([row.status, row.issues.map((i) => i.message)]).toEqual([
      'error',
      ['La cantidad puede ser 12,375 o 12.375. Si se vende por unidad, escríbela entera, sin punto ni coma.'],
    ]);
  });

  it.each(['und', 'caja', 'gal', 'oz'])('2,5 %s: no se pregunta por peso y la fila sigue en error', async (unit) => {
    const a = await createStore('A');
    const p = await preview(a, 'products', PRODUCT, [['Pintura', `P-${uid()}`, 90_000, 50_000, '2,5', unit]], HEADERS);
    const [row] = await rowsOf(a, p);
    expect([await cardOf(p), row.status, codes(row)]).toEqual([undefined, 'error', ['invalid_type']]);
  });

  it('kg y und con decimales: se pregunta por el kilo, y la caja sigue en error antes y después de responder', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'products', PRODUCT, [['Queso', `Q-${uid()}`, 32_000, 21_000, '7,5', 'kg'], ['Vaso', `V-${uid()}`, 900, 500, '2,5', 'und']], HEADERS);
    const look = async () => (await rowsOf(a, p)).map((r) => [r.status, codes(r)]);
    expect((await cardOf(p)).suggested.details.rows).toBe(1);
    expect(await look()).toEqual([['warning', ['measure_pending']], ['error', ['invalid_type']]]);
    await answer(a, p, (await cardOf(p)).options[0].value);
    expect(await look()).toEqual([['warning', ['sold_by_measure']], ['error', ['invalid_type']]]);
  });

  it('«2.250,5» prueba la coma: «1.500» kg son mil quinientos kilos y no se pregunta el separador', async () => {
    const a = await createStore('A');
    const [rice, cheese, sugar] = [`R-${uid()}`, `Q-${uid()}`, `S-${uid()}`];
    const p = await preview(a, 'products', PRODUCT, [['Arroz', rice, 4_000, 3_000, '1.500', 'kg'], ['Queso', cheese, 32_000, 21_000, '12,375', 'kg'], ['Azúcar', sugar, 4_000, 3_000, '2.250,5', 'kg']], HEADERS);
    const card = await cardOf(p);
    expect(card.options.map((o: any) => o.value)).toEqual(['measure:kg/', 'unit']);
    await answer(a, p, card.options[0].value);
    expect((await load(a, p)).counters).toMatchObject({ created: 3, errors: 0 });
    expect([(await seen(a, rice)).stock, (await seen(a, cheese)).stock, (await seen(a, sugar)).stock]).toEqual([1_500_000, 12_375, 2_250_500]);
  });

  it('«12,375» y «1.500» sin prueba: la persona dice cuál separa los decimales', async () => {
    const a = await createStore('A');
    const [cheese, rice] = [`Q-${uid()}`, `R-${uid()}`];
    const p = await preview(a, 'products', PRODUCT, [['Queso', cheese, 32_000, 21_000, '12,375', 'kg'], ['Arroz', rice, 4_000, 3_000, '1.500', 'kg']], HEADERS);
    const card = await cardOf(p);
    expect(card.options.map((o: any) => o.value)).toEqual(['measure:kg//comma', 'measure:kg//dot', 'unit']);
    await answer(a, p, 'measure:kg//comma');
    await load(a, p);
    expect([(await seen(a, cheese)).stock, (await seen(a, rice)).stock]).toEqual([12_375, 1_500_000]);
  });

  it('«7,5» y «7.5» se contradicen: la de tres cifras queda en error hasta que la persona la corrija', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'products', PRODUCT, [['A', `A-${uid()}`, 1, 1, '7,5', 'kg'], ['B', `B-${uid()}`, 1, 1, '7.5', 'kg'], ['Arroz', `R-${uid()}`, 4_000, 3_000, '1.500', 'kg']], HEADERS);
    const rice = async () => (await rowsOf(a, p))[2];
    expect([(await rice()).status, codes(await rice())]).toEqual(['error', ['quantity_unclear']]);
    await answer(a, p, (await cardOf(p)).options[0].value);
    expect(codes(await rice())).toEqual(['quantity_unclear']);
    const fixed = await edit(a, p, 2, { stock_quantity: '1,5000' });
    expect([fixed.status, fixed.issues.map((i) => i.message)]).toEqual(['warning', ['Se vende por kg: 1,5 kg entran como 1.500 g.']]);
  });

  describe('producto con variantes en otras filas', () => {
    const FIELDS = ['name', 'sku', 'parent_sku', 'variant_size', 'base_price', 'cost_price', 'stock_quantity', '_unit'];
    const TITLES = ['Producto', 'SKU', 'SKU padre', 'Talla', 'Precio', 'Costo', 'Cantidad', 'Unidad'];

    it('el padre no se vende por peso: conserva su costo, y el asiento es el de sus variantes', async () => {
      const a = await createStore('A');
      const [cheese, ham] = [`Q-${uid()}`, `J-${uid()}`];
      const p = await preview(a, 'products', FIELDS, [
        ['Queso', cheese, '', '', 32_000, 21_000, '', 'kg'],
        ['Queso bloque', `${cheese}-B`, cheese, 'Bloque', 30_000, '', 4, ''],
        ['Jamón', ham, '', '', 40_000, 30_000, '12,375', 'kg'],
      ], TITLES);
      await answer(a, p, (await cardOf(p)).options[0].value);
      expect((await rowsOf(a, p)).map((r) => codes(r).includes('sold_by_measure'))).toEqual([false, false, true]);
      expect((await load(a, p)).counters).toMatchObject({ errors: 0 });
      expect(await seen(a, cheese)).toMatchObject({ pricing_type: 'unit', stock_unit: null, scale: 1, cost: 21_000 });
      expect(await seen(a, ham)).toMatchObject({ pricing_type: 'weight', stock_unit: 'g', cost: 30, stock: 12_375 });
      const totals = (await entriesOf(a, p, 2)).map((e: any) => Number(e.total_debit)).sort((x, y) => x - y);
      expect(totals).toEqual([84_000, 371_250]);
    });

    it('un padre con «12,375 kg» no abre la tarjeta; sin su variante, sí', async () => {
      const a = await createStore('A');
      const cheese = `Q-${uid()}`;
      const p = await preview(a, 'products', FIELDS, [['Queso', cheese, '', '', 32_000, 21_000, '12,375', 'kg'], ['Queso bloque', `${cheese}-B`, cheese, 'Bloque', 30_000, '', 4, '']], TITLES);
      expect(await cardOf(p)).toBeUndefined();
      await edit(a, p, 1, { parent_sku: '', variant_size: '' });
      expect((await cardOf(p))?.suggested.details.rows).toBe(1);
      expect(codes((await rowsOf(a, p))[0])).toContain('measure_pending');
      await edit(a, p, 1, { parent_sku: cheese, variant_size: 'Bloque' });
      expect(await cardOf(p)).toBeUndefined();
    });
  });

  it('un servicio con «2,5» no carga: queda en error', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'products', [...PRODUCT, 'product_type'], [['Corte', `C-${uid()}`, 9_000, 0, '2,5', 'kg', 'servicio']], [...HEADERS, 'Tipo']);
    expect([await cardOf(p), (await rowsOf(a, p))[0].status]).toEqual([undefined, 'error']);
  });

  /** Cargué por peso, me equivoqué, deshice y vuelvo a subir la lista. */
  describe('volver a cargar después de deshacer', () => {
    const again = async (a: SpecStore, sku: string, movement: 'create' | 'upsert', cells: Cells) => {
      const [p] = await previewSheets(a, 'products', [{ fields: PRODUCT, headers: HEADERS, rows: [['Queso', sku, ...cells]] }], movement);
      if (movement === 'create') {
        // Está archivado: la persona elige «Actualizar».
        const { revision } = await runOf(p);
        await inStore(a, () => staging.setExistingChoices(p.run.public_id, p.table_id, { revision, choice: 'update' }));
      }
      return p;
    };
    const byWeight = async (a: SpecStore, sku: string) => {
      const p = await preview(a, 'products', PRODUCT, [['Queso', sku, 32_000, 21_000, '12,375', 'kg']], HEADERS);
      await answer(a, p, (await cardOf(p)).options[0].value);
      await load(a, p);
      await entriesOf(a, p, 1);
      expect(await undo(a, p)).toBe('reverted');
      return seen(a, sku);
    };

    it.each(['create', 'upsert'] as const)('por peso → deshacer → por unidad (%s): 12 unidades son 12, y deshacer otra vez devuelve lo que tenía', async (movement) => {
      const a = await createStore('A');
      const sku = `Q-${uid()}`;
      const archived = await byWeight(a, sku);
      const p = await again(a, sku, movement, [32_000, 21_000, 12, 'und']);
      expect((await load(a, p)).counters).toMatchObject({ errors: 0 });
      expect(await seen(a, sku)).toEqual({
        pricing_type: 'unit', stock_unit: null, purchase_unit: null, factor: null, scale: 1, sale_units: [],
        price: 32_000, cost: 21_000, track: true, total: 12, stock: 12, value: 252_000,
      });
      expect((await entriesOf(a, p, 1)).map((e: any) => Number(e.total_debit))).toEqual([252_000]);
      expect(await undo(a, p)).toBe('reverted');
      expect(await seen(a, sku)).toEqual(archived);
    });

    it.each(['create', 'upsert'] as const)('por peso → deshacer → por peso (%s): queda igual que a mano', async (movement) => {
      const a = await createStore('A');
      const [sku, hand] = [`Q-${uid()}`, `M-${uid()}`];
      await byWeight(a, sku);
      const p = await again(a, sku, movement, [32_000, 21_000, '12,375', 'kg']);
      await answer(a, p, (await cardOf(p)).options[0].value);
      expect((await load(a, p)).counters).toMatchObject({ errors: 0 });
      await byHand(a, hand);
      expect(await seen(a, sku)).toEqual(await seen(a, hand));
      expect((await entriesOf(a, p, 1)).map((e: any) => Number(e.total_debit))).toEqual([259_875]);
    });

    it('sin cantidad, el costo por gramo de la primera carga no queda como el de una unidad', async () => {
      const a = await createStore('A');
      const sku = `Q-${uid()}`;
      await byWeight(a, sku);
      await load(a, await again(a, sku, 'upsert', [32_000, 21_000, '', '']));
      expect(await seen(a, sku)).toMatchObject({ pricing_type: 'unit', scale: 1, cost: 21_000, stock: 0 });
    });

    it('si la fila falla, el producto vuelve al archivo con las unidades que tenía', async () => {
      const a = await createStore('A');
      const sku = `Q-${uid()}`;
      const archived = await byWeight(a, sku);
      const p = await again(a, sku, 'upsert', [32_000, 21_000, 12, 'und']);
      const adapter: any = registry.get('products');
      jest.spyOn(adapter.writer, 'uploadProducts').mockRejectedValueOnce(new Error('sin conexión'));
      expect((await load(a, p)).counters).toMatchObject({ errors: 1 });
      expect((await db().products.findFirstOrThrow({ where: { store_id: a.store_id, sku } })).state).toBe('archived');
      expect(await seen(a, sku)).toEqual(archived);
    });
  });
});
