/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('../apply/import-apply.fakes-spec').bullmqDouble());

import { Prisma } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import type { TestingModule } from '@nestjs/testing';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { RequestContextService } from '@common/context/request-context.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import { CostingMethodResolverService } from '../../inventory/shared/services/costing-method-resolver.service';
import { InventoryAdjustmentsService } from '../../inventory/adjustments/inventory-adjustments.service';
import { ProductsService } from '../../products/products.service';
import { FakeRedis, FixedPermissions, ManualSignals } from '../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../apply/import-apply-lock.service';
import { bulkImportApp } from '../apply/import-apply.module.fakes-spec';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from '../apply/import-apply.providers';
import { ImportApplyRepository } from '../apply/import-apply.repository';
import { ImportApplyRunner } from '../apply/import-apply.runner';
import type { ImportTargetKey } from '../contracts/imports-contract';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { ImportCascadeService } from '../classify/cascade/import-cascade.service';
import { RegistryCascadeTargetCatalog } from '../classify/cascade/target-catalog';
import { TableNormalizer } from '../normalize/table-normalizer';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { PrismaImportRevertInterruptedPages } from '../revert/import-revert-interrupted';
import { ImportRevertRunner } from '../revert/import-revert.runner';
import { ImportRevertEngine, ImportRevertQueuePort, ImportRevertService, PrismaImportRevertStore, PrismaImportRevertTransactions, type ImportRevertJobData } from '../revert/import-revert.service';
import { ImportRunControlService } from '../runs/import-run-control.service';
import { ImportSplitService } from '../split/import-split.service';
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
 * Pasos en pantalla: Importar → subir la lista → Revisar pregunta cómo vienen
 * los decimales si «12,375» se puede leer de dos formas, y después «¿Se vende
 * por peso?», y muestra 12,375 kg → 12.375 g → «Sí» → Importar → en Productos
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
/** A number of the workbook, and how Excel shows it. */
interface FileNumber {
  value: string;
  shown: string;
}
type Cells = (string | number | FileNumber)[];
interface Sheet {
  /** «_name»: a column of no field. */
  fields: string[];
  headers?: string[];
  rows: Cells[];
  /** When it is not the one of the rest of the file. */
  target_key?: ImportTargetKey;
  movement?: string;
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
/** `raw` as the analysis leaves it (`stagedRow`). */
const rawOf = (cells: Cells) => {
  const numbers = cells.flatMap((cell, i) => (typeof cell === 'object' ? [[String(i), cell] as const] : []));
  return {
    cells: cells.map((cell) => (typeof cell === 'object' ? cell.value : String(cell))),
    ...(numbers.length > 0 ? { file: Object.fromEntries(numbers.map(([i, cell]) => [i, cell.shown])), native: numbers.map(([i]) => i) } : {}),
  };
};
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
  // «Actualizar», «Deshacer» y «Dividir» aún no se ofrecen: aquí se prueban encendidos.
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

  /** «¿Cómo vienen los decimales?» de una tabla, si está abierta. */
  const decimalsCard = async (p: Preview): Promise<any> =>
    (await db().import_decisions.findMany({ where: { run_id: p.run.id, table_id: p.table_id, kind: 'format', status: 'open' } })).find((d: any) => d.options.some((o: any) => o.value === 'comma'));
  const sayDecimals = async (store: SpecStore, p: Preview, value: 'comma' | 'dot'): Promise<void> => {
    const [{ revision }, card] = [await runOf(p), await decimalsCard(p)];
    await inStore(store, () => staging.decide(p.run.public_id, card.id, { revision, value }));
  };

