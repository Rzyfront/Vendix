/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('../apply/import-apply.fakes-spec').bullmqDouble());

import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Client } from 'pg';
import type { TestingModule } from '@nestjs/testing';
import * as XLSX from 'xlsx';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { RequestContextService } from '@common/context/request-context.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { RecipesBulkImportHandler } from '../../bulk-import/handlers/recipes-bulk-import.handler';
import { BankAccountsService } from '../../accounting/bank-reconciliation/bank-accounts.service';
import { BankTransactionsService } from '../../accounting/bank-reconciliation/bank-transactions.service';
import { InventoryCostingModule } from '../../inventory/shared/inventory-costing.module';
import { PriceTiersService } from '../../price-tiers/price-tiers.service';
import { PriceTierOverridesImportTarget } from '../adapters/price-tier-overrides.import-target';
import { BankStatementImportTarget, bankStatementGeneratedId, type ParsedBankRow } from '../adapters/bank-statements/bank-statement.import-target';
import { RecipesImportTarget } from '../adapters/bulk-import-target.handler';
import { RecipesImportTargetAdapter } from '../adapters/recipes-import-target.adapter';
import { ImportAnalysisPipeline } from '../analysis/import-analysis-pipeline';
import { ImportAnalyzeProcessor } from '../analysis/import-analyze.processor';
import { ImportTableAnalysisService } from '../analysis/import-table-analysis.service';
import { FakeRedis, FixedPermissions, ManualSignals } from '../apply/import-apply.fakes-spec';
import { bulkImportApp } from '../apply/import-apply.module.fakes-spec';
import { ImportApplyLockService } from '../apply/import-apply-lock.service';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from '../apply/import-apply.providers';
import { ImportApplyRepository } from '../apply/import-apply.repository';
import { ImportApplyRunner } from '../apply/import-apply.runner';
import { ImportSourceArchiveService } from '../archive/import-source-archive.service';
import type { MovementKind } from '../contracts/imports-contract';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { bankStatementParserFactory } from '../extract/tabular/bank-statement.extractor';
import { ImportSourceRemoveService } from '../ingest/import-source-remove.service';
import { ImportsController } from '../imports.controller';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { ImportRunLimitsService } from '../runs/import-run-limits.service';
import { ImportRunsService } from '../runs/import-runs.service';
import { ImportApplyLauncher } from '../staging/import-apply-launcher';
import { ImportRunViewService } from '../staging/import-run-view.service';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import { ImportStagingService } from '../staging/import-staging.service';
import { ImportStagingValidationService } from '../staging/import-staging-validation.service';
import { importPendingAnalysis } from '../staging/staging.types';
import * as splitRules from './import-split.rules';
import { ImportSplitService } from './import-split.service';

/**
 * u2-10 · las dos partes de «Dividir en 2 importaciones», cargadas de verdad
 * (odd/tasks/importador-universal.md §12.1; D6, R8).
 *
 * Como dueño de una tienda con un archivo de más de 50.000 filas, quiero que
 * al cargar sus dos partes quede lo mismo que si cupiera en una, para no
 * revisar a mano si faltó inventario o se repitió un producto.
 *
 * Pasos en pantalla: Importar → Dividir en 2 → cargar la parte 1 → cargar la
 * parte 2 → Productos e Inventario muestran todo una sola vez.
 *
 * The REAL graph over a disposable Postgres. Only the count that asks for the
 * cut is a double: with it, a sheet of a few rows is divided like a big one.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_db_test \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/split/import-split.load.postgres.spec.ts
 */

interface SpecStore {
  organization_id: number;
  store_id: number;
  user_id: number;
}
type Cells = (string | number)[];
interface Sheet {
  target: 'products' | 'inventory_adjustments' | 'price_tier_overrides' | 'recipes' | 'bank_statement';
  movement: MovementKind;
  fields: string[];
  rows: Cells[];
  /** File it comes in, when the import has several. */
  file?: number;
}

const JOB = 'import-apply-u210';
const migration = (name: string) =>
  fs.readFileSync(path.resolve(__dirname, `../../../../../prisma/migrations/${name}/migration.sql`), 'utf8');