  /**
   * One file, with a sheet per entry, read and validated as «Revisar» shows it.
   * `decimals`: what the person answers when it asks how they are written;
   * `null` leaves the question open.
   */
  async function previewSheets(store: SpecStore, target_key: ImportTargetKey, sheets: Sheet[], movement = 'create', decimals: 'comma' | 'dot' | null = 'comma'): Promise<Preview[]> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await db().import_runs.create({ data: { ...tenant, user_id: store.user_id, number: ++sequence, status: 'ready' } });
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'lista.xlsx', sha256: 'a'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    const out: Preview[] = [];
    for (const [index, { fields, headers, rows, ...own }] of sheets.entries()) {
      const key = `s${index + 1}`;
      const table = await db().import_tables.create({
        data: {
          ...tenant,
          run_id: run.id,
          source_id: source.id,
          table_key: key,
          locator: `Hoja ${index + 1}`,
          target_key: own.target_key ?? target_key,
          movement: own.movement ?? movement,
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
          action: 'create', status: 'valid', data: {}, raw: rawOf(cells),
        })),
      });
      await inStore(store, () => validation.revalidateTable(run, table.id));
      out.push({ run, table_id: table.id, refs });
    }
    if (decimals) for (const p of out) if (await decimalsCard(p)) await sayDecimals(store, p, decimals);
    return out;
  }
  const preview = async (store: SpecStore, target: ImportTargetKey, fields: string[], rows: Cells[], headers?: string[], decimals: 'comma' | 'dot' | null = 'comma'): Promise<Preview> =>
    (await previewSheets(store, target, [{ fields, headers, rows }], 'create', decimals))[0];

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
  /** What the load kept to compare with the previous system, with its figures as plain numbers. */
  const reconciled = async (p: Preview, table = 0): Promise<any> => {
    const { reconciliation } = await db().import_runs.findUniqueOrThrow({ where: { id: p.run.id }, select: { reconciliation: true } });
    const plain = (value: unknown) => (typeof value === 'string' ? new Prisma.Decimal(value).toFixed() : value);
    const { lines } = reconciliation.tables[table];
    return Object.fromEntries(Object.entries(lines).map(([key, line]: [string, any]) => [key, Object.fromEntries(Object.entries(line).map(([field, value]) => [field, plain(value)]))]));
  };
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

  describe('el informe de cuadre (u6-13)', () => {
    const totalOf = async (store: SpecStore, cells: Cells[], text: string, decimals: 'comma' | 'dot' = 'comma'): Promise<any> => {
      const p = await preview(store, 'products', PRODUCT, cells, HEADERS, decimals);
      const plain = text.replace(/[.,]/g, '');
      await db().import_tables.update({ where: { id: p.table_id }, data: { source_totals: { row_number: cells.length + 2, values: { 4: plain }, texts: { 4: text } } } });
      return p;
    };
    const kept = async (p: Preview): Promise<any> => (await db().import_runs.findUniqueOrThrow({ where: { id: p.run.id } })).reconciliation.tables;

    it.each([
      ['coma', 'comma', ['12,375', '24,5', '1,25'], '38,125'],
      ['punto', 'dot', ['12.375', '24.5', '1.25'], '38.125'],
    ] as const)('el total en kilos (%s) se lee como sus filas: 38,125 y no 38.125', async (_name, decimals, quantities, total) => {
      const a = await createStore('A');
      const p = await totalOf(a, quantities.map((quantity, i) => [`Queso ${i}`, `T${i}-${uid()}`, 32_000, 20_000, quantity, 'kg']), total, decimals);
      const card = await cardOf(p);
      await answer(a, p, card.options[0].value);
      await load(a, p);
      const [table] = await kept(p);
      expect(table.printed).toMatchObject({ inventory_units: '38.125' });
      expect(await reconciled(p)).toMatchObject({ inventory_units: { file: '38.125', vendix: '38.125', unread: 0 } });
    });

    it('unidades enteras con «1.500» de total son mil quinientas, y «38,500» junto a pesos con punto son treinta y ocho mil quinientas', async () => {
      const a = await createStore('A');
      const whole = await totalOf(a, [['Gaseosa', `U-${uid()}`, 3_000, 2_000, '900', 'und'], ['Jugo', `V-${uid()}`, 3_000, 2_000, '600', 'und']], '1.500');
      await load(a, whole);
      expect((await kept(whole))[0].printed).toEqual({ inventory_units: '1500' });

      const weighed = await totalOf(a, [['Queso', `W-${uid()}`, 32_000, 20_000, '20 kg', 'kg'], ['Jamón', `X-${uid()}`, 32_000, 20_000, '18.5 kg', 'kg']], '38,500');
      await answer(a, weighed, (await cardOf(weighed)).options[0].value);
      await load(a, weighed);
      // Its rows write decimals with a point: the comma of the total is of thousands.
      expect((await kept(weighed))[0].printed).toEqual({ inventory_units: '38500' });
    });

    it('la existencia que está en Productos y en su hoja de inventario cuenta una vez, como en Vendix', async () => {
      const a = await createStore('A');
      const [sku, plain] = [`D-${uid()}`, `E-${uid()}`];
      const [p, sheet] = await previewSheets(a, 'products', [
        { fields: PRODUCT, headers: HEADERS, rows: [['Gaseosa', sku, 3_000, 100, '9', 'und'], ['Jugo', plain, 3_000, 100, '', 'und']] },
        { target_key: 'inventory_adjustments', movement: 'initial_stock', fields: ['sku', 'quantity', 'unit_cost'], headers: ['SKU', 'Cantidad', 'Costo'], rows: [[sku, '9', '100'], [plain, '5', '100']] },
      ]);
      const repeated = (await rowsOf(a, sheet))[0];
      expect([repeated.status, codes(repeated)]).toEqual(['warning', ['stock_already_loaded']]);
      await db().import_tables.update({ where: { id: p.table_id }, data: { source_totals: { row_number: 9, values: { 4: '9' } } } });
      await db().import_tables.update({ where: { id: sheet.table_id }, data: { source_totals: { row_number: 9, values: { 1: '14' } } } });
      await load(a, p);
      const product = await db().products.findFirstOrThrow({ where: { store_id: a.store_id, sku } });
      expect(await stockOf(product.id)).toBe(9);

      const tables = await kept(p);
      expect(tables.map((t: any) => [t.target_key, t.printed.inventory_units])).toEqual([['products', '9'], ['inventory_adjustments', '5']]);
      expect(await reconciled(p, 0)).toMatchObject({ inventory_units: { file: '9', vendix: '9' }, inventory_value: { file: '900', vendix: '900' } });
      expect(await reconciled(p, 1)).toMatchObject({ inventory_units: { file: '5', vendix: '5' }, inventory_value: { file: '500', vendix: '500' } });
    });

    it('una hoja que solo repite la existencia de Productos no pide su total ni la suma', async () => {
      const a = await createStore('A');
      const sku = `F-${uid()}`;
      const [p, sheet] = await previewSheets(a, 'products', [
        { fields: PRODUCT, headers: HEADERS, rows: [['Gaseosa', sku, 3_000, 100, '9', 'und']] },
        { target_key: 'inventory_adjustments', movement: 'initial_stock', fields: ['sku', 'quantity'], headers: ['SKU', 'Cantidad'], rows: [[sku, '9']] },
      ]);
      await db().import_tables.update({ where: { id: sheet.table_id }, data: { source_totals: { row_number: 9, values: { 1: '9' } } } });
      await load(a, p);
      expect((await kept(p)).map((t: any) => [Object.keys(t.lines), t.printed])).toEqual([[['products', 'inventory_units', 'inventory_value'], {}], [[], {}]]);
    });
  });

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
    // The report that compares with the previous system says kilos on both sides (u6-13).
    expect(await reconciled(p)).toEqual({
      products: { file: '2', unread: 0, vendix: '2' },
      inventory_units: { file: '36.375', unread: 0, vendix: '36.375' },
      inventory_value: { file: '307875', unread: 0, vendix: '307875' },
    });

    expect(await undo(a, p)).toBe('reverted');
    expect((await db().products.findFirstOrThrow({ where: { store_id: a.store_id, sku } })).state).toBe('archived');
    expect((await seen(a, sku)).stock).toBe(0);
  });

  it('primero se pregunta cómo vienen los decimales; con punto, «12,375» son doce mil y no se pregunta por peso', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'products', PRODUCT, [['Queso', `Q-${uid()}`, 32_000, 21_000, '12,375', 'kg']], HEADERS, null);
    expect([(await decimalsCard(p)).impact, await cardOf(p)]).toEqual(['high', undefined]);
    await sayDecimals(a, p, 'dot');
    expect([await decimalsCard(p), await cardOf(p)]).toEqual([undefined, undefined]);
    const other = await preview(a, 'products', PRODUCT, [['Queso', `Q-${uid()}`, 32_000, 21_000, '12,375', 'kg']], HEADERS, null);
    await sayDecimals(a, other, 'comma');
    expect((await cardOf(other)).status).toBe('open');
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
    // The report that compares with the previous system knows how much of the difference is that rounding (u6-13).
    await load(a, p);
    expect(await reconciled(p)).toMatchObject({
      inventory_units: { file: '12.49845', vendix: '12.375' },
      inventory_value: { file: '231591.83', unread: 0, vendix: '229061.25', rounding: '61.87' },
    });
  });

  it('«12,375» por unidad queda con error: nunca doce mil unidades', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'products', PRODUCT, [['Queso', `Q-${uid()}`, 32_000, 21_000, '12,375', 'kg']], HEADERS);
    await answer(a, p, 'unit');
    const [row] = await rowsOf(a, p);
    expect([row.status, row.issues.map((i) => i.message)]).toEqual(['error', ['El valor de «Cantidad» no es un número entero.']]);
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

  it('con coma decimal, «1.500» kg son mil quinientos kilos junto a «12,375» y «2.250,5»', async () => {
    const a = await createStore('A');
    const [rice, cheese, sugar] = [`R-${uid()}`, `Q-${uid()}`, `S-${uid()}`];
    const p = await preview(a, 'products', PRODUCT, [['Arroz', rice, 4_000, 3_000, '1.500', 'kg'], ['Queso', cheese, 32_000, 21_000, '12,375', 'kg'], ['Azúcar', sugar, 4_000, 3_000, '2.250,5', 'kg']], HEADERS);
    const card = await cardOf(p);
    expect(card.options.map((o: any) => o.value)).toEqual(['measure:kg/', 'unit']);
    await answer(a, p, card.options[0].value);
    expect((await load(a, p)).counters).toMatchObject({ created: 3, errors: 0 });
    expect([(await seen(a, rice)).stock, (await seen(a, cheese)).stock, (await seen(a, sugar)).stock]).toEqual([1_500_000, 12_375, 2_250_500]);
  });

  it.each([
    ['comma', 12_375, 1_500_000],
    ['dot', 12_375_000, 1_500],
  ] as const)('«12,375» y «1.500»: se leen como dijo la persona (%s)', async (decimals, cheeseStock, riceStock) => {
    const a = await createStore('A');
    const [cheese, rice] = [`Q-${uid()}`, `R-${uid()}`];
    const p = await preview(a, 'products', PRODUCT, [['Queso', cheese, 32_000, 21_000, '12,375', 'kg'], ['Arroz', rice, 4_000, 3_000, '1.500', 'kg']], HEADERS, decimals);
    const card = await cardOf(p);
    expect(card.options.map((o: any) => o.value)).toEqual(['measure:kg/', 'unit']);
    await answer(a, p, card.options[0].value);
    await load(a, p);
    expect([(await seen(a, cheese)).stock, (await seen(a, rice)).stock]).toEqual([cheeseStock, riceStock]);
  });

  describe('la celda es un número de Excel con formato de miles', () => {
    const THOUSAND = { value: '1500', shown: '1,500' };

    it('1500 kg que se ven «1,500», con otras cifras en número: no hay duda ni pregunta', async () => {
      const a = await createStore('A');
      const p = await preview(a, 'products', PRODUCT, [['Arroz', `R-${uid()}`, 4_000, 3_000, THOUSAND, 'kg'], ['Azúcar', `S-${uid()}`, 4_000, 3_000, 20, 'kg']], HEADERS, null);
      expect([await decimalsCard(p), await cardOf(p), ...(await rowsOf(a, p)).map(codes)]).toEqual([undefined, undefined, [], []]);
    });

    it('junto a «7,5» escrito: 1.500 kg son 1.500.000 g con su valor, y 1500 tornillos son 1500', async () => {
      const a = await createStore('A');
      const [rice, bolt] = [`R-${uid()}`, `T-${uid()}`];
      const p = await preview(a, 'products', PRODUCT, [['Arroz', rice, 4_000, 3_000, THOUSAND, 'kg'], ['Queso', `Q-${uid()}`, 32_000, 21_000, '7,5', 'kg'], ['Tornillo', bolt, 200, 100, THOUSAND, 'und']], HEADERS);
      const card = await cardOf(p);
      expect([card.options.map((o: any) => o.value), card.suggested.details.rows]).toEqual([['measure:kg/', 'unit'], 1]);
      await answer(a, p, 'measure:kg/');
      expect(says((await rowsOf(a, p))[0])).toEqual(['Se vende por kg: 1.500 kg entran como 1.500.000 g.']);
      expect((await load(a, p)).counters).toMatchObject({ created: 3, errors: 0 });
      expect(await seen(a, rice)).toMatchObject({ cost: 3, stock: 1_500_000, value: 4_500_000 });
      expect(await seen(a, bolt)).toMatchObject({ stock_unit: null, stock: 1_500 });
    });

    it('un número con decimales no dice cómo están escritos los textos: «1.500» se lee como dijo la persona', async () => {
      const a = await createStore('A');
      const p = await preview(a, 'products', PRODUCT, [['Queso', `Q-${uid()}`, 32_000, 21_000, { value: '12.5', shown: '12.50' }, 'kg'], ['Arroz', `R-${uid()}`, 4_000, 3_000, '1.500', 'kg']], HEADERS, 'comma');
      const card = await cardOf(p);
      await answer(a, p, card.options.find((o: any) => /^measure:kg\/\/?(thousands)?$/.test(o.value)).value);
      expect((await rowsOf(a, p)).flatMap(says)).toEqual(['Se vende por kg: 12,5 kg entran como 12.500 g.', 'Se vende por kg: 1.500 kg entran como 1.500.000 g.']);
    });
  });

  it('«8» sin unidad junto a «12,5» en kilos: la fila avisa que entra por unidades, y «8 kg» la corrige', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'products', PRODUCT, [['Queso', `Q-${uid()}`, 32_000, 21_000, '12,5', ''], ['Jamón', `J-${uid()}`, 30_000, 20_000, 8, '']], HEADERS);
    await answer(a, p, 'measure:/kg');
    const ham = (await rowsOf(a, p))[1];
    expect([ham.status, says(ham)]).toEqual(['warning', ['No dice su unidad: se carga como 8 unidades. Si se vende por kg, escribe la cantidad con su unidad: «8 kg».']]);
    expect(says(await edit(a, p, 1, { stock_quantity: '8 kg' }))).toEqual(['Se vende por kg: 8 kg entran como 8.000 g.']);
    expect((await cardOf(p)).status).toBe('resolved');
  });

  it('«7,5» y «7.5» se contradicen: «1.500» se lee como dijo la persona', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'products', PRODUCT, [['A', `A-${uid()}`, 1, 1, '7,5', 'kg'], ['B', `B-${uid()}`, 1, 1, '7.5', 'kg'], ['Arroz', `R-${uid()}`, 4_000, 3_000, '1.500', 'kg']], HEADERS);
    await answer(a, p, (await cardOf(p)).options[0].value);
    expect(says((await rowsOf(a, p))[2])).toEqual(['Se vende por kg: 1.500 kg entran como 1.500.000 g.']);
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

    it('con «Actualizar», la fila dice de qué medida se tomó el costo y lo que entra por unidades', async () => {
      const a = await createStore('A');
      const [cheese, rice] = [`Q-${uid()}`, `R-${uid()}`];
      for (const sku of [cheese, rice]) await byWeight(a, sku);
      const headers = HEADERS.map((h) => (h === 'Precio' ? 'Precio por libra' : h));
      const p = await preview(a, 'products', PRODUCT, [['Queso', cheese, 16_000, 10_500, '7,5', 'kg'], ['Arroz', rice, 4_000, 3_000, 8, 'lb']], headers);
      const { revision } = await runOf(p);
      await inStore(a, () => staging.setExistingChoices(p.run.public_id, p.table_id, { revision, choice: 'update' }));
      await answer(a, p, (await cardOf(p)).options[0].value);
      const rows = await rowsOf(a, p);
      expect(codes(rows[0])).toEqual(expect.arrayContaining(['sold_by_measure', 'measure_cost_as_price']));
      expect(codes(rows[1])).toContain('measure_not_used');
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

  /** «Corregir ahora», como lo hace la ruta. */
  async function retry(store: SpecStore, p: Preview): Promise<Preview> {
    const { public_id } = await inStore(store, () => app.get(ImportRunControlService, { strict: false }).retryErrors(p.run.public_id));
    await inStore(store, () => staging.reviewRetried(public_id));
    return previewOf(await db().import_runs.findUniqueOrThrow({ where: { public_id } }));
  }
  async function previewOf(run: any): Promise<Preview> {
    const table = await db().import_tables.findFirstOrThrow({ where: { run_id: run.id } });
    const rows = await db().import_staging_rows.findMany({ where: { run_id: run.id }, orderBy: { row_number: 'asc' } });
    return { run, table_id: table.id, refs: rows.map((r: any) => r.row_ref) };
  }
  /** «Dividir en 2» al terminar el análisis, como si el archivo tuviera 50.001 filas. */
  async function divide(store: SpecStore, p: Preview): Promise<[Preview, Preview]> {
    const split = app.get(ImportSplitService, { strict: false });
    const split_group_id = randomUUID();
    await db().import_runs.update({ where: { id: p.run.id }, data: { status: 'analyzing', split_group_id, split_part: 1 } });
    for (const count of ['stagedRows', 'loadRows']) jest.spyOn(split as any, count).mockResolvedValue(50_001);
    expect(await inStore(store, () => split.closeStructure({ id: p.run.id }))).toMatchObject({ kind: 'split' });
    await db().import_runs.updateMany({ where: { split_group_id }, data: { status: 'ready' } });
    const part = async (split_part: number) => previewOf(await db().import_runs.findFirstOrThrow({ where: { split_group_id, split_part } }));
    return [await part(1), await part(2)];
  }
  const revalidate = async (store: SpecStore, p: Preview) => inStore(store, async () => validation.revalidateTable(await runOf(p), p.table_id));
  const leaveOut = async (store: SpecStore, p: Preview, row: number) => {
    const { revision } = await runOf(p);
    await inStore(store, () => staging.setRowExcluded(p.run.public_id, p.table_id, p.refs[row], revision, true));
  };
  const says = (row: StagingRowView) => row.issues.map((i) => i.message);

  /** Cargué lo demás, corrijo lo que faltaba y la cantidad sigue siendo la que confirmé. */
  describe('«Corregir ahora» lee las cantidades como en la importación de origen', () => {
    it.each([
      ['coma decimal', '7,5 kg', '1.500 kg'],
      ['punto decimal', '7.5', '1,500'],
    ])('%s: el arroz de 1.500 kg entra con 1.500.000 g, su valor y su asiento', async (_name, sugar, rice) => {
      const a = await createStore('A');
      const sku = `R-${uid()}`;
      const p = await preview(a, 'products', PRODUCT, [['Azúcar', `S-${uid()}`, 4_000, 3_000, sugar, 'kg'], ['Arroz', sku, '', 3_000, rice, 'kg']], HEADERS);
      await answer(a, p, (await cardOf(p)).options[0].value);
      expect(says((await rowsOf(a, p))[1])).toContain('Se vende por kg: 1.500 kg entran como 1.500.000 g.');
      expect((await load(a, p)).counters).toMatchObject({ created: 1 });

      const child = await retry(a, p);
      const fixed = await edit(a, child, 0, { base_price: '4000' });
      expect([fixed.status, says(fixed)]).toEqual(['warning', ['Se vende por kg: 1.500 kg entran como 1.500.000 g.']]);
      expect((await cardOf(child)).status).toBe('resolved');
      expect((await load(a, child)).counters).toMatchObject({ created: 1, errors: 0 });
      expect(await seen(a, sku)).toMatchObject({ pricing_type: 'weight', stock_unit: 'g', cost: 3, stock: 1_500_000, value: 4_500_000 });
      expect((await entriesOf(a, child, 1)).map((e: any) => Number(e.total_debit))).toEqual([4_500_000]);
    });

    it('un reintento del reintento, y sin unidad ni tarjeta: «1,500» sigue siendo mil quinientos o uno y medio, según la columna de origen', async () => {
      const a = await createStore('A');
      const p = await preview(a, 'products', PRODUCT, [['Azúcar', `S-${uid()}`, 4_000, 3_000, '7,5', 'kg'], ['Arroz', `R-${uid()}`, '', 3_000, '1.500', 'kg'], ['Clavo', `C-${uid()}`, '', 100, '2,500', '']], HEADERS);
      await answer(a, p, (await cardOf(p)).options.find((o: any) => o.value !== 'unit').value);
      const figures = async (of: Preview) => (await db().import_staging_rows.findMany({ where: { run_id: of.run.id }, orderBy: { row_number: 'asc' } })).map((r: any) => Number(r.data.stock_quantity));
      const before = (await figures(p)).slice(1);
      expect(before).toEqual([1500, 2.5]);
      await load(a, p);
      const child = await retry(a, p);
      await revalidate(a, child);
      expect(await figures(child)).toEqual(before);
      await load(a, child);
      const again = await retry(a, child);
      await revalidate(a, again);
      expect(await figures(again)).toEqual(before);
    });

    it('si la columna deja de probar el separador, se vuelve a preguntar', async () => {
      const a = await createStore('A');
      const p = await preview(a, 'products', PRODUCT, [['Azúcar', `S-${uid()}`, 4_000, 3_000, '7,5', 'kg'], ['Arroz', `R-${uid()}`, 4_000, 3_000, '1.500', 'kg']], HEADERS);
      await answer(a, p, (await cardOf(p)).options[0].value);
      await db().import_staging_rows.deleteMany({ where: { run_id: p.run.id, row_ref: p.refs[0] } });
      await revalidate(a, p);
      expect([(await decimalsCard(p))?.status, await cardOf(p)]).toEqual(['open', undefined]);
    });
  });

  /** Respondí «Sí, por peso»: lo que ya vi convertido se carga así. */
  describe('la respuesta «por peso» sigue aunque no queden decimales', () => {
    const start = async (a: SpecStore, extra: Cells[] = []) => {
      const p = await preview(a, 'products', PRODUCT, [['Queso', `Q-${uid()}`, 32_000, 21_000, '12,375', 'kg'], ['Arroz', `R-${uid()}`, 4_000, 3_000, 8, 'kg'], ...extra], HEADERS);
      await answer(a, p, (await cardOf(p)).options[0].value);
      return p;
    };
    const RICE = 'Se vende por kg: 8 kg entran como 8.000 g.';

    it('al corregir la última, siguen por peso y la tarjeta lo dice', async () => {
      const a = await createStore('A');
      const p = await start(a);
      const fixed = await edit(a, p, 0, { stock_quantity: '12' });
      expect(says(fixed)).toEqual(['Se vende por kg: 12 kg entran como 12.000 g.']);
      expect(says((await rowsOf(a, p))[1])).toEqual([RICE]);
      const card = await cardOf(p);
      expect([card.status, card.suggested.details.rows, card.suggested.details.message]).toEqual(['resolved', 2, '2 productos se cargan por peso, como respondiste.']);
      expect((await load(a, p)).counters).toMatchObject({ created: 2, errors: 0 });
      expect((await entriesOf(a, p, 2)).map((e: any) => Number(e.total_debit)).sort((x, y) => x - y)).toEqual([24_000, 252_000]);
    });

    it('al excluir una o varias, el arroz sigue por peso; sin ninguna en kilos, la tarjeta se va', async () => {
      const a = await createStore('A');
      const p = await start(a, [['Jamón', `J-${uid()}`, 40_000, 30_000, '2,5', 'kg']]);
      await leaveOut(a, p, 0);
      await leaveOut(a, p, 2);
      expect(says((await rowsOf(a, p))[1])).toEqual([RICE]);
      expect((await cardOf(p)).suggested.details.examples.map((e: any) => [e.name, e.stock_quantity])).toEqual([['Arroz', 8_000]]);
      await leaveOut(a, p, 1);
      expect((await cardOf(p))?.status).toBeUndefined();
    });

    it('en «Corregir ahora», la fila de 8 kg que llegó sola sigue por peso, y puede cambiarse a «por unidad»', async () => {
      const a = await createStore('A');
      const sku = `R-${uid()}`;
      const p = await preview(a, 'products', PRODUCT, [['Queso', `Q-${uid()}`, 32_000, 21_000, '12,375', 'kg'], ['Arroz', sku, '', 3_000, 8, 'kg']], HEADERS);
      await answer(a, p, (await cardOf(p)).options[0].value);
      await load(a, p);
      const child = await retry(a, p);
      await revalidate(a, child);
      expect(says(await edit(a, child, 0, { base_price: '4000' }))).toEqual([RICE]);
      await load(a, child);
      expect(await seen(a, sku)).toMatchObject({ pricing_type: 'weight', stock: 8_000, cost: 3 });
    });

    describe('con «Dividir» abierto', () => {
      useImportScope({ max_rows: 50_000 }, []);

      it('en la parte 2 de «Dividir», al revisar otra vez, siguen por peso y «1.500» sigue siendo mil quinientos', async () => {
        const a = await createStore('A');
        const p = await preview(a, 'products', PRODUCT, [['Azúcar', `S-${uid()}`, 4_000, 3_000, '7,5', 'kg'], ['Panela', `P-${uid()}`, 4_000, 3_000, '2,5', 'kg'], ['Arroz', `R-${uid()}`, 4_000, 3_000, 8, 'kg'], ['Harina', `H-${uid()}`, 4_000, 3_000, '1.500', 'kg']], HEADERS);
        await answer(a, p, (await cardOf(p)).options[0].value);
        const before = (await rowsOf(a, p)).map(says);
        const parts = await divide(a, p);
        expect(parts.map((part) => part.refs.length)).toEqual([2, 2]);
        for (const part of parts) await revalidate(a, part);
        expect([...(await rowsOf(a, parts[0])), ...(await rowsOf(a, parts[1]))].map(says)).toEqual(before);
        expect((await cardOf(parts[1])).status).toBe('resolved');
      });
    });
  });

  it('en un documento de varias páginas, dejar por fuera la que pregunta no le pasa la pregunta a otra que no trae decimales', async () => {
    const a = await createStore('A');
    const sheet = (rows: Cells[]) => ({ fields: PRODUCT, headers: HEADERS, rows });
    const pages = await previewSheets(a, 'products', [sheet([['Queso', `Q-${uid()}`, 32_000, 21_000, '7,5', 'kg']]), sheet([['Vaso', `V-${uid()}`, 900, 500, 8, 'und']])]);
    for (const [i, page] of pages.entries()) await db().import_tables.update({ where: { id: page.table_id }, data: { table_key: `ai-p${i + 1}` } });
    expect((await cardOf(pages[0])).table_id === pages[0].table_id).toBe(true);
    const { revision } = await runOf(pages[0]);
    await inStore(a, () => staging.moveTable(pages[0].run.public_id, pages[0].table_id, { revision, target_key: null }));
    const cards = await db().import_decisions.findMany({ where: { run_id: pages[0].run.id, table_id: pages[1].table_id, status: { not: 'obsolete' } } });
    expect(cards.map((card: any) => card.suggested?.column)).toEqual([]);
  });

  it('una unidad que no se conoce («Rollo», «Bulto») no se pregunta: la fila conserva su error', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'products', PRODUCT, [['Alambre', `W-${uid()}`, 90_000, 50_000, '2,5', 'Rollo'], ['Papa', `P-${uid()}`, 90_000, 50_000, '2,5', 'Bulto'], ['Aceite', `A-${uid()}`, 9_000, 6_000, '7,5', '']], HEADERS);
    expect((await cardOf(p)).suggested.details.rows).toBe(1);
    await answer(a, p, (await cardOf(p)).options[0].value);
    expect((await rowsOf(a, p)).map((r) => [r.status, codes(r)])).toEqual([['error', ['invalid_type']], ['error', ['invalid_type']], ['warning', ['sold_by_measure']]]);
  });

  it('un producto que ya está en la tienda no se pregunta: su fila queda en error antes y después', async () => {
    const a = await createStore('A');
    const sku = `Q-${uid()}`;
    await load(a, await preview(a, 'products', PRODUCT, [['Queso', sku, 32_000, 21_000, 3, 'und']], HEADERS));
    const upsert = async (rows: Cells[]) => (await previewSheets(a, 'products', [{ fields: PRODUCT, headers: HEADERS, rows }], 'upsert'))[0];
    const alone = await upsert([['Queso', sku, 32_000, 21_000, '7,5', 'kg']]);
    expect([(await cardOf(alone))?.status, (await rowsOf(a, alone))[0].status]).toEqual([undefined, 'error']);
    const p = await upsert([['Queso', sku, 32_000, 21_000, '7,5', 'kg'], ['Jamón', `J-${uid()}`, 40_000, 30_000, '2,5', 'kg']]);
    expect((await cardOf(p)).suggested.details.examples.map((e: any) => e.name)).toEqual(['Jamón']);
    await answer(a, p, (await cardOf(p)).options[0].value);
    expect((await rowsOf(a, p)).map((r) => r.status)).toEqual(['error', 'warning']);
  });

  /** Los campos que el análisis real le da a cada título, no los que la prueba escribe. */
  async function analyzed(store: SpecStore, headers: string[], rows: string[][]): Promise<Preview> {
    const cascade = new ImportCascadeService(new RegistryCascadeTargetCatalog(registry), { openBudget: jest.fn(), askPayload: jest.fn() } as never, { check: jest.fn(), charge: jest.fn() } as never, undefined, undefined, {});
    const [table] = new TableNormalizer({ today: '2026-12-13' }).normalize({ table_key: 's1', locator: 'Productos', rows: [headers, ...rows] });
    const { tables } = await cascade.classify({
      store_id: store.store_id, organization_id: store.organization_id, run_id: 1, run_public_id: randomUUID(), user_id: store.user_id, revision: 1, attempt: 1, ai_disabled: true,
      tables: [{ table_id: 't1', source_id: 1, table_key: 's1', locator: 'Productos', sheet_name: 'Productos', format: 'sheet', table }],
    } as never);
    expect(tables[0].target.key).toBe('products');
    return preview(store, 'products', headers.map((_, i) => tables[0].column_map.find((c) => c.column_index === i)?.field ?? `_${i}`), rows, headers);
  }

  it('«0,850 kg» con «12,375 Kg.»: la tarjeta cuenta las dos y entran 850 g y 12.375 g', async () => {
    const a = await createStore('A');
    const [ham, cheese] = [`J-${uid()}`, `Q-${uid()}`];
    const p = await preview(a, 'products', PRODUCT, [['Jamón', ham, 40_000, 30_000, '0,850 kg', ''], ['Queso', cheese, 32_000, 21_000, '12,375 Kg.', '']], HEADERS);
    const card = await cardOf(p);
    expect(card.suggested.details.examples.map((e: any) => [e.name, e.stock_quantity])).toEqual([['Jamón', 850], ['Queso', 12_375]]);
    await answer(a, p, card.options[0].value);
    expect((await load(a, p)).counters).toMatchObject({ created: 2, errors: 0 });
    expect([(await seen(a, ham)).stock, await seen(a, cheese)]).toEqual([850, expect.objectContaining({ stock: 12_375, cost: 21, value: 259_875 })]);
  });

  it('«12,375 Kg.» sola también pregunta si se vende por peso', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'products', PRODUCT, [['Queso', `Q-${uid()}`, 32_000, 21_000, '12,375 Kg.', '']], HEADERS);
    expect((await cardOf(p))?.suggested.details.rows).toBe(1);
    expect(codes((await rowsOf(a, p))[0])).toContain('measure_pending');
  });

  it('«Medida: m» se toma como talla y con 2,5 la fila lo dice; sin esa columna, pregunta', async () => {
    const a = await createStore('A');
    const p = await analyzed(a, ['Código', 'Producto', 'Medida', 'Cantidad', 'Costo', 'Precio'], [[`T-${uid()}`, 'Tela lino', 'm', '2,5', '9000', '15000'], [`T-${uid()}`, 'Tela seda', 'm', '4', '9000', '15000']]);
    const [linen, silk] = await rowsOf(a, p);
    expect(says(linen).join(' ')).toContain('de la columna «Medida», se tomó como talla');
    expect(says(silk).join(' ')).not.toContain('talla');
    const table = await db().import_tables.findUniqueOrThrow({ where: { id: p.table_id } });
    await db().import_tables.update({ where: { id: p.table_id }, data: { column_map: table.column_map.map((c: any) => (c.field === 'variant_size' ? { ...c, field: null } : c)) } });
    await revalidate(a, p);
    expect((await cardOf(p)).options[0].value).toBe('measure:m/');
  });

  it.each(['Unidad de medida', 'Und medida', 'Medida', 'Tipo de unidad'])('«%s: kg», con los campos del análisis: pregunta por peso y 12,375 kg son 12.375 g', async (title) => {
    const a = await createStore('A');
    const sku = `Q-${uid()}`;
    const p = await analyzed(a, ['Código', 'Producto', title, 'Cantidad', 'Costo', 'Precio'], [[sku, 'Queso costeño', 'kg', '12,375', '21000', '32000'], [`G-${uid()}`, 'Gaseosa', 'und', '24', '2000', '3000']]);
    await answer(a, p, (await cardOf(p)).options[0].value);
    expect((await load(a, p)).counters).toMatchObject({ created: 2, errors: 0 });
    expect(await seen(a, sku)).toMatchObject({ pricing_type: 'weight', stock_unit: 'g', cost: 21, stock: 12_375, value: 259_875 });
  });

  /** Un producto de la tienda conserva la unidad que tiene, aunque aparezca después de «Revisar». */
  describe('un producto que ya está en la tienda al cargar', () => {
    const CHEESE: Cells = [32_000, 21_000, '12,375', 'kg'];
    const byUnits = (sku: string) => ({ name: 'Queso', sku, base_price: 9_000, cost_price: 5_000, track_inventory: true, stock_quantity: 7, state: 'active', product_type: 'physical' }) as any;
    const failures = async (p: Preview) => (await db().import_staging_rows.findMany({ where: { table_id: p.table_id } })).flatMap((r: any) => r.errors.map((e: any) => e.code));

    it('la misma referencia en dos hojas: «5 und» se carga y «12,375 kg» queda con su error', async () => {
      const a = await createStore('A');
      const sku = `Q-${uid()}`;
      const sheet = (cells: Cells) => ({ fields: PRODUCT, headers: HEADERS, rows: [['Queso', sku, ...cells]] });
      const [first, second] = await previewSheets(a, 'products', [sheet([32_000, 21_000, 5, 'und']), sheet(CHEESE)], 'upsert');
      await answer(a, second, (await cardOf(second)).options[0].value);
      expect((await load(a, first)).counters).toMatchObject({ created: 1, errors: 1 });
      expect(await seen(a, sku)).toMatchObject({ pricing_type: 'unit', stock_unit: null, scale: 1, sale_units: [], cost: 21_000, stock: 5 });
      expect(await failures(second)).toContain('measure_product_exists');
    });

    it('creado a mano entre «Revisar» y «Cargar»: queda igual, sin existencias ni asiento del archivo', async () => {
      const a = await createStore('A');
      const sku = `Q-${uid()}`;
      const [p] = await previewSheets(a, 'products', [{ fields: [...PRODUCT, 'category_names'], headers: [...HEADERS, 'Categoría'], rows: [['Queso', sku, ...CHEESE, 'Lácteos nuevos']] }], 'upsert');
      await answer(a, p, (await cardOf(p)).options[0].value);
      await inStore(a, () => products.create(byUnits(sku)));
      const was = await seen(a, sku);
      expect((await load(a, p)).counters).toMatchObject({ errors: 1 });
      expect(await seen(a, sku)).toEqual(was);
      expect(await failures(p)).toContain('measure_product_exists');
      expect(await db().categories.count({ where: { store_id: a.store_id, name: 'Lácteos nuevos' } })).toBe(0);
      expect(await entriesOf(a, p, 0)).toEqual([]);
    });

    it.each(['create', 'upsert'] as const)('archivado que alguien reactivó antes de cargar (%s): queda igual', async (movement) => {
      const a = await createStore('A');
      const sku = `Q-${uid()}`;
      const loaded = await preview(a, 'products', PRODUCT, [['Queso', sku, 32_000, 21_000, 3, 'und']], HEADERS);
      await load(a, loaded);
      await entriesOf(a, loaded, 1);
      expect(await undo(a, loaded)).toBe('reverted');
      const [p] = await previewSheets(a, 'products', [{ fields: PRODUCT, headers: HEADERS, rows: [['Queso', sku, ...CHEESE]] }], movement);
      if (movement === 'create') {
        const { revision } = await runOf(p);
        await inStore(a, () => staging.setExistingChoices(p.run.public_id, p.table_id, { revision, choice: 'update' }));
      }
      await answer(a, p, (await cardOf(p)).options[0].value);
      await db().products.updateMany({ where: { store_id: a.store_id, sku }, data: { state: 'active' } });
      const was = await seen(a, sku);
      const { counters, results } = await load(a, p);
      expect(await seen(a, sku)).toEqual(was);
      expect(counters.updated ?? 0).toBe(0);
      // La que eligió «Actualizar» queda para mirarla otra vez: el producto ya no es el que vio.
      expect([counters.errors, results.map((r: any) => r.outcome)]).toEqual(movement === 'create' ? [0, ['existing']] : [1, ['error']]);
      expect(await db().import_run_items.count({ where: { run_id: p.run.id, entity: 'inventory_adjustments' } })).toBe(0);
    });

    it('vuelve del archivo con la primera hoja: la segunda, por peso, no lo cambia ni lo archiva', async () => {
      const a = await createStore('A');
      const sku = `Q-${uid()}`;
      const loaded = await preview(a, 'products', PRODUCT, [['Queso', sku, 32_000, 21_000, 3, 'und']], HEADERS);
      await load(a, loaded);
      await entriesOf(a, loaded, 1);
      expect(await undo(a, loaded)).toBe('reverted');
      const sheet = (cells: Cells) => ({ fields: PRODUCT, headers: HEADERS, rows: [['Queso', sku, ...cells]] });
      const [first, second] = await previewSheets(a, 'products', [sheet([32_000, 21_000, 5, 'und']), sheet(CHEESE)], 'upsert');
      await answer(a, second, (await cardOf(second)).options[0].value);
      expect((await load(a, first)).counters).toMatchObject({ errors: 1 });
      expect(await seen(a, sku)).toMatchObject({ pricing_type: 'unit', stock_unit: null, cost: 21_000, stock: 5 });
      expect((await db().products.findFirstOrThrow({ where: { store_id: a.store_id, sku } })).state).toBe('active');
    });
  });

  it('una cantidad entera en otra medida dice que se carga por unidades', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'products', PRODUCT, [['Queso', `Q-${uid()}`, 32_000, 21_000, '7,5', 'kg'], ['Arroz', `R-${uid()}`, 4_000, 3_000, 8, 'lb'], ['Vaso', `V-${uid()}`, 900, 500, 8, 'und']], HEADERS);
    await answer(a, p, (await cardOf(p)).options[0].value);
    const [, rice, glass] = await rowsOf(a, p);
    expect([rice.status, says(rice)]).toEqual([
      'warning',
      ['Dice 8 lb, pero respondiste para kg: se carga como 8 unidades. Si se vende por peso o medida, escribe la cantidad en kg.'],
    ]);
    expect(codes(glass)).toEqual([]);
    expect(codes(await edit(a, p, 1, { stock_quantity: '4 kg' }))).toEqual(['sold_by_measure']);
  });

  it('«12,375» sola y sin unidad: se pregunta cómo vienen los decimales, y con coma cómo se vende', async () => {
    const a = await createStore('A');
    const list = (decimals: 'comma' | 'dot') =>
      preview(a, 'products', PRODUCT, [['Queso', `Q-${uid()}`, 32_000, 21_000, '12,375', ''], ['Vaso', `V-${uid()}`, 900, 500, '24', '']], HEADERS, decimals);
    expect((await cardOf(await list('comma'))).options.map((o: any) => o.label)).toContain('Sí, en kilos');
    const thousands = await list('dot');
    expect([await cardOf(thousands), ...(await rowsOf(a, thousands)).map(codes)]).toEqual([undefined, [], []]);
  });

  /**
   * u5-60 · Como dueño de una quesería que ya vende por kilo, quiero volver a
   * subir mi lista con «10 kg» y elegir «Actualizar», para que queden 10.000 g
   * con su valor correcto y no 10.
   *
   * Pasos en pantalla: Importar → subir la lista → en Revisar, el queso dice
   * «Ya existe» y «10 kg entran como 10.000 g» → «Actualizar» → Importar →
   * en Productos el queso tiene 10.000 g y $210.000 de inventario.
   */
  describe('un producto que la tienda ya lleva en otra unidad (u5-60)', () => {
    const PRICED = [32_000, 21_000] as const;
    const cheese = async (label = 'A') => {
      const store = await createStore(label);
      const sku = `Q-${uid()}`;
      await byHand(store, sku);
      return { store, sku, product: await db().products.findFirstOrThrow({ where: { store_id: store.store_id, sku } }) };
    };
    const listed = (store: SpecStore, sku: string, quantity: string | number, unit = '', [price, cost]: readonly [number | string, number | string] = PRICED, headers = HEADERS, decimals: 'comma' | null = 'comma') =>
      preview(store, 'products', PRODUCT, [[`A mano ${sku}`, sku, price, cost, quantity, unit]], headers, decimals);
    const choose = async (store: SpecStore, p: Preview, choice: 'update' | 'replace' = 'update') => {
      const { revision } = await runOf(p);
      await inStore(store, () => staging.setExistingChoices(p.run.public_id, p.table_id, { revision, choice }));
    };
    const rowOf = async (store: SpecStore, p: Preview) => (await rowsOf(store, p))[0];
    const errorsOf = (row: StagingRowView) => row.issues.filter((i) => i.severity === 'error').map((i) => i.message);
    /** The count the page is going to make, as «antes y después» shows it. */
    const counted = async (p: Preview) => {
      const [row] = await db().import_staging_rows.findMany({ where: { table_id: p.table_id } });
      const stock = row.raw?.shown?.stock;
      return stock ? [stock.before, stock.after] : null;
    };
    const lines = (entries: any[]) =>
      entries.flatMap((e) => e.accounting_entry_lines.map((l: any) => [l.account.code, Number(l.debit_amount), Number(l.credit_amount)])).sort((a, b) => String(a).localeCompare(String(b)));
    /** The same count, made by a person in Inventario → Ajustes. */
    async function countedByHand(quantity_after: number) {
      const { store, sku, product } = await cheese('M');
      const { id: location_id } = await db().inventory_locations.findFirstOrThrow({ where: { store_id: store.store_id } });
      const { id } = await inStore(store, () => app.get(InventoryAdjustmentsService, { strict: false }).createAdjustment({ product_id: product.id, location_id, type: 'count_variance', quantity_after } as any));
      const entries = () =>
        db().accounting_entries.findMany({
          where: { organization_id: store.organization_id, source_type: 'inventory.adjusted', source_id: id },
          include: { accounting_entry_lines: { include: { account: true } } },
        });
      for (let i = 0; i < 100 && (await entries()).length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      return { seen: await seen(store, sku), lines: lines(await entries()) };
    }

    it.each([
      ['update', '10 kg', '', 10_000, ['10 kg entran como 10.000 g.']],
      ['replace', '10 kg', '', 10_000, ['10 kg entran como 10.000 g.']],
      ['update', 10, 'kg', 10_000, ['10 kg entran como 10.000 g.']],
      ['update', '7,5 kg', '', 7_500, ['7,5 kg entran como 7.500 g.']],
      ['replace', '7,5', 'kg', 7_500, ['7,5 kg entran como 7.500 g.']],
      ['update', '500 g', '', 500, []],
      ['replace', 500, 'g', 500, []],
    ] as const)('«%s» con %s %s: queda igual que el mismo conteo hecho a mano, y deshacer lo devuelve', async (choice, quantity, unit, grams, told) => {
      const { store, sku, product } = await cheese();
      const other = await cheese('B');
      const [was, theirs] = [await seen(store, sku), await seen(other.store, other.sku)];
      const p = await listed(store, sku, quantity, unit);
      await choose(store, p, choice);
      const row = await rowOf(store, p);
      expect([row.status, says(row).filter((m) => m.includes(' entran como '))]).toEqual(['warning', told]);
      expect(await counted(p)).toEqual([12_375, grams]);

      expect((await load(store, p)).counters).toMatchObject({ updated: 1 });
      const hand = await countedByHand(grams);
      const now = await seen(store, sku);
      expect(now).toEqual(hand.seen);
      expect(now).toMatchObject({ stock: grams, total: grams, cost: 21, value: grams * 21, price: 32_000, scale: 1_000, stock_unit: 'g', pricing_type: 'weight' });
      expect(lines(await entriesOf(store, p, 1))).toEqual(hand.lines);
      expect(hand.lines.length).toBe(2);

      expect(await undo(store, p)).toBe('reverted');
      expect(await stockOf(product.id)).toBe(12_375);
      expect(await seen(store, sku)).toEqual(was);
      expect(await seen(other.store, other.sku)).toEqual(theirs);
    });

    it.each(['update', 'replace'] as const)('«%s» sin unidad: la fila la pide, no carga, y al escribirla carga', async (choice) => {
      const { store, sku } = await cheese();
      const p = await listed(store, sku, 10);
      await choose(store, p, choice);
      const row = await rowOf(store, p);
      expect([row.status, errorsOf(row)]).toEqual([
        'error',
        ['Este producto lleva su inventario en g y la fila no dice en qué unidad está la cantidad. Escríbela con su unidad, por ejemplo «10 kg» o «10 g».'],
      ]);
      expect(await counted(p)).toBeNull();
      const fixed = await edit(store, p, 0, { stock_quantity: '10 kg' });
      expect([fixed.status, await counted(p)]).toEqual(['warning', [12_375, 10_000]]);
    });

    it('sin unidad no carga nada', async () => {
      const { store, sku } = await cheese();
      const was = await seen(store, sku);
      const p = await listed(store, sku, 10);
      await choose(store, p);
      await load(store, p);
      expect(await seen(store, sku)).toEqual(was);
      expect(await entriesOf(store, p, 0)).toEqual([]);
    });

    it.each([
      ['und', '10', 'und'],
      ['caja', '10', 'caja'],
      ['caja', '2,5', 'caja'],
      ['gal', '10', 'gal'],
      ['L', '10', 'L'],
      ['rollo', '10', 'Rollo'],
    ])('en «%s» no se puede convertir: error que nombra la unidad del producto, y no carga', async (name, quantity, unit) => {
      const { store, sku } = await cheese();
      const was = await seen(store, sku);
      const p = await listed(store, sku, quantity, unit);
      await choose(store, p);
      const row = await rowOf(store, p);
      expect(row.status).toBe('error');
      expect(errorsOf(row)).toEqual([expect.stringContaining(`Este producto lleva su inventario en g y «${name}» no se puede pasar a g.`)]);
      await load(store, p);
      expect(await seen(store, sku)).toEqual(was);
    });

    it('lo que no da gramos enteros y lo que se lee de dos maneras quedan con su error; «1.500 g» solo puede ser mil quinientos', async () => {
      const { store, sku } = await cheese();
      const p = await listed(store, sku, '10,0005 kg');
      await choose(store, p);
      expect(errorsOf(await rowOf(store, p))).toEqual([expect.stringContaining('10,0005 kg no da un número entero de g')]);
      const doubtful = await listed(store, sku, '12,375 kg', '', PRICED, HEADERS, null);
      await choose(store, doubtful);
      expect(errorsOf(await rowOf(store, doubtful))).toEqual([expect.stringContaining('La cantidad puede ser 12,375 o 12.375 kg')]);
      await edit(store, doubtful, 0, { stock_quantity: '12,3750 kg' });
      expect(await counted(doubtful)).toBeNull(); // Son los mismos 12.375 g que ya tiene.
      const grams = await listed(store, sku, '1.500 g');
      await choose(store, grams);
      expect(await counted(grams)).toEqual([12_375, 1_500]);
    });

    it('la cantidad vacía no pide unidad, y 0 es 0 en cualquiera', async () => {
      const { store, sku } = await cheese();
      const p = await listed(store, sku, '', '', [33_000, 21_000]);
      await choose(store, p);
      expect(errorsOf(await rowOf(store, p))).toEqual([]);
      await edit(store, p, 0, { stock_quantity: '0' });
      expect(await counted(p)).toEqual([12_375, 0]);
      await load(store, p);
      expect(await seen(store, sku)).toMatchObject({ stock: 0, price: 33_000 });
    });

    it('un producto por unidades sigue como hoy: «10» y «10 und» son 10', async () => {
      const store = await createStore('A');
      const sku = `V-${uid()}`;
      await inStore(store, () => products.create({ name: `A mano ${sku}`, sku, base_price: 900, cost_price: 500, track_inventory: true, stock_quantity: 7, state: 'active', product_type: 'physical' } as any));
      for (const [quantity, unit, total] of [[10, '', 10], [11, 'und', 11]] as const) {
        const p = await listed(store, sku, quantity, unit, [900, 500]);
        await choose(store, p);
        expect((await rowOf(store, p)).issues.filter((i) => i.field === 'stock_quantity')).toEqual([]);
        await load(store, p);
        expect(await seen(store, sku)).toMatchObject({ stock: total, stock_unit: null, scale: 1, cost: 500 });
      }
    });

    it('el precio: por libra se guarda por kilo; por gramo sin decirlo, la fila lo pregunta', async () => {
      const { store, sku } = await cheese();
      const byPound = await listed(store, sku, '10 kg', '', [17_500, 10_500], ['Producto', 'SKU', 'Precio por lb', 'Costo por lb', 'Cantidad', 'Unidad']);
      await choose(store, byPound);
      expect(says(await rowOf(store, byPound))).toContain('El precio 17.500 por lb se guarda como 35.000 por kg.');
      await load(store, byPound);
      expect(await seen(store, sku)).toMatchObject({ price: 35_000, cost: 21, stock: 10_000, scale: 1_000 });

      const unclear = await listed(store, sku, '500 g', '', [40_000, 21_000]);
      await choose(store, unclear);
      expect(errorsOf(await rowOf(store, unclear))).toEqual([expect.stringContaining('El precio 40.000 puede ser por g, como la cantidad, o por kg, como lo guarda este producto.')]);
    });

    it('un producto que guarda el precio por gramo no toma el del kilo sin decirlo', async () => {
      const { store, sku, product } = await cheese();
      await db().products.update({ where: { id: product.id }, data: { pricing_type: 'unit', price_unit_quantity: 1, base_price: 32 } });
      const same = await listed(store, sku, '10 kg');
      await choose(store, same);
      const row = await rowOf(store, same);
      expect(errorsOf(row)).toEqual([]);
      await load(store, same);
      expect(await seen(store, sku)).toMatchObject({ price: 32, stock: 10_000, cost: 21 });
      const other = await listed(store, sku, '10 kg', '', [35_000, 21_000]);
      await choose(store, other);
      expect(errorsOf(await rowOf(store, other))).toEqual([expect.stringContaining('El precio 35.000 puede ser por kg')]);
    });

    it.each([
      ['update', 'stock_count', 10_000],
      ['upsert', 'stock_count', 10_000],
      ['upsert', 'stock_adjustment', 22_375],
      // §18.4.2: el inventario inicial nunca cambia el de un producto que ya estaba.
      ['upsert', 'initial_stock', 12_375],
    ])('una tabla de «%s» con la cantidad como «%s»: queda en %s g', async (movement, column, grams) => {
      const { store, sku, product } = await cheese();
      const [p] = await previewSheets(store, 'products', [{ fields: PRODUCT, headers: HEADERS, rows: [[`A mano ${sku}`, sku, ...PRICED, '10 kg', '']] }], movement);
      const { column_map } = await db().import_tables.findUniqueOrThrow({ where: { id: p.table_id } });
      await db().import_tables.update({ where: { id: p.table_id }, data: { column_map: column_map.map((c: any) => (c.field === 'stock_quantity' ? { ...c, movement: column } : c)) } });
      expect(says(await rowOf(store, p))).toContain('10 kg entran como 10.000 g.');
      const { results } = await load(store, p);
      expect(results.map((r) => [r.outcome, r.failure_code])).toEqual([['updated', column === 'initial_stock' ? 'stock_not_loaded' : null]]);
      expect(await seen(store, sku)).toMatchObject({ stock: grams, price: 32_000, cost: 21, scale: 1_000, value: grams * 21 });
      expect(await undo(store, p)).toBe('reverted');
      expect(await stockOf(product.id)).toBe(12_375);
    });

    it('si alguien cambia la unidad del producto entre «Revisar» y «Cargar», la fila no entra', async () => {
      const { store, sku, product } = await cheese();
      const p = await listed(store, sku, '10 kg');
      await choose(store, p);
      const kg = await db().units_of_measure.findUniqueOrThrow({ where: { code: 'kg' } });
      await db().products.update({ where: { id: product.id }, data: { stock_uom_id: kg.id, price_unit_quantity: 1 } });
      const was = await seen(store, sku);
      const { counters } = await load(store, p);
      expect(counters.updated ?? 0).toBe(0);
      expect(await seen(store, sku)).toEqual(was);
    });

    it('antes de elegir, «lo que cambia» ya habla en gramos', async () => {
      const { store, sku } = await cheese();
      const p = await listed(store, sku, '10 kg');
      const [record] = await db().import_staging_rows.findMany({ where: { table_id: p.table_id } });
      const detail = await inStore(store, async () =>
        (registry.get('products') as any).describeExisting(
          [{ id: Number(record.id), existing_id: record.existing_id, matched_by: record.matched_by, data: record.data }],
          { tx: prisma, snapshot: { store_id: store.store_id } },
        ),
      );
      expect(detail.get(Number(record.id)).changes.filter((c: any) => c.field === 'stock_quantity')).toEqual([{ field: 'stock_quantity', before: '12375', after: '10000' }]);
    });

    describe('hoja de existencias aparte', () => {
      const sheetOf = async (store: SpecStore, sku: string, movement: string, cells: Cells, fields = ['sku', 'quantity'], headers = ['SKU', 'Cantidad'], decimals: 'comma' | null = 'comma') => {
        const [p] = await previewSheets(store, 'inventory_adjustments', [{ fields, headers, rows: [[sku, ...cells]] }], movement, decimals);
        return p;
      };

      it.each([
        ['stock_count', '10', 10, 'Este producto lleva su inventario en g: la cantidad se lee como 10 g.'],
        ['stock_count', '10 kg', 10_000, '10 kg entran como 10.000 g.'],
        ['stock_count', '7,5 kg', 7_500, '7,5 kg entran como 7.500 g.'],
        ['stock_adjustment', '10', 12_385, 'Este producto lleva su inventario en g: la cantidad se lee como 10 g.'],
        ['stock_adjustment', '10 kg', 22_375, '10 kg entran como 10.000 g.'],
        ['stock_adjustment', '-7,5 kg', 4_875, '-7,5 kg entran como -7.500 g.'],
      ])('%s con «%s»: quedan %s g, dicho antes de confirmar, y deshacer devuelve 12.375', async (movement, quantity, grams, told) => {
        const { store, sku, product } = await cheese();
        const other = await cheese('B');
        const theirs = await seen(other.store, other.sku);
        const p = await sheetOf(store, sku, movement, [quantity]);
        const row = await rowOf(store, p);
        expect([row.status, says(row)]).toEqual(['warning', [told]]);
        await load(store, p);
        const now = await seen(store, sku);
        expect(now).toMatchObject({ stock: grams, total: grams, cost: 21, value: grams * 21 });
        const units = quantity.replace(' kg', '').replace(',', '.');
        expect(await reconciled(p)).toMatchObject({ inventory_units: { file: units, unread: 0, vendix: units }, inventory_value: { file: null, unread: 0, silent: 1 } });
        if (movement === 'stock_count') {
          const hand = await countedByHand(grams);
          expect(now).toEqual(hand.seen);
          expect(lines(await entriesOf(store, p, 1))).toEqual(hand.lines);
        }
        expect(await undo(store, p)).toBe('reverted');
        expect(await stockOf(product.id)).toBe(12_375);
        expect(await seen(other.store, other.sku)).toEqual(theirs);
      });

      it.each([
        ['7,5', 'no dice en qué unidad'],
        ['10 und', '«und» no se puede pasar a g'],
        ['10 caja', '«caja» no se puede pasar a g'],
        ['10,0005 kg', 'no da un número entero de g'],
        ['12,375 kg', 'puede ser 12,375 o 12.375 kg'],
      ])('un conteo de «%s» queda en error con el motivo y no toca las existencias', async (quantity, why) => {
        const { store, sku, product } = await cheese();
        const p = await sheetOf(store, sku, 'stock_count', [quantity], undefined, undefined, null);
        const row = await rowOf(store, p);
        expect([row.status, errorsOf(row)]).toEqual(['error', [expect.stringContaining(why)]]);
        await load(store, p);
        expect(await stockOf(product.id)).toBe(12_375);
      });

      it.each([
        ['junto a un «7,5» escrito como texto', ['7,5']],
        ['sola', []],
      ])('el número 1500 de Excel que se ve «1,500» en «Cantidad (kg)», %s: son 1.500.000 g', async (_name, others) => {
        const { store, sku, product } = await cheese();
        const rows: Cells[] = [[sku, { value: '1500', shown: '1,500' }], ...others.map((quantity): Cells => [`OTRO-${uid()}`, quantity])];
        const [p] = await previewSheets(store, 'inventory_adjustments', [{ fields: ['sku', 'quantity'], headers: ['SKU', 'Cantidad (kg)'], rows }], 'stock_count');
        const row = await rowOf(store, p);
        expect([errorsOf(row), says(row).filter((m) => m.includes(' entran como '))]).toEqual([[], ['1.500 kg entran como 1.500.000 g.']]);
        await load(store, p);
        expect(await stockOf(product.id)).toBe(1_500_000);
      });

      it('la unidad del título y la de su columna también cuentan', async () => {
        const { store, sku } = await cheese();
        const titled = await sheetOf(store, sku, 'stock_count', ['10'], ['sku', 'quantity'], ['SKU', 'Cantidad (kg)']);
        expect(says(await rowOf(store, titled))).toEqual(['10 kg entran como 10.000 g.']);
        const column = await sheetOf(store, sku, 'stock_count', ['10', 'kg'], ['sku', 'quantity', '_unit'], ['SKU', 'Cantidad', 'Unidad']);
        expect(says(await rowOf(store, column))).toEqual(['10 kg entran como 10.000 g.']);
      });

      it('inicial sobre un queso que ya está: no se toca, diga lo que diga la cantidad', async () => {
        const { store, sku, product } = await cheese();
        for (const quantity of ['10', '10 kg', '7,5 kg']) {
          const p = await sheetOf(store, sku, 'initial_stock', [quantity]);
          expect(codes(await rowOf(store, p))).toEqual(['stock_of_existing']);
          await load(store, p);
          expect(await stockOf(product.id)).toBe(12_375);
        }
      });

      it.each([
        ['10', '', 10, 21],
        ['10 kg', '', 10_000, 21],
        ['7,5 kg', '21000', 7_500, 21],
      ])('inicial «%s» (costo «%s») de un queso nuevo del mismo archivo: %s g', async (quantity, cost, grams, unit_cost) => {
        const store = await createStore('A');
        const [sku, other] = [`Q-${uid()}`, `J-${uid()}`];
        const [list, sheet] = await previewSheets(store, 'products', [{ fields: PRODUCT, headers: HEADERS, rows: [['Queso', sku, ...PRICED, '', 'kg'], ['Jamón', other, 40_000, 30_000, '2,5', 'kg']] }], 'create').then(async ([first]) => {
          const tenant = { store_id: store.store_id, organization_id: store.organization_id };
          await answer(store, first, (await cardOf(first)).options[0].value);
          const source = await db().import_sources.findFirstOrThrow({ where: { run_id: first.run.id } });
          const table = await db().import_tables.create({
            data: {
              ...tenant, run_id: first.run.id, source_id: source.id, table_key: 's2', locator: 'Hoja 2', target_key: 'inventory_adjustments', movement: 'initial_stock',
              status: 'ready', layout: 'grid', row_ledger: { first_row: 2, last_row: 2, discarded: [] },
              column_map: ['sku', 'quantity', 'unit_cost'].map((field, column_index) => ({ column_index, header: field, field })),
            },
          });
          const ref = `${source.id}:s2:2`;
          await db().import_staging_rows.create({
            data: { ...tenant, run_id: first.run.id, table_id: table.id, row_ref: ref, row_number: 2, group_key: ref, action: 'create', status: 'valid', data: {}, raw: { cells: [sku, quantity, cost] } },
          });
          await inStore(store, async () => validation.revalidateTable(await runOf(first), table.id));
          return [first, { run: first.run, table_id: table.id, refs: [ref] } as Preview];
        });
        expect(codes(await rowOf(store, sheet))).toContain('sold_by_measure');
        await load(store, list);
        expect(await seen(store, sku)).toMatchObject({ stock_unit: 'g', scale: 1_000, stock: grams, cost: unit_cost, value: grams * unit_cost });
        const units = quantity.replace(' kg', '').replace(',', '.');
        expect(await reconciled(sheet, 1)).toEqual({
          inventory_units: { file: units, unread: 0, vendix: units },
          inventory_value: { file: String(grams * unit_cost), unread: 0, vendix: String(grams * unit_cost) },
        });
      });
    });
  });

  it('una tabla de más de 50.000 filas se busca por partes', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'products', PRODUCT, [['Queso', `Q-${uid()}`, 32_000, 21_000, 3, 'und']], HEADERS);
    const [row] = await db().import_staging_rows.findMany({ where: { table_id: p.table_id } });
    const ids = [...Array.from({ length: 50_000 }, (_, i) => 1_000_000_000 + i), Number(row.id)];
    const anchor = await inStore(a, () => (registry.get('products') as any).validator.loadAnchor(ids, { table_id: Number(p.table_id), run_id: p.run.id }));
    expect(anchor).toEqual({ storeId: a.store_id, runId: p.run.id });
  });
});