/** Indexes that live only in the migrations. */
const INDEXES: string[] = [
  ...(migration('20270315090000_import_gateway_tables_v2').match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? []),
  ...(migration('20270306090100_drop_legacy_org_unique_indexes').match(/CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_[^"]*number[^"]*"[^;]*;/g) ?? []),
];
const PERMISSIONS = [
  'store:imports:use',
  'store:accounting:bank_reconciliation:create',
  ...['products', 'inventory:adjustments', 'price-tiers', 'recipes'].flatMap((m) => [`store:${m}:create`, `store:${m}:update`]),
];

const TAG = `${process.pid}${Date.now().toString(36)}`;
let sequence = 0;
const uid = (): string => `${TAG}${++sequence}`;

const productsSheet = (rows: Cells[]): Sheet => ({
  target: 'products',
  movement: 'create',
  fields: ['name', 'sku', 'parent_sku', 'variant_size', 'base_price', 'cost_price'],
  rows,
});
const stockSheet = (rows: Cells[]): Sheet => ({
  target: 'inventory_adjustments',
  movement: 'initial_stock',
  fields: ['sku', 'quantity', 'unit_cost'],
  rows,
});

// The parts load with O5 (50.000 rows per import).
useImportScope();

describeDestructiveE2E('u2-10 · las dos partes de una importación dividida, cargadas (Postgres)', () => {
  jest.setTimeout(180_000);

  let app: TestingModule;
  let prisma: StorePrismaService;
  let validation: ImportStagingValidationService;
  let runner: ImportApplyRunner;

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
    // Two at a time: «Dividir» gives part 2 the next number of the store.
    const run = await db().import_runs.create({ data: { ...tenant, user_id: store.user_id, number: (sequence += 2), status: 'ready' } });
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
  const see = (store: SpecStore, run: Run) =>
    inStore(store, async () => app.get(ImportRunViewService, { strict: false }).view(await current(run)));
  const rowsOf = (run: Run): Promise<any[]> =>
    db().import_staging_rows.findMany({ where: { run_id: run.id }, orderBy: [{ table_id: 'asc' }, { row_number: 'asc' }] });
  /** «Importar», as the screen sends it: with the revision it shows. */
  const confirm = (store: SpecStore, run: Run, revision: number) =>
    inStore(store, () => app.get(ImportsController, { strict: false }).confirm(run.public_id, { revision } as any));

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
  const load = async (store: SpecStore, run: Run): Promise<void> => {
    await confirm(store, run, (await current(run)).revision);
    expect(await execute(store, run)).toBe('completed');
  };

  /** «Dividir en 2» at the end of the analysis, as if the file had 50.001 rows. */
  async function divide(store: SpecStore, run: Run): Promise<[Run, Run]> {
    const split = app.get(ImportSplitService, { strict: false });
    const split_group_id = randomUUID();
    await db().import_runs.update({ where: { id: run.id }, data: { status: 'analyzing', split_group_id, split_part: 1 } });
    for (const count of ['stagedRows', 'loadRows']) jest.spyOn(split as any, count).mockResolvedValue(50_001);
    expect(await inStore(store, () => split.closeStructure({ id: run.id }))).toMatchObject({ kind: 'split' });
    await db().import_runs.update({ where: { id: run.id }, data: { status: 'ready' } });
    const other = await db().import_runs.findFirstOrThrow({ where: { split_group_id, split_part: 2 } });
    const tables = await db().import_tables.findMany({ where: { run_id: other.id }, orderBy: { id: 'asc' } });
    return [run, { id: other.id, public_id: other.public_id, tables: tables.map((t: any) => t.id) }];
  }

  const productsIn = (store: SpecStore): Promise<any[]> =>
    db().products.findMany({
      where: { store_id: store.store_id },
      include: { product_variants: { orderBy: { sku: 'asc' } } },
      orderBy: { sku: 'asc' },
    });

  beforeAll(async () => {
    assertDisposableDatabase();
    ({ app } = await bulkImportApp([InventoryCostingModule]));
    prisma = app.get(StorePrismaService, { strict: false });
    validation = app.get(ImportStagingValidationService, { strict: false });
    // Targets a later delivery registers in the module.
    const registry = app.get(ImportTargetRegistry, { strict: false });
    if (!registry.has('price_tier_overrides')) registry.register(new PriceTierOverridesImportTarget(prisma, new PriceTiersService(prisma)));
    if (!registry.has('recipes')) registry.register(new RecipesImportTarget(new RecipesImportTargetAdapter(app.get(RecipesBulkImportHandler, { strict: false }), prisma)));
    if (!registry.has('bank_statement')) {
      const accounts = new BankAccountsService(prisma, app.get(FiscalScopeService, { strict: false }));
      registry.register(new BankStatementImportTarget(prisma, new BankTransactionsService(prisma, accounts, bankStatementParserFactory(), {} as any, {} as any), accounts));
    }
    for (const sql of INDEXES) await db().$executeRawUnsafe(sql);
  });

  beforeEach(() => {
    jest.spyOn(app.get(ImportSourceArchiveService, { strict: false }), 'secure').mockResolvedValue([]);
    jest.spyOn(app.get(ImportApplyLauncher, { strict: false }), 'launch').mockResolvedValue(undefined as never);
    runner = new ImportApplyRunner(
      new ImportApplyRepository(),
      new ImportApplyLockService(new FakeRedis() as any),
      app.get(ImportTargetRegistry, { strict: false }),
      new PrismaImportApplyTransactions(prisma),
      new FixedPermissions('all'),
      new ManualSignals(),
      new SystemImportApplyClock(),
    );
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await prisma?.$disconnect();
    await app?.close();
  });

  it('productos en la parte 1 y sus existencias en la 2: entra el inventario completo, con el costo del archivo, y dos «Importar» a la vez cargan una sola vez', async () => {
    const a = await createStore('A');
    const t = uid();
    const run = await review(a, [
      productsSheet([
        [`Camisa ${t}`, `K-${t}`, '', '', 9_000, 4_000],
        [`Camisa ${t}`, `K-${t}-M`, `K-${t}`, 'M', 9_000, 6_000],
        [`Camisa ${t}`, `K-${t}-S`, `K-${t}`, 'S', 9_000, 5_000],
        [`Gorra ${t}`, `G-${t}`, '', '', 9_000, 2_000],
      ]),
      stockSheet([[`G-${t}`, 7, ''], [`K-${t}-S`, 3, ''], [`K-${t}-M`, 2, '']]),
    ]);
    const [part1, part2] = await divide(a, run);
    expect((await rowsOf(part1)).map((r) => r.data.sku)).toEqual([`K-${t}`, `K-${t}-M`, `K-${t}-S`, `G-${t}`]);
    expect(await rowsOf(part2)).toHaveLength(3);
    // 7 × 2.000 + 3 × 5.000 + 2 × 6.000, although the products are in the other part.
    const entry = { applies: true, entries_count: 3, total: '41000.00', without_cost: 0 };
    expect((await see(a, part2)).stock_entry).toMatchObject(entry);

    await expect(confirm(a, part2, (await current(part2)).revision)).rejects.toMatchObject({ errorCode: 'IMPORT_SPLIT_ORDER' });
    await load(a, part1);

    const revalidate = jest.spyOn(validation, 'revalidateTable');
    const { revision } = await current(part2);
    const answers = await Promise.allSettled([confirm(a, part2, revision), confirm(a, part2, revision)]);
    expect(answers.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = answers.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason.getStatus()).toBe(409);
    expect(revalidate).toHaveBeenCalledTimes(1);
    expect((await rowsOf(part2)).map((r) => [r.action, r.status, r.errors ?? []])).toEqual(Array(3).fill(['create', 'valid', []]));
    expect((await see(a, part2)).stock_entry).toMatchObject(entry);
    expect(await execute(a, part2)).toBe('completed');

    const [cap, shirt] = await productsIn(a);
    expect([cap.sku, shirt.sku]).toEqual([`G-${t}`, `K-${t}`]);
    expect(shirt.product_variants.map((v: any) => [v.sku, Number(v.cost_price)])).toEqual([[`K-${t}-M`, 6_000], [`K-${t}-S`, 5_000]]);
    const levels = await db().stock_levels.findMany({ where: { product_id: { in: [cap.id, shirt.id] }, quantity_on_hand: { gt: 0 } } });
    const sold = new Map(levels.map((l: any) => [l.product_variant_id ?? `p${l.product_id}`, Number(l.quantity_on_hand)]));
    expect(sold).toEqual(new Map<unknown, number>([[`p${cap.id}`, 7], [shirt.product_variants[0].id, 2], [shirt.product_variants[1].id, 3]]));
    expect((await see(a, part2)).stock_entry).toMatchObject({ ...entry, created: 3, missing: 0 });
    const entries = await db().accounting_entries.findMany({ where: { organization_id: a.organization_id, source_type: 'inventory.adjusted' } });
    expect(entries.reduce((sum: number, e: any) => sum + Number(e.total_debit), 0)).toBeCloseTo(41_000, 2);
  });

  it('dos hojas de productos: las variantes de la segunda quedan en el producto que creó la parte 1, sin repetirlo', async () => {
    const a = await createStore('A');
    const t = uid();
    const heads = ['A', 'B', 'C'].map((n): Cells => [`Bota ${n} ${t}`, `${n}-${t}`, '', '', 9_000, 4_000]);
    const sizes = ['A', 'B', 'C'].map((n): Cells => [`Bota ${n} ${t}`, `${n}-${t}-38`, `${n}-${t}`, '38', 9_000, 4_500, 2]);
    const sizesSheet = { ...productsSheet(sizes), fields: [...productsSheet([]).fields, 'stock_quantity'] };
    const [part1, part2] = await divide(a, await review(a, [productsSheet(heads), sizesSheet]));
    expect(await rowsOf(part1)).toHaveLength(3);
    expect((await rowsOf(part2)).map((r) => r.data.parent_sku)).toEqual(heads.map((h) => h[1]));

    // Read alone, that sheet had no parent for its variants: with an error until part 1 loads.
    expect((await rowsOf(part2)).map((r) => r.status)).toEqual(['error', 'error', 'error']);
    await load(a, part1);
    const refused = await confirm(a, part2, (await current(part2)).revision).then(() => null, (e) => e);
    expect(refused).toMatchObject({ errorCode: 'IMPORT_RUN_REVISION_CONFLICT' });
    expect(refused.getResponse().details).toMatchObject({ now_loading: 3, new_errors: 0 });
    await load(a, part2);
    const saved = await productsIn(a);
    expect(saved.map((p) => [p.sku, p.product_variants.map((v: any) => [v.sku, Number(v.cost_price)])])).toEqual(heads.map((h) => [h[1], [[`${h[1]}-38`, 4_500]]]));
    const levels = await db().stock_levels.findMany({ where: { product_id: { in: saved.map((p) => p.id) }, quantity_on_hand: { gt: 0 } } });
    expect(levels.map((l: any) => [l.product_variant_id, Number(l.quantity_on_hand)]).sort()).toEqual(saved.map((p) => [p.product_variants[0].id, 2]).sort());
    const outcomes = await db().import_row_outcomes.findMany({ where: { run_id: part2.id } });
    expect(outcomes.map((o: any) => o.outcome)).toEqual(['created', 'created', 'created']);
  });

  it('una parte 2 que nació toda con error: «Guardar archivo» no termina cargando; avisa cuántas entran y el segundo clic las carga', async () => {
    const a = await createStore('A');
    const t = uid();
    await db().price_tiers.create({ data: { store_id: a.store_id, name: 'Mayorista', kind: 'customer_tier', is_active: true } });
    const skus = ['A', 'B', 'C'].map((n) => `${n}-${t}`);
    const run = await review(a, [
      productsSheet(skus.map((sku): Cells => [`Taza ${sku}`, sku, '', '', 9_000, 4_000])),
      { target: 'price_tier_overrides', movement: 'create', fields: ['sku', 'price_tier', 'override_price'], rows: skus.map((sku) => [sku, 'Mayorista', 8_000]) },
    ]);
    const [part1, part2] = await divide(a, run);
    expect((await rowsOf(part2)).map((r) => [r.data.sku, r.status])).toEqual(skus.map((sku) => [sku, 'error']));
    await load(a, part1);

    // The screen still offers only to keep the file.
    expect(await see(a, part2)).toMatchObject({ confirm_mode: 'save_only', can_confirm: true });
    const launch = app.get(ImportApplyLauncher, { strict: false }).launch as unknown as jest.Mock;
    launch.mockClear();
    const accepted = (await current(part2)).revision;
    const error = await confirm(a, part2, accepted).then(() => null, (e) => e);
    expect(error).toMatchObject({ errorCode: 'IMPORT_RUN_REVISION_CONFLICT' });
    expect(error.getResponse().message).toContain('3 filas que no entraban ahora sí se cargarán');
    expect(error.getResponse().details).toMatchObject({ now_loading: 3, new_errors: 0 });
    expect(launch).not.toHaveBeenCalled();
    expect(await current(part2)).toMatchObject({ status: 'ready', confirmed_at: null });
    // What was accepted before is never enough.
    await expect(confirm(a, part2, accepted)).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_REVISION_CONFLICT' });

    const seen = await see(a, part2);
    expect(seen).toMatchObject({ confirm_mode: 'load', can_confirm: true });
    await confirm(a, part2, seen.revision);
    expect(await execute(a, part2)).toBe('completed');
    const prices = await db().product_price_tier_overrides.findMany({ where: { product: { store_id: a.store_id } } });
    expect(prices.map((p: any) => Number(p.override_price))).toEqual([8_000, 8_000, 8_000]);
  });

  it('una receta nunca queda entre las dos partes, aunque sus insumos estén salteados en la hoja', async () => {
    const a = await createStore('A');
    const dishes = ['Hamburguesa', 'Pizza', 'Ensalada'];
    const lines = ['Pan', 'Queso', 'Salsa', 'Sal'].flatMap((component) => dishes.map((dish): Cells => [dish, component, 1]));
    const run = await review(a, [{ target: 'recipes', movement: 'create', fields: ['recipe_product_name', 'component_name', 'quantity'], rows: lines }]);
    const [part1, part2] = await divide(a, run);
    const dishesOf = async (part: Run) => (await rowsOf(part)).map((r) => r.data.recipe_product_name);
    const [first, second] = [await dishesOf(part1), await dishesOf(part2)];
    expect(first.length + second.length).toBe(12);
    expect(second.length).toBeGreaterThan(0);
    for (const dish of dishes) expect([first, second].map((part) => part.filter((d) => d === dish).length).sort()).toEqual([0, 4]);
  });

  it('una hoja que mezcla SKU padre y nombres repetidos se agrupa en cada parte como en la hoja entera', async () => {
    const a = await createStore('A');
    const t = uid();
    const rows = (t: string): Cells[] => [
      [`Bota ${t}`, `P-${t}`, '', '', 9_000, 4_000],
      [`Bota ${t}`, `P-${t}-38`, `P-${t}`, '38', 9_000, 4_000],
      [`Camisa ${t}`, `A1-${t}`, '', 'M', 9_000, 4_000],
      [`Camisa ${t}`, `B7-${t}`, '', 'L', 9_000, 4_000],
      [`Camisa ${t}`, `C9-${t}`, '', 'S', 9_000, 4_000],
      [`Gorra ${t}`, `G1-${t}`, '', '', 9_000, 4_000],
    ];
    const run = await review(a, [productsSheet(rows(t))]);
    const whole = (await rowsOf(run)).map((r) => [r.data.sku, r.action, r.status]);
    const [part1, part2] = await divide(a, run);
    // The only parent SKU stays in part 1.
    expect((await rowsOf(part2)).map((r) => r.data.sku)).toEqual([`B7-${t}`, `C9-${t}`, `G1-${t}`]);
    for (const part of [part1, part2]) {
      for (const table of part.tables) await inStore(a, async () => validation.revalidateTable(await current(part), table));
    }
    expect([...(await rowsOf(part1)), ...(await rowsOf(part2))].map((r) => [r.data.sku, r.action, r.status])).toEqual(whole);

    await load(a, part1);
    await load(a, part2);
    const saved = await productsIn(a);
    // The same sheet in one import, in another store: same products, each with its variants.
    const b = await createStore('B');
    const undivided = await review(b, [productsSheet(rows(t))]);
    await load(b, undivided);
    const tree = (list: any[]) => list.map((p) => [p.sku, p.product_variants.map((v: any) => v.sku)]);
    expect(tree(saved)).toEqual(tree(await productsIn(b)));
    expect(tree(saved)).toContainEqual([`P-${t}`, [`P-${t}-38`]]);
    // The repeated names were never joined: each row still loads, or fails, on its own.
    expect((await rowsOf(part2)).map((r) => r.group_key)).toEqual([...new Set((await rowsOf(part2)).map((r) => r.row_ref))]);
  });

  it('un libro ya leído y una hoja que se puso en «Importar esta hoja»: «Dividir» la lee antes de cortar y las dos partes suman todas las filas', async () => {
    const [a, b] = [await createStore('A'), await createStore('B')];
    const t = uid();
    const header = ['Nombre', 'SKU', 'Precio'];
    const items = (prefix: string, n: number): Cells[] => Array.from({ length: n }, (_, i) => [`Silla ${prefix} ${i} ${t}`, `${prefix}${i}-${t}`, 9_000]);
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([header, ...items('P', 6)]), 'Productos');
    // Left out by the analysis: its rows are not in the preview.
    const left_out = items('C', 4).map(([name, , price]): Cells => [name, price]);
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Activo fijo', 'Valor'], ...left_out]), 'Muebles');
    const body = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    // Each module of this graph gets its own empty S3: the two that read the file get one that has it.
    for (const reader of [ImportAnalysisPipeline, ImportTableAnalysisService] as any[]) {
      app.get(reader, { strict: false }).s3 = { downloadFile: async () => body };
    }
    jest.spyOn(app.get(ImportRunLimitsService, { strict: false }), 'acquireAnalysisSlot').mockResolvedValue(true);

    const tenant = { store_id: a.store_id, organization_id: a.organization_id };
    const created = await db().import_runs.create({ data: { ...tenant, user_id: a.user_id, number: ++sequence, status: 'uploaded' } });
    const run: Run = { id: created.id, public_id: created.public_id, tables: [] };
    const sha256 = createHash('sha256').update(body).digest('hex');
    const source = await db().import_sources.create({
      data: {
        ...tenant, run_id: run.id, file_name: 'libro.xlsx', sha256, size_bytes: body.length, storage_status: 'stored',
        mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        s3_key: `imports/${a.organization_id}/${a.store_id}/${run.public_id}/${sha256}`,
      },
    });
    /** The job «Analizar» and «Dividir» leave in the queue. */
    const analyze = async () => {
      const data = {
        run_id: run.id, public_id: run.public_id, ...a, roles: ['owner'], permissions: PERMISSIONS,
        request_id: `import-run-${run.public_id}`, revision: (await current(run)).revision, enqueued_at: new Date().toISOString(),
      };
      expect(await app.get(ImportAnalyzeProcessor, { strict: false }).process({ data, moveToDelayed: async () => undefined } as any, 'token')).toEqual({ outcome: 'analyzed' });
    };
    const tablesOf = (id: number): Promise<any[]> => db().import_tables.findMany({ where: { run_id: id }, orderBy: { id: 'asc' } });

    await analyze();
    const [read, left] = await tablesOf(run.id);
    expect([read.target_key, read.row_count, left.status, left.row_count]).toEqual(['products', 6, 'unsupported', 0]);
    // The recount after the AI said there are too many rows for one import.
    const row_limit = { rows: 50_001, max: 50_000, split_max: 100_000, can_split: null };
    await db().import_runs.update({ where: { id: run.id }, data: { status: 'needs_input', needs_input_reason: 'decisions', error_detail: { row_limit } } });
    await inStore(a, async () =>
      app.get(ImportStagingDecisionsService, { strict: false }).ensure(await current(run), {
        kind: 'row_limit', table_id: null, impact: 'high', options: [{ value: 'split', label: 'Dividir en 2 importaciones' }], details: row_limit,
      }),
    );
    await inStore(a, async () =>
      app.get(ImportStagingService, { strict: false }).moveTable(run.public_id, left.id, { revision: (await current(run)).revision, target_key: 'products' }),
    );
    expect(await current(run)).toMatchObject({ status: 'needs_input', context: { pending_analysis_sources: [source.id] } });

    const split = app.get(ImportSplitService, { strict: false });
    for (const count of ['stagedRows', 'loadRows']) jest.spyOn(split as any, count).mockResolvedValue(50_001);
    await expect(inStore(b, () => split.requestSplit(run.public_id))).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_NOT_FOUND' });
    await inStore(a, () => split.requestSplit(run.public_id));
    // Nothing was cut: that file is read first.
    const asked = await current(run);
    expect(asked).toMatchObject({ status: 'analyzing', split_part: 1, context: { analysis_sources: [source.id], pending_analysis_sources: [] } });
    expect(await db().import_runs.count({ where: { split_group_id: asked.split_group_id } })).toBe(1);

    await analyze();
    const parts: any[] = await db().import_runs.findMany({ where: { split_group_id: asked.split_group_id }, orderBy: { split_part: 'asc' } });
    expect(parts.map((p) => [p.split_part, p.store_id])).toEqual([[1, a.store_id], [2, a.store_id]]);
    const names = (await Promise.all(parts.map((p) => rowsOf({ ...run, id: p.id })))).map((rows) => rows.map((r) => String(r.raw.cells[0])));
    expect(names.every((part) => part.length > 0)).toBe(true);
    expect(names.flat().sort()).toEqual([...items('P', 6), ...left_out].map((r) => r[0]).sort());
    // Part 1 is not stuck: none of its files waits for an analysis it no longer admits.
    expect(importPendingAnalysis(parts[0])).toEqual([]);
    expect(await see(a, run)).toMatchObject({ status: 'ready', can_confirm: true });
  });

  it('corte en curso y «Nueva importación» en la misma tienda: no espera, y los números no se repiten; la otra tienda sigue con los suyos', async () => {
    const [a, b] = [await createStore('A'), await createStore('B')];
    const t = uid();
    const run = await review(a, [productsSheet(['A', 'B', 'C', 'D'].map((n): Cells => [`Silla ${n} ${t}`, `${n}-${t}`, '', '', 9_000, 4_000]))]);
    const first = (await current(run)).number;
    // «Nueva importación», as the service of the screen writes it.
    const create = (store: SpecStore): Promise<{ number: number }> =>
      (ImportRunsService.prototype as any).createWithNextNumber.call({ prisma }, store.store_id, (number: number) => ({
        number,
        organization_id: store.organization_id,
        user_id: store.user_id,
        status: 'uploaded',
      }));
    // The cut stops halfway: another session holds the table whose count it writes at the end.
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    let cutting: Promise<[Run, Run]> | undefined;
    let created: { number: number } | 'waits';
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM import_tables WHERE id = $1 FOR UPDATE', [String(run.tables[0])]);
      cutting = divide(a, run);
      cutting.catch(() => undefined);
      for (let i = 0; ; i++) {
        const { rows } = await holder.query(
          `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
        );
        if (rows.length) break;
        if (i > 200) throw new Error('the cut never reached the table');
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const pending = create(a);
      created = await Promise.race([pending, new Promise<'waits'>((resolve) => setTimeout(() => resolve('waits'), 5_000))]);
      await holder.query('COMMIT');
      await pending;
    } finally {
      await holder.end();
    }
    const [, part2] = await cutting;
    expect(created).toMatchObject({ number: first + 1 });
    expect((await current(part2)).number).toBe(first + 2);
    expect((await create(a)).number).toBe(first + 3);
    expect((await create(b)).number).toBe(1);
    const numbers = (await db().import_runs.findMany({ where: { store_id: a.store_id } })).map((r: any) => r.number);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(Math.min(...numbers)).toBeGreaterThan(0);
  });

  // ─── u5-35 ────────────────────────────────────────────────────────────────

  /**
   * Como dueño de una tienda que pagó dos veces lo mismo el mismo día, quiero
   * dividir un extracto grande y ver los dos pagos en Bancos al cargar las dos
   * partes.
   */
  describe('extracto dividido: los movimientos iguales sin identificador del banco', () => {
    const FIELDS = ['transaction_date', 'description', 'debit'];
    const statement = (rows: Cells[]): Sheet => ({ target: 'bank_statement', movement: 'bank_statement', fields: FIELDS, rows });
    const other = (n: number): Cells => [`${String(n).padStart(2, '0')}/12/2026`, `Compra ${n}`, 1_000 + n];
    const TWICE: Cells = ['05/12/2026', 'Pago arriendo', 90_000];

    const account = async (store: SpecStore): Promise<number> =>
      (
        await db().bank_accounts.create({
          data: {
            organization_id: store.organization_id, store_id: store.store_id, name: 'Banco', account_number: `9${sequence++}${Date.now()}`,
            bank_name: 'Banco', opening_balance: 0, current_balance: 0, status: 'active',
          },
        })
      ).id;
    const saved = async (accountId: number): Promise<string[]> =>
      (await db().bank_transactions.findMany({ where: { bank_account_id: accountId } })).map((t: any) => t.external_id).sort();
    /** The ids of the whole file: the k-th identical row takes the ordinal k. */
    const idsInOrder = (accountId: number, rows: Cells[]): string[] => {
      const seen = new Map<string, number>();
      return rows.map(([date, description, amount]) => {
          const key = `${date}|${description}|${amount}`;
          seen.set(key, (seen.get(key) ?? 0) + 1);
          const parsed = {
            date: String(date).split('/').reverse().join('-'), description, amount, type: 'debit', reference: null,
          } as unknown as ParsedBankRow;
          return bankStatementGeneratedId(accountId, parsed, seen.get(key) as number);
        });
    };
    const idsOf = (accountId: number, rows: Cells[]): string[] => idsInOrder(accountId, rows).sort();

    it.each([
      ['en una hoja', false, false],
      ['en una hoja, con las filas de la parte 1 ya borradas', false, true],
      ['en dos hojas', true, false],
      ['en dos hojas, con las filas de la parte 1 ya borradas', true, true],
    ])('uno a cada lado de la mitad (%s): se cargan los dos, con los identificadores del archivo entero; recargarlo → 0 nuevos', async (_name, sheets, purged) => {
      const [a, b] = [await createStore('A'), await createStore('B')];
      const [mine, foreign] = [await account(a), await account(b)];
      const rows = [other(1), TWICE, other(2), other(3), TWICE, other(4)];
      const book = sheets ? [statement(rows.slice(0, 3)), statement(rows.slice(3))] : [statement(rows)];
      const [part1, part2] = await divide(a, await review(a, book));
      const names = async (part: Run) => (await rowsOf(part)).map((r) => r.data.description);
      const [first, second] = [await names(part1), await names(part2)];
      expect([...first, ...second].sort()).toEqual(rows.map((r) => r[1]).sort());
      expect(second.length).toBeGreaterThan(0);

      await load(a, part1);
      if (purged) await db().import_staging_rows.deleteMany({ where: { run_id: part1.id } });
      await load(a, part2);
      expect(await saved(mine)).toEqual(idsOf(mine, rows));
      expect([first, second].map((part) => part.filter((d) => d === TWICE[1]).length).sort()).toEqual([0, 2]);

      // The same file whole: nothing new.
      const again = await review(a, book);
      expect((await rowsOf(again)).map((r) => r.action)).toEqual(rows.map(() => 'skip'));
      await load(a, again);
      expect(await saved(mine)).toHaveLength(rows.length);
      // The other store loads its own.
      await load(b, await review(b, book));
      expect(await saved(foreign)).toEqual(idsOf(foreign, rows));
    });

    /** «No importar esta hoja». */
    const leaveOut = async (run: Run, index: number): Promise<Run> => {
      await db().import_tables.update({ where: { id: run.tables[index] }, data: { status: 'skipped' } });
      return run;
    };
    const LOADS = [other(1), other(2), other(3), TWICE];

    it.each([
      ['después', 1, false],
      ['después, con las filas de la parte 1 ya borradas', 1, true],
      ['antes', 0, false],
      ['antes, con las filas de la parte 1 ya borradas', 0, true],
    ])('una hoja omitida con un movimiento igual (%s): los mismos identificadores que sin dividir; recargar → 0 nuevos', async (_name, out, purged) => {
      const [a, b] = [await createStore('A'), await createStore('B')];
      const [mine, foreign] = [await account(a), await account(b)];
      const sheets = out === 0 ? [[TWICE], LOADS] : [LOADS, [TWICE]];
      const book = sheets.map(statement);
      const idsLoaded = (id: number) => {
        const all = idsInOrder(id, sheets.flat());
        return (out === 0 ? all.slice(1) : all.slice(0, -1)).sort();
      };
      const [part1, part2] = await divide(a, await leaveOut(await review(a, book), out));
      expect((await rowsOf(part2)).filter((r) => r.data.description === TWICE[1])).toHaveLength(2);
      expect((await rowsOf(part1)).length + (await rowsOf(part2)).length).toBe(5);
      // Left out in part 2 too, and outside what each part counts.
      const omitted = await db().import_tables.findMany({ where: { run_id: part2.id, status: 'skipped' } });
      expect(omitted.map((t: any) => t.row_count)).toEqual([1]);
      expect(await current(part2)).toMatchObject({ row_count: 2, table_count: 1 });

      await load(a, part1);
      if (purged) await db().import_staging_rows.deleteMany({ where: { run_id: part1.id } });
      await load(a, part2);
      expect(await saved(mine)).toEqual(idsLoaded(mine));

      const again = await leaveOut(await review(a, book), out);
      const live = again.tables[out === 0 ? 1 : 0];
      expect((await rowsOf(again)).filter((r) => r.table_id === live).map((r) => r.action)).toEqual(LOADS.map(() => 'skip'));
      await load(a, again);
      expect(await saved(mine)).toHaveLength(LOADS.length);
      // The other store, without dividing: the same ones.
      await load(b, await leaveOut(await review(b, book), out));
      expect(await saved(foreign)).toEqual(idsLoaded(foreign));
    });

    it('una fila de la parte 2 corregida, igual a la de una hoja omitida que va después: el identificador del archivo entero', async () => {
      const a = await createStore('A');
      const mine = await account(a);
      const sheet = [other(1), other(2), other(3), ['05/12/2026', 'Pago ariendo', 90_000] as Cells];
      const [part1, part2] = await divide(a, await leaveOut(await review(a, [statement(sheet), statement([TWICE])]), 1));
      const typo = (await rowsOf(part2)).find((r) => r.data.description === 'Pago ariendo');
      await db().import_staging_rows.update({ where: { id: typo.id }, data: { raw: { cells: TWICE.map(String) } } });
      await inStore(a, async () => validation.revalidateTable(await current(part2), part2.tables[0]));
      await load(a, part1);
      await load(a, part2);
      expect(await saved(mine)).toEqual(idsOf(mine, LOADS));
    });

    it('una fila de la parte 2 que al corregirla queda igual a una de la parte 1 también se carga', async () => {
      const a = await createStore('A');
      const mine = await account(a);
      const rows = [TWICE, other(1), other(2), ['05/12/2026', 'Pago ariendo', 90_000] as Cells];
      const [part1, part2] = await divide(a, await review(a, [statement(rows)]));
      const typo = (await rowsOf(part2)).find((r) => r.data.description === 'Pago ariendo');
      await db().import_staging_rows.update({ where: { id: typo.id }, data: { raw: { cells: TWICE.map(String) } } });
      await inStore(a, async () => validation.revalidateTable(await current(part2), part2.tables[0]));
      await load(a, part1);
      await load(a, part2);
      expect(await saved(mine)).toEqual(idsOf(mine, [TWICE, other(1), other(2), TWICE]));
    });

    it('un extracto donde todo es el mismo movimiento no se divide, y dice el motivo', async () => {
      const a = await createStore('A');
      await account(a);
      const run = await review(a, [statement([TWICE, TWICE, TWICE, TWICE])]);
      const split_group_id = randomUUID();
      await db().import_runs.update({ where: { id: run.id }, data: { status: 'analyzing', split_group_id, split_part: 1 } });
      const split = app.get(ImportSplitService, { strict: false });
      for (const count of ['stagedRows', 'loadRows']) jest.spyOn(split as any, count).mockResolvedValue(50_001);
      expect(await inStore(a, () => split.closeStructure({ id: run.id }))).toMatchObject({
        kind: 'row_limit',
        row_limit: { can_split: false, reason: expect.stringContaining('sin separar registros que van juntos') },
      });
      expect(await db().import_runs.count({ where: { split_group_id } })).toBe(1);
    });
  });

  const answerOf = (error: any) => ({ code: error.errorCode, ...error.getResponse().details });

  it('agregar un archivo → 409 → «Analizar» → «Dividir»: las dos partes suman las filas de los dos archivos', async () => {
    const [a, b] = [await createStore('A'), await createStore('B')];
    const t = uid();
    const controller = app.get(ImportsController, { strict: false });
    const split = app.get(ImportSplitService, { strict: false });
    const csv = (prefix: string, n: number) =>
      Buffer.from(['Nombre,SKU,Precio', ...Array.from({ length: n }, (_, i) => `Silla ${prefix}${i} ${t},${prefix}${i}-${t},9000`)].join('\n'));
    const files = [csv('P', 6), csv('Q', 4)];
    const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex');
    // Each module of this graph gets its own empty S3: the two that read the files get one that has them.
    for (const reader of [ImportAnalysisPipeline, ImportTableAnalysisService] as any[]) {
      app.get(reader, { strict: false }).s3 = { downloadFile: async (key: string) => files.find((f) => key.endsWith(sha(f))) };
    }
    jest.spyOn(app.get(ImportRunLimitsService, { strict: false }), 'acquireAnalysisSlot').mockResolvedValue(true);

    const tenant = { store_id: a.store_id, organization_id: a.organization_id };
    const created = await db().import_runs.create({ data: { ...tenant, user_id: a.user_id, number: ++sequence, status: 'uploaded' } });
    const run: Run = { id: created.id, public_id: created.public_id, tables: [] };
    const upload = (body: Buffer, name: string, row_count_estimate: number | null = null) =>
      db().import_sources.create({
        data: {
          ...tenant, run_id: run.id, file_name: name, sha256: sha(body), size_bytes: body.length, storage_status: 'stored', mime: 'text/csv', row_count_estimate,
          s3_key: `imports/${a.organization_id}/${a.store_id}/${run.public_id}/${sha(body)}`,
        },
      });
    const work = async () => {
      const data = {
        run_id: run.id, public_id: run.public_id, ...a, roles: ['owner'], permissions: PERMISSIONS,
        request_id: `import-run-${run.public_id}`, revision: (await current(run)).revision, enqueued_at: new Date().toISOString(),
      };
      expect(await app.get(ImportAnalyzeProcessor, { strict: false }).process({ data, moveToDelayed: async () => undefined } as any, 'token')).toEqual({ outcome: 'analyzed' });
    };
    const state = async () => {
      const r = await current(run);
      return [r.status, r.needs_input_reason, r.split_part, r.error_detail?.row_limit?.can_split];
    };

    const first = await upload(files[0], 'uno.csv');
    await work();
    // Doubles: that file has 50.001 rows, and with the other one the preview holds them all.
    await db().import_sources.update({ where: { id: first.id }, data: { row_count_estimate: 50_001 } });
    for (const count of ['stagedRows', 'loadRows']) jest.spyOn(split as any, count).mockResolvedValue(50_005);
    const row_limit = { rows: 50_001, max: 50_000, split_max: 100_000, can_split: null };
    const second = await upload(files[1], 'dos.csv', 4);
    await db().import_runs.update({
      where: { id: run.id },
      data: { status: 'needs_input', needs_input_reason: 'decisions', error_detail: { row_limit }, context: { pending_analysis_sources: [second.id] } },
    });

    const refused = await inStore(a, () => split.requestSplit(run.public_id)).then(() => null, (e) => e);
    expect(answerOf(refused)).toMatchObject({ code: 'IMPORT_RUN_STATE_CONFLICT', reason: 'pending_analysis' });
    expect(await state()).toEqual(['needs_input', 'decisions', null, null]);

    const analyze = async (store: SpecStore) => controller.analyze(run.public_id, { revision: (await current(run)).revision } as any);
    await expect(inStore(b, () => analyze(b))).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_NOT_FOUND' });
    await inStore(a, () => analyze(a));
    await work();
    // It stops at the cap, and offers «Dividir».
    expect(await state()).toEqual(['needs_input', 'decisions', null, null]);

    await inStore(a, () => split.requestSplit(run.public_id));
    await work();
    const { split_group_id } = await current(run);
    const parts: any[] = await db().import_runs.findMany({ where: { split_group_id }, orderBy: { split_part: 'asc' } });
    expect(parts.map((p) => [p.split_part, p.store_id, p.status])).toEqual([[1, a.store_id, 'ready'], [2, a.store_id, 'ready']]);
    const skus = await Promise.all(parts.map(async (p) => (await rowsOf({ ...run, id: p.id })).map((r) => String(r.raw.cells[1]))));
    expect(skus.every((part) => part.length > 0)).toBe(true);
    expect(skus.flat().sort()).toEqual([...Array.from({ length: 6 }, (_, i) => `P${i}-${t}`), ...Array.from({ length: 4 }, (_, i) => `Q${i}-${t}`)].sort());
  });

  it('corte imposible → quitar el archivo que lo impedía → «Dividir»: las dos partes suman todas las filas que quedan', async () => {
    const [a, b] = [await createStore('A'), await createStore('B')];
    const t = uid();
    await db().price_tiers.create({ data: { store_id: a.store_id, name: 'Mayorista', kind: 'customer_tier', is_active: true } });
    const skus = Array.from({ length: 6 }, (_, i) => `S${i}-${t}`);
    const run = await review(a, [
      { ...productsSheet(Array.from({ length: 10 }, (_, i): Cells => [`Taza ${i} ${t}`, `T${i}-${t}`, '', '', 9_000, 4_000])), file: 1 },
      { target: 'price_tier_overrides', movement: 'create', fields: ['sku', 'price_tier', 'override_price'], rows: skus.map((sku) => [sku, 'Mayorista', 8_000]), file: 2 },
    ]);
    const [products, prices] = await db().import_sources.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } });
    // Doubles: a part admits 8 rows, and each count says the thousands those rows stand for.
    const plan = splitRules.planImportSplit;
    jest.spyOn(splitRules, 'planImportSplit').mockImplementation((tables, parents) => plan(tables, parents, 8));
    const split = app.get(ImportSplitService, { strict: false });
    for (const count of ['stagedRows', 'loadRows']) jest.spyOn(split as any, count).mockResolvedValue(90_000);
    jest.spyOn(app.get(ImportSourceRemoveService, { strict: false }) as any, 'stagedLeft').mockResolvedValue(60_000);
    for (const [source, table, row_count_estimate, row_count] of [[products, run.tables[0], 30_000, 10], [prices, run.tables[1], 60_000, 6]] as const) {
      await db().import_sources.update({ where: { id: source.id }, data: { lane: 'fast', format_class: 'sheet', row_count_estimate } });
      await db().import_tables.update({ where: { id: table }, data: { row_count } });
    }
    const row_limit = { rows: 90_000, max: 50_000, split_max: 100_000, can_split: null };
    await db().import_runs.update({ where: { id: run.id }, data: { status: 'needs_input', needs_input_reason: 'decisions', error_detail: { row_limit } } });

    const refused = await inStore(a, () => split.requestSplit(run.public_id)).then(() => null, (e) => e);
    expect(answerOf(refused)).toMatchObject({
      code: 'IMPORT_RUN_ROW_LIMIT', row_limit: { can_split: false, reason: 'La tabla Productos sola tiene 10 filas y no se puede partir' },
    });
    const marked = await current(run);
    expect(marked).toMatchObject({ status: 'needs_input', split_part: 1 });

    const controller = app.get(ImportsController, { strict: false });
    const removal = async () => controller.removeSource(run.public_id, String(products.id), String((await current(run)).revision));
    await expect(inStore(b, removal)).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_NOT_FOUND' });
    await inStore(a, removal);
    expect((await current(run)).error_detail.row_limit).toMatchObject({ rows: 60_000, can_split: null });

    await inStore(a, () => split.requestSplit(run.public_id));
    const parts: any[] = await db().import_runs.findMany({ where: { split_group_id: marked.split_group_id }, orderBy: { split_part: 'asc' } });
    expect(parts.map((p) => [p.split_part, p.store_id])).toEqual([[1, a.store_id], [2, a.store_id]]);
    const left = await Promise.all(parts.map(async (p) => (await rowsOf({ ...run, id: p.id })).map((r) => r.data.sku)));
    expect(left.map((part) => part.length)).toEqual([3, 3]);
    expect(left.flat().sort()).toEqual([...skus].sort());
  });
});
