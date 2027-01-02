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
import { FakeRedis, FixedPermissions, ManualSignals } from '../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../apply/import-apply-lock.service';
import { bulkImportApp } from '../apply/import-apply.module.fakes-spec';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from '../apply/import-apply.providers';
import { ImportApplyRepository } from '../apply/import-apply.repository';
import { ImportApplyRunner } from '../apply/import-apply.runner';
import type { ImportTargetKey } from '../contracts/imports-contract';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { ImportRunViewService, type StagingRowView } from '../staging/import-run-view.service';
import { ImportStagingService } from '../staging/import-staging.service';
import { ImportStagingValidationService } from '../staging/import-staging-validation.service';

/**
 * u6-20 · crear lo nuevo y mostrar los repetidos sin tocarlos
 * (odd/tasks/importador-universal.md §18.4.1; R21-3 = C, R21-4 = A, R21-6 = A).
 *
 * Como dueño de una tienda con 50 productos, quiero subir mi lista de 80 y
 * que se creen los 50 que me faltan, para no duplicar los otros 30 ni perder
 * su precio o su inventario.
 *
 * Pasos en pantalla: Importar → subir la lista → Revisar: 50 filas nuevas y
 * 30 «Ya existe», cada una con su motivo («mismo código de barras 770…») y lo
 * que cambiaría → Importar. En Productos hay 100 y los 50 de antes siguen igual.
 *
 * The REAL `BulkImportModule` graph (staging, targets and writers) and the
 * real runner over a disposable Postgres; doubles only for Redis, queues and
 * permissions.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_db_test \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/match/import-existing.postgres.spec.ts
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

const JOB = 'import-apply-u620';
const migration = (name: string) => fs.readFileSync(path.resolve(__dirname, `../../../../../prisma/migrations/${name}/migration.sql`), 'utf8');
const INDEXES: string[] = [
  ...(migration('20270315090000_import_gateway_tables_v2').match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? []),
  ...(migration('20270306090100_drop_legacy_org_unique_indexes').match(/CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_[^"]*number[^"]*"[^;]*;/g) ?? []),
];
const PERMISSIONS = [
  'store:imports:use',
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

describeDestructiveE2E('u6-20 · repetidos: se crea lo nuevo y lo que existe no se toca (Postgres)', () => {
  jest.setTimeout(120_000);

  let app: TestingModule;
  let prisma: StorePrismaService;
  let staging: ImportStagingService;
  let validation: ImportStagingValidationService;
  let view: ImportRunViewService;
  let runner: ImportApplyRunner;

  const db = () => prisma.withoutScope() as any;
  const inStore = <T>(store: SpecStore, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated({ ...store, is_super_admin: false, is_owner: true, roles: ['owner'], permissions: PERMISSIONS } as any, fn);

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
    return out;
  }

  /** The file read and validated, as «Revisar» shows it. `fields` are its columns. */
  const preview = async (store: SpecStore, target_key: ImportTargetKey, fields: string[], rows: Cells[]): Promise<Preview> =>
    (await previewSheets(store, target_key, fields, [rows]))[0];

  /** One file with several sheets of the same module. */
  async function previewSheets(store: SpecStore, target_key: ImportTargetKey, fields: string[], sheets: Cells[][], movement = 'create'): Promise<Preview[]> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await db().import_runs.create({ data: { ...tenant, user_id: store.user_id, number: ++sequence, status: 'ready' } });
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'lista.xlsx', sha256: 'a'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    const out: Preview[] = [];
    for (const [index, rows] of sheets.entries()) out.push(await addSheet(store, run, source.id, target_key, fields, rows, index + 1, movement));
    return out;
  }

  async function addSheet(store: SpecStore, run: any, source_id: number, target_key: ImportTargetKey, fields: string[], rows: Cells[], sheet: number, movement = 'create'): Promise<Preview> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const table = await db().import_tables.create({
      data: {
        ...tenant,
        run_id: run.id,
        source_id,
        table_key: `s${sheet}`,
        locator: `Hoja ${sheet}`,
        target_key,
        movement,
        status: 'ready',
        layout: 'grid',
        column_map: fields.map((field, column_index) => ({
          column_index,
          header: field,
          field,
          ...(field === 'stock_quantity' ? { movement: 'initial_stock' } : {}),
        })),
      },
    });
    const refs = rows.map((_, i) => `${source_id}:s${sheet}:${i + 2}`);
    await db().import_staging_rows.createMany({
      data: rows.map((cells, i) => ({
        ...tenant,
        run_id: run.id,
        table_id: table.id,
        row_ref: refs[i],
        row_number: i + 2,
        group_key: refs[i],
        action: 'create',
        status: 'valid',
        data: {},
        raw: { cells: cells.map(String) },
      })),
    });
    await inStore(store, () => validation.revalidateTable(run, table.id));
    return { run, table_id: table.id, refs };
  }

  const current = (p: Preview) => db().import_runs.findUniqueOrThrow({ where: { id: p.run.id } });
  const page = async (store: SpecStore, p: Preview, query: Record<string, unknown> = {}) =>
    inStore(store, async () => view.rowsPage(await current(p), p.table_id, query as any));
  const rowsOf = async (store: SpecStore, p: Preview): Promise<StagingRowView[]> => (await page(store, p)).rows;
  const tableOf = async (store: SpecStore, p: Preview) => (await inStore(store, async () => view.view(await current(p)))).tables[0];
  const edit = async (store: SpecStore, p: Preview, row: number, cells: Record<string, string | null>) => {
    const { revision } = await current(p);
    return (await inStore(store, () => staging.editRow(p.run.public_id, p.table_id, p.refs[row], { revision, cells }))).row as StagingRowView;
  };
  const exclude = async (store: SpecStore, p: Preview, row: number, excluded: boolean) => {
    const { revision } = await current(p);
    await inStore(store, () => staging.setRowExcluded(p.run.public_id, p.table_id, p.refs[row], revision, excluded));
  };

  /** «Importar»: the run through the real job. */
  async function load(store: SpecStore, p: Preview) {
    await db().import_runs.update({ where: { id: p.run.id }, data: { status: 'queued', apply_job_id: JOB, confirmed_revision: 0 } });
    const job: any = {
      run_id: p.run.id,
      public_id: p.run.public_id,
      ...store,
      roles: ['owner'],
      permissions: PERMISSIONS,
      request_id: `import-run-${p.run.public_id}`,
      kind: 'confirm',
      queued_attempts: 0,
      enqueued_at: new Date().toISOString(),
    };
    const outcome = await inStore(store, () => runner.execute(job, JOB));
    const run = await current(p);
    // How a load with nothing left to create ends is the job of u6-21.
    if ((run.counters as any).created > 0) expect(outcome).toBe('completed');
    const items: any[] = await db().import_run_items.findMany({ where: { run_id: p.run.id }, orderBy: { id: 'asc' } });
    return { counters: run.counters as Record<string, number>, items };
  }

  const states = (rows: StagingRowView[]) => rows.map((r) => (r.match && 'by' in r.match ? `skip:${r.match.by}` : r.action));
  const codes = (row: StagingRowView) => row.issues.map((i) => i.code);
  const cell = (row: StagingRowView, column: string) => row.cells.find((c) => c.column === column);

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

  /** Everything of the products a load could touch, dates included. */
  const photo = async (ids: number[]) =>
    JSON.stringify(
      await db().products.findMany({
        where: { id: { in: ids } },
        include: { product_variants: true, stock_levels: true, product_categories: true, product_tax_assignments: true, product_images: true },
        orderBy: { id: 'asc' },
      }),
    );

  beforeAll(async () => {
    assertDisposableDatabase();
    ({ app } = await bulkImportApp());
    prisma = app.get(StorePrismaService, { strict: false });
    staging = app.get(ImportStagingService, { strict: false });
    validation = app.get(ImportStagingValidationService, { strict: false });
    view = app.get(ImportRunViewService, { strict: false });
    for (const sql of INDEXES) await db().$executeRawUnsafe(sql);
    const role = { name: 'customer', organization_id: null, is_system_role: true };
    if (!(await db().roles.findFirst({ where: role }))) await db().roles.create({ data: role });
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

  afterAll(async () => {
    await prisma?.$disconnect();
    await app?.close();
  });

  // ─── Aceptación ─────────────────────────────────────────────────────────

  it('50 productos en la tienda y una lista de 80 que incluye 30: se crean 50 y los 30 quedan idénticos', async () => {
    const a = await createStore('A');
    const old: any[] = [];
    for (let i = 0; i < 50; i += 1) old.push(await product(a, { barcode: barcode() }));
    const location = await db().inventory_locations.findFirstOrThrow({ where: { store_id: a.store_id } });
    await db().stock_levels.createMany({
      data: old.map((p) => ({ product_id: p.id, location_id: location.id, quantity_on_hand: 7, quantity_available: 7, quantity_reserved: 0 })),
    });
    const before = await photo(old.map((p) => p.id));
    const list: Cells[] = [
      ...old.slice(0, 30).map((p) => [p.name, p.barcode, 9_999, 40]),
      ...Array.from({ length: 50 }, (_, i) => [`Nuevo ${uid()}`, barcode(), 2_000 + i, 3]),
    ];
    const p = await preview(a, 'products', ['name', 'barcode', 'base_price', 'stock_quantity'], list);

    expect(await tableOf(a, p)).toMatchObject({
      counts: { total: 80, create: 50, skip: 30, error: 0 },
      existing: { existing: 30, possible: 0, other_store: 0 },
    });
    const repeated = await page(a, p, { match: 'existing' });
    expect(repeated.total).toBe(30);
    // «Con dudas» does not repeat them (u5-03a).
    expect((await page(a, p, { status: 'warning' })).total).toBeGreaterThanOrEqual(30);
    expect((await page(a, p, { status: 'warning', match: 'none' })).rows.filter((row) => row.match)).toEqual([]);
    for (const [i, row] of repeated.rows.entries()) {
      expect(row.match).toEqual({ by: 'barcode', value: old[i].barcode, existing_id: old[i].id, label: old[i].name });
      expect(row.issues.map((x) => x.message).join()).toContain(`mismo código de barras ${old[i].barcode}`);
      expect(row.changes).toEqual([
        { field: 'base_price', before: '1000', after: '9999' },
        { field: 'stock_quantity', before: '7', after: '40' },
      ]);
    }

    const { counters, items } = await load(a, p);
    expect(counters).toMatchObject({ created: 50, updated: 0, skipped: 30, errors: 0 });
    expect(items.filter((i) => i.entity === 'products')).toHaveLength(50);
    // 50 products and the stock of each one; nothing is an update.
    expect(items.map((i) => i.action).sort()).toEqual([...Array(50).fill('created'), ...Array(50).fill('stock_set')]);
    expect(await photo(old.map((x) => x.id))).toBe(before);
    expect(await db().products.count({ where: { store_id: a.store_id } })).toBe(100);
  });

  it('50 productos con código de barras y sin SKU se crean con su aviso; repetir la lista no crea ninguno', async () => {
    const a = await createStore('A');
    const list: Cells[] = Array.from({ length: 50 }, (_, i) => [`Barra ${uid()}`, barcode(), 1_000 + i]);
    const fields = ['name', 'barcode', 'base_price'];
    const p = await preview(a, 'products', fields, list);
    const rows = await rowsOf(a, p);
    for (const [i, row] of rows.entries()) {
      expect(row).toMatchObject({ action: 'create', status: 'warning' });
      expect(codes(row)).toContain('derived_key');
      expect(cell(row, '@sku')).toEqual({ column: '@sku', value: list[i][1], derived: true });
    }
    expect((await load(a, p)).counters).toMatchObject({ created: 50, errors: 0 });
    const saved = await db().products.findMany({ where: { store_id: a.store_id } });
    expect(saved).toHaveLength(50);
    expect(saved.every((x: any) => x.sku === x.barcode)).toBe(true);

    const again = await preview(a, 'products', fields, list);
    expect(new Set(states(await rowsOf(a, again)))).toEqual(new Set(['skip:barcode']));
    expect(await inStore(a, async () => view.view(await current(again)))).toMatchObject({ confirm_mode: 'save_only' });
    expect((await load(a, again)).counters).toMatchObject({ created: 0, skipped: 50, errors: 0 });
    expect(await db().products.count({ where: { store_id: a.store_id } })).toBe(50);
  });

  it('20 proveedores con NIT y sin código se crean con el NIT sin su dígito; repetir la lista no crea ninguno', async () => {
    const a = await createStore('A');
    const list: Cells[] = Array.from({ length: 20 }, () => [`Proveedor ${uid()}`, nit()]);
    const fields = ['name', 'tax_id'];
    const p = await preview(a, 'suppliers', fields, list);
    const rows = await rowsOf(a, p);
    expect(rows.every((r) => r.action === 'create' && codes(r).includes('derived_key'))).toBe(true);
    expect(cell(rows[0], '@code')).toMatchObject({ value: list[0][1], derived: true });
    // There is no code column to map: the NIT covers it and «Importar» is on.
    const ready = await inStore(a, async () => view.view(await current(p)));
    expect(ready).toMatchObject({ confirm_mode: 'load', missing_permissions: [], can_confirm: true });
    expect((await load(a, p)).counters).toMatchObject({ created: 20, errors: 0 });
    const saved = await db().suppliers.findMany({ where: { organization_id: a.organization_id } });
    expect(saved.map((s: any) => s.code).sort()).toEqual(list.map((r) => r[1]).sort());

    // The same NITs with their separators and verification digit.
    const { computeNitDv } = await import('@common/utils/nit.util');
    const typed = list.map(([name, id]) => [name, `${String(id).replace(/(\d{3})(\d{3})(\d{3})/, '$1.$2.$3')}-${computeNitDv(String(id))}`]);
    const again = await preview(a, 'suppliers', fields, typed);
    expect(new Set(states(await rowsOf(a, again)))).toEqual(new Set(['skip:nit']));
    expect((await load(a, again)).counters).toMatchObject({ created: 0, skipped: 20 });
    expect(await db().suppliers.count({ where: { organization_id: a.organization_id } })).toBe(20);
  });

  it('un NIT con su dígito de verificación pegado da el código sin ese dígito', async () => {
    const a = await createStore('A');
    const { computeNitDv } = await import('@common/utils/nit.util');
    const [one, two, three] = [nit(), nit(), nit()];
    const glued = (id: string) => `${id}${computeNitDv(id)}`;
    const p = await preview(a, 'suppliers', ['name', 'document_type', 'tax_id'], [
      ['Uno', '', glued(one)],
      ['Dos', 'NIT', glued(two)],
      ['Tres', 'CC', glued(three)],
    ]);
    expect((await rowsOf(a, p)).map((r) => cell(r, '@code')?.value)).toEqual([one, two, glued(three)]);
    await db().suppliers.create({ data: { organization_id: a.organization_id, name: 'Otro', code: one, tax_id: one } });
    const again = await preview(a, 'suppliers', ['name', 'tax_id'], [['Uno', glued(one)]]);
    expect(states(await rowsOf(a, again))).toEqual(['skip:nit']);
  });

  // ─── Llaves que faltan (R21-4) ──────────────────────────────────────────

  it('sin SKU ni código de barras, y sin código ni NIT: error que pide completarlo, y al escribirlo la fila se crea', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'products', ['name', 'base_price'], [[`Sin llave ${uid()}`, 1_000]]);
    expect((await rowsOf(a, p))[0]).toMatchObject({
      action: 'error',
      issues: [{ field: 'sku', code: 'required', message: 'Falta el SKU del producto. Escribe su SKU o su código de barras.' }],
    });
    const sku = `S-${uid()}`;
    expect(await edit(a, p, 0, { '@sku': sku })).toMatchObject({ action: 'create', status: 'valid' });
    await load(a, p);
    expect(await db().products.count({ where: { store_id: a.store_id, sku } })).toBe(1);

    const s = await preview(a, 'suppliers', ['name'], [[`Sin NIT ${uid()}`]]);
    expect((await rowsOf(a, s))[0]).toMatchObject({ action: 'error', issues: [{ field: 'code', message: 'Falta el código del proveedor. Escribe su código o su NIT.' }] });
    expect(await edit(a, s, 0, { '@code': 'PRV-1' })).toMatchObject({ action: 'create' });
  });

  it('el SKU derivado se compara como cualquier llave: si otro producto lo usa, la fila ya existe', async () => {
    const a = await createStore('A');
    const code = barcode();
    const other = await product(a, { sku: code });
    const p = await preview(a, 'products', ['name', 'barcode', 'base_price'], [[`Otro ${uid()}`, code, 500]]);
    expect((await rowsOf(a, p))[0].match).toMatchObject({ by: 'sku', value: code, existing_id: other.id });
  });

  it('una celda de SKU vacía muestra el valor derivado y lo que escribe la persona manda', async () => {
    const a = await createStore('A');
    const code = barcode();
    const p = await preview(a, 'products', ['name', 'sku', 'barcode', 'base_price'], [[`Vacía ${uid()}`, '', code, 500]]);
    const [row] = await rowsOf(a, p);
    expect(cell(row, '1')).toEqual({ column: '1', value: code, derived: true });
    const edited = await edit(a, p, 0, { '1': 'MIO-1' });
    expect(cell(edited, '1')).toEqual({ column: '1', value: 'MIO-1' });
    expect(codes(edited)).not.toContain('derived_key');
  });

  // ─── Cada llave y el nombre ─────────────────────────────────────────────

  it('productos: SKU, código de barras, los de sus variantes, archivado, nombre con y sin código y llaves cruzadas', async () => {
    const a = await createStore('A');
    const one = await product(a, { name: 'Café Águila', sku: 'CAF-1', barcode: barcode() });
    const two = await product(a, { sku: 'CAF-2' });
    const gone = await product(a, { sku: 'CAF-9', state: 'archived' });
    const variantCode = barcode();
    await db().product_variants.create({ data: { product_id: two.id, sku: 'CAF-2-XL', barcode: variantCode, stock_quantity: 0 } });
    const p = await preview(
      a,
      'products',
      ['name', 'sku', 'barcode', 'base_price'],
      [
        ['x1', ' caf-1 ', '', 1],
        ['x2', 'N-2', one.barcode, 1],
        ['x3', 'CAF-2-xl', '', 1],
        ['x4', 'N-4', variantCode, 1],
        ['x5', 'CAF-9', '', 1],
        ['cafe  AGUILA', '', '', 1],
        ['CAFÉ águila', 'N-7', '', 1],
        ['x8', 'CAF-2', one.barcode, 1],
      ],
    );
    const rows = await rowsOf(a, p);
    expect(states(rows)).toEqual(['skip:sku', 'skip:barcode', 'skip:sku', 'skip:barcode', 'skip:sku', 'skip:name', 'create', 'error']);
    expect(rows.slice(0, 6).map((r) => (r.match as any).existing_id)).toEqual([one.id, one.id, two.id, two.id, gone.id, one.id]);
    expect(rows[4].issues[0].message).toContain('archivado');
    expect(codes(rows[5])).toEqual(['possible_duplicate']);
    expect(codes(rows[6])).toEqual(['same_name_exists']);
    expect(codes(rows[7])).toContain('match_conflict');
    expect((await page(a, p, { match: 'possible' })).total).toBe(1);

    const before = await photo([one.id, two.id, gone.id]);
    expect((await load(a, p)).counters).toMatchObject({ created: 1, updated: 0, skipped: 6 });
    expect(await photo([one.id, two.id, gone.id])).toBe(before);

    // Correcting the code evaluates the row again.
    const q = await preview(a, 'products', ['name', 'sku', 'base_price'], [['x1', 'CAF-1', 1]]);
    expect(await edit(a, q, 0, { '1': `N-${uid()}` })).toMatchObject({ action: 'create', status: 'valid', issues: [] });
    expect(states([await edit(a, q, 0, { '1': 'CAF-2' })])).toEqual(['skip:sku']);
  });

  it('el código de barras de una presentación de venta no se carga, y el texto dice que ya lo usa una presentación de ese producto', async () => {
    const a = await createStore('P');
    const own = await product(a, { name: 'Gaseosa 400 ml', sku: 'GAS-1' });
    const code = barcode();
    const tier = await db().price_tiers.create({ data: { store_id: a.store_id, name: 'Caja x12', kind: 'sale_unit' } });
    await db().product_price_tier_assignments.create({ data: { product_id: own.id, price_tier_id: tier.id, store_id: a.store_id, barcode: code } });
    const p = await preview(a, 'products', ['name', 'sku', 'barcode', 'base_price'], [['Gaseosa caja', 'GAS-12', code, 1]]);
    const [row] = await rowsOf(a, p);
    expect(row.status).toBe('error');
    expect(row.issues.find((i) => i.code === 'barcode_in_use')?.message).toBe(
      'El código de barras ya está en uso por una presentación de venta del producto "Gaseosa 400 ml" de esta tienda',
    );
    await load(a, p);
    expect(await db().products.count({ where: { store_id: a.store_id, sku: 'GAS-12' } })).toBe(0);
  });

  it('la única variante que coincide tiene llaves de dos productos: error en todo el grupo y 0 creados', async () => {
    const a = await createStore('V');
    await product(a, { sku: 'CRU-1' });
    const two = await product(a, { sku: 'CRU-2', barcode: barcode() });
    const p = await preview(
      a,
      'products',
      ['name', 'sku', 'barcode', 'base_price', 'parent_sku', 'attributes'],
      [
        ['Camiseta', 'CAM', '', 10, '', ''],
        ['Camiseta M', 'CAM-M', '', 10, 'CAM', 'Talla:M'],
        ['Camiseta L', 'CRU-1', two.barcode, 10, 'CAM', 'Talla:L'],
      ],
    );
    expect((await rowsOf(a, p)).map((r) => r.status)).toEqual(['error', 'error', 'error']);
    await load(a, p);
    expect(await db().products.count({ where: { store_id: a.store_id } })).toBe(2);
  });

  it('una variante nueva de un producto que ya existe no se carga, y el producto no cambia', async () => {
    const a = await createStore('A');
    const shirt = await product(a, { name: 'Camisa', sku: 'CAM' });
    await db().product_variants.create({ data: { product_id: shirt.id, sku: 'CAM-S', attributes: { Talla: 'S' }, stock_quantity: 0 } });
    const before = await photo([shirt.id]);
    const p = await preview(
      a,
      'products',
      ['name', 'sku', 'parent_sku', 'variant_size', 'base_price'],
      [
        ['Camisa XL', 'CAM-XL', 'CAM', 'XL', 1],
        ['Pantalón', 'PAN', '', '', 1],
        ['Pantalón S', 'PAN-S', 'PAN', 'S', 1],
      ],
    );
    const rows = await rowsOf(a, p);
    expect(states(rows)).toEqual(['skip:sku', 'create', 'create']);
    expect(rows[0].issues[0].message).toContain('es una variante de un producto que ya tienes');
    expect(rows[0].changes).toEqual(expect.arrayContaining([{ field: 'variant_size', before: null, after: 'XL' }]));
    const { items } = await load(a, p);
    expect(items.map((i) => i.entity).sort()).toEqual(['product_variants', 'products']);
    expect(await photo([shirt.id])).toBe(before);

    // The parent changes: its variants are evaluated again with it.
    const again = await preview(
      a,
      'products',
      ['name', 'sku', 'parent_sku', 'variant_size', 'base_price'],
      [['Bota', 'BOT', '', '', 1], ['Bota 40', 'BOT-40', 'BOT', '40', 1]],
    );
    await edit(a, again, 0, { '1': 'CAM' });
    await edit(a, again, 1, { '2': 'CAM' });
    expect(states(await rowsOf(a, again))).toEqual(['skip:sku', 'skip:sku']);
    await edit(a, again, 0, { '1': 'BOT' });
    await edit(a, again, 1, { '2': 'BOT' });
    expect(states(await rowsOf(a, again))).toEqual(['create', 'create']);
  });

  it('clientes: documento y correo en toda la organización, nombre en la tienda, y llaves cruzadas', async () => {
    const a = await createStore('A');
    const doc = String(10_000_000 + ++sequence);
    const ana = await customer(a, { first_name: 'Ana', last_name: 'Ruiz', document_type: 'CC', document_number: doc, phone: '3001112233' });
    const beto = await customer(a, { first_name: 'Beto', last_name: '-', email: `beto-${uid()}@harness.test`, state: 'archived' });
    const p = await preview(
      a,
      'customers',
      ['first_name', 'last_name', 'document_type', 'document_number', 'email', 'phone'],
      [
        ['Otra', 'Persona', 'CC', doc, '', '+57 300 111 2233'],
        ['Otro', 'Nombre', '', '', beto.email.toUpperCase(), ''],
        ['ANA', '  ruiz', '', '', '', ''],
        ['Ana', 'Ruiz', 'CC', `9${doc}`, '', ''],
        ['Beto', '', '', '', '', ''],
        ['Cruce', 'X', 'CC', doc, beto.email, ''],
      ],
    );
    const rows = await rowsOf(a, p);
    expect(states(rows)).toEqual(['skip:document', 'skip:email', 'skip:name', 'create', 'skip:name', 'error']);
    expect(rows.map((r) => (r.match as any)?.existing_id)).toEqual([ana.id, beto.id, ana.id, undefined, beto.id, undefined]);
    expect(rows[0].changes).toEqual([
      { field: 'first_name', before: 'Ana', after: 'Otra' },
      { field: 'last_name', before: 'Ruiz', after: 'Persona' },
    ]);
    expect(codes(rows[3])).toEqual(['same_name_exists']);
    const photoOf = () => db().users.findMany({ where: { id: { in: [ana.id, beto.id] } }, orderBy: { id: 'asc' } });
    const before = await photoOf();
    expect((await load(a, p)).counters).toMatchObject({ created: 1, updated: 0, skipped: 4 });
    expect(await photoOf()).toEqual(before);
  });

  it('proveedores: código, NIT con o sin dígito de verificación, nombre, archivado y llaves cruzadas', async () => {
    const a = await createStore('A');
    const id = nit();
    const mk = (data: any) => db().suppliers.create({ data: { organization_id: a.organization_id, ...data } });
    const one = await mk({ name: 'Distribuidora Ñandú', code: 'D-1', tax_id: id });
    const two = await mk({ name: 'Archivada', code: 'D-2', state: 'archived' });
    const { computeNitDv } = await import('@common/utils/nit.util');
    const p = await preview(
      a,
      'suppliers',
      ['name', 'code', 'tax_id'],
      [
        ['x', 'd-1', ''],
        ['x', 'N-2', `${id}-${computeNitDv(id)}`],
        ['x', 'D-2', ''],
        ['DISTRIBUIDORA  ñandú', '', ''],
        ['Distribuidora Ñandú', 'N-5', ''],
        ['x', 'D-2', id],
      ],
    );
    const rows = await rowsOf(a, p);
    expect(states(rows)).toEqual(['skip:code', 'skip:nit', 'skip:code', 'skip:name', 'create', 'error']);
    expect(rows.map((r) => (r.match as any)?.existing_id)).toEqual([one.id, one.id, two.id, one.id, undefined, undefined]);
  });

  it('proveedor persona natural: su NIT es su cédula más el dígito, y no se crea otra vez lo escriba como lo escriba', async () => {
    const { computeNitDv } = await import('@common/utils/nit.util');
    const cedula = () => String(70_000_000 + ((Date.now() + ++sequence * 7919) % 9_000_000));
    const withDv = (id: string) => `${id.replace(/(\d{2})(\d{3})(\d{3})/, '$1.$2.$3')}-${computeNitDv(id)}`;
    const glued = (id: string) => `${id}${computeNitDv(id)}`;
    const cases: [stored: string, type: string | null, file: string][] = [
      ['dv', 'NIT', 'bare'],
      ['bare', 'CC', 'dv'],
      ['dv', null, 'bare'],
      ['glued', 'NIT', 'bare'],
      ['bare', null, 'dv'],
      ['bare', 'NIT', 'glued'],
    ];
    const write = (how: string, id: string) => (how === 'dv' ? withDv(id) : how === 'glued' ? glued(id) : id);
    const a = await createStore('A');
    const ids: number[] = [];
    const list: Cells[] = [];
    for (const [stored, document_type, file] of cases) {
      const id = cedula();
      const saved = await db().suppliers.create({
        data: { organization_id: a.organization_id, name: `Taller ${uid()}`, code: `P-${uid()}`, tax_id: write(stored, id), document_type },
      });
      ids.push(saved.id);
      list.push([`Jose ${uid()}`, write(file, id)]);
    }
    const p = await preview(a, 'suppliers', ['name', 'tax_id'], list);
    const rows = await rowsOf(a, p);
    expect(states(rows)).toEqual(cases.map(() => 'skip:nit'));
    expect(rows.map((r) => (r.match as any).existing_id)).toEqual(ids);
    expect(rows.flatMap(codes)).not.toContain('tax_id_other_supplier');
    // The document is the same: it is not one of the changes.
    expect(rows.flatMap((r) => r.changes ?? []).map((c) => c.field)).not.toContain('tax_id');
    expect((await load(a, p)).counters).toMatchObject({ created: 0, skipped: cases.length });
    expect(await db().suppliers.count({ where: { organization_id: a.organization_id } })).toBe(cases.length);
  });

  it('dos listas del importador, una con código y NIT con dígito y otra solo con la cédula: la segunda no crea nada', async () => {
    const { computeNitDv } = await import('@common/utils/nit.util');
    const a = await createStore('A');
    const id = String(71_000_000 + ++sequence);
    const first = await preview(a, 'suppliers', ['name', 'code', 'tax_id'], [['Taller Pepe', 'P1', `${id}-${computeNitDv(id)}`]]);
    expect((await load(a, first)).counters).toMatchObject({ created: 1 });
    const second = await preview(a, 'suppliers', ['name', 'tax_id'], [['Jose Perez', id]]);
    expect(states(await rowsOf(a, second))).toEqual(['skip:nit']);
    expect((await load(a, second)).counters).toMatchObject({ created: 0, skipped: 1 });
  });

  it('el proveedor persona natural que aparece entre la vista previa y la carga también se omite', async () => {
    const { computeNitDv } = await import('@common/utils/nit.util');
    const a = await createStore('A');
    const id = String(72_000_000 + ++sequence);
    const p = await preview(a, 'suppliers', ['name', 'tax_id'], [['Jose Perez', id]]);
    expect(states(await rowsOf(a, p))).toEqual(['create']);
    await db().suppliers.create({ data: { organization_id: a.organization_id, name: 'Taller Pepe', code: 'P1', tax_id: `${id}-${computeNitDv(id)}`, document_type: 'NIT' } });
    expect((await load(a, p)).counters).toMatchObject({ created: 0, skipped: 1 });
  });

  it('el aviso del código derivado de una cédula dice «documento», y con el guion no arrastra el dígito', async () => {
    const { computeNitDv } = await import('@common/utils/nit.util');
    const a = await createStore('A');
    const id = String(73_000_000 + ++sequence);
    const p = await preview(a, 'suppliers', ['name', 'document_type', 'tax_id'], [['Jose', 'CC', `${id}-${computeNitDv(id)}`]]);
    const [row] = await rowsOf(a, p);
    expect(cell(row, '@code')).toMatchObject({ value: id, derived: true });
    expect(row.issues.find((i) => i.code === 'derived_key')?.message).toContain(`se usará su documento ${id}`);
  });

  it('dos filas nuevas con el mismo NIT y códigos distintos se crean con aviso; al corregir una, el aviso se va de las dos', async () => {
    const a = await createStore('A');
    const id = nit();
    const p = await preview(a, 'suppliers', ['name', 'code', 'tax_id'], [
      ['Sede norte', 'P1', id],
      ['Sede sur', '', id],
      ['Otro', 'P3', nit()],
    ]);
    const rows = await rowsOf(a, p);
    expect(states(rows)).toEqual(['create', 'create', 'create']);
    expect(rows.map((r) => codes(r).includes('tax_id_repeated_in_file'))).toEqual([true, true, false]);
    expect(rows[0].issues.find((i) => i.code === 'tax_id_repeated_in_file')?.message).toContain('La fila 3 trae el mismo NIT');
    await exclude(a, p, 1, true);
    expect(codes((await rowsOf(a, p))[0])).toEqual([]);
    await exclude(a, p, 1, false);
    expect(codes((await rowsOf(a, p))[0])).toEqual(['tax_id_repeated_in_file']);
    await edit(a, p, 1, { '2': nit() });
    expect((await rowsOf(a, p)).flatMap(codes)).not.toContain('tax_id_repeated_in_file');
    await edit(a, p, 1, { '2': id });
    expect((await load(a, p)).counters).toMatchObject({ created: 3, errors: 0 });
  });

  it('cliente persona natural: la cédula guardada y el NIT del archivo son el mismo cliente', async () => {
    const { computeNitDv } = await import('@common/utils/nit.util');
    const a = await createStore('A');
    const id = String(74_000_000 + ++sequence);
    const ana = await customer(a, { document_type: 'CC', document_number: id });
    const p = await preview(a, 'customers', ['first_name', 'document_type', 'document_number'], [
      ['Uno', 'NIT', `${id}-${computeNitDv(id)}`],
      ['Dos', '', `${id}-${computeNitDv(id)}`],
      ['Tres', 'CE', id],
    ]);
    const rows = await rowsOf(a, p);
    expect(states(rows)).toEqual(['skip:document', 'skip:document', 'create']);
    expect((rows[0].match as any).existing_id).toBe(ana.id);
  });

  // ─── Homónimos dentro del archivo (R21-6) ───────────────────────────────

  it.each([
    ['en la misma página', 0],
    ['en páginas distintas', 30],
  ])('dos «María» sin documento ni correo, %s: la vista previa decide y la carga hace lo mismo', async (_where, between) => {
    const fields = ['first_name', 'last_name', 'email', 'phone'];
    const others: Cells[] = Array.from({ length: between }, (_, i) => ['Relleno', `${uid()} ${i}`, '', '']);
    const cases: [string, string, string[], number][] = [
      ['300 111 2233', '+57 301 999 8877', ['create', 'create'], 2],
      ['300 111 2233', '573001112233', ['create', 'skip:name'], 1],
      ['300 111 2233', '', ['create', 'skip:name'], 1],
      ['', '', ['create', 'skip:name'], 1],
    ];
    for (const [first, second, expected, created] of cases) {
      const a = await createStore('A');
      const p = await preview(a, 'customers', fields, [['María', 'Gómez', '', first], ...others, ['MARIA', 'gomez', '', second]]);
      const rows = await rowsOf(a, p);
      const pair = [rows[0], rows[rows.length - 1]];
      expect(states(pair)).toEqual(expected);
      if (created === 1) expect(pair[1].match).toEqual({ by: 'name', same_file_row: p.refs[0] });
      else expect(codes(pair[1])).toContain('same_name_in_file');
      const { counters } = await load(a, p);
      expect(counters).toMatchObject({ created: created + between, skipped: 2 - created, errors: 0 });
      const saved = await db().users.findMany({ where: { organization_id: a.organization_id, first_name: { in: ['María', 'Maria'] } }, orderBy: { id: 'asc' } });
      expect(saved).toHaveLength(created);
      // The digits decide; what is saved keeps the writing of the row.
      if (first) expect(saved[0].phone).toBe(first);
      if (created === 2) expect(saved[1].phone).toBe(second);
    }
  });

  it('un homónimo del archivo se vuelve a evaluar al escribir su teléfono o su correo, y al excluir la primera fila', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'customers', ['first_name', 'email', 'phone'], [['María', '', '3001112233'], ['María', '', '3001112233'], ['María', '', '']]);
    expect(states(await rowsOf(a, p))).toEqual(['create', 'skip:name', 'skip:name']);
    expect(states([await edit(a, p, 1, { '2': '3024445566' })])).toEqual(['create']);
    expect(states(await rowsOf(a, p))).toEqual(['create', 'create', 'skip:name']);
    expect(states([await edit(a, p, 2, { '1': `m-${uid()}@harness.test` })])).toEqual(['create']);
    await edit(a, p, 1, { '2': '3001112233' });
    await edit(a, p, 2, { '1': '' });
    expect(states(await rowsOf(a, p))).toEqual(['create', 'skip:name', 'skip:name']);
    await exclude(a, p, 0, true);
    expect((await rowsOf(a, p)).map((r) => (r.excluded ? 'excluded' : r.action))).toEqual(['excluded', 'create', 'skip']);
    await exclude(a, p, 0, false);
    expect(states(await rowsOf(a, p))).toEqual(['create', 'skip:name', 'skip:name']);
    await edit(a, p, 0, { '0': 'Lucía' });
    expect(states(await rowsOf(a, p))).toEqual(['create', 'create', 'skip:name']);
  });

  it('un homónimo escrito en otro alfabeto también se vuelve a evaluar al editar la primera fila', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'customers', ['first_name', 'phone'], [['李 娜', ''], ['李 娜', '']]);
    expect(states(await rowsOf(a, p))).toEqual(['create', 'skip:name']);
    await edit(a, p, 0, { '0': '王 芳' });
    expect(states(await rowsOf(a, p))).toEqual(['create', 'create']);
  });

  it('dos «María» en dos hojas del mismo archivo: la segunda es «Posible repetido» y se crea una sola', async () => {
    const fields = ['first_name', 'last_name', 'email', 'phone'];
    const a = await createStore('A');
    const [one, two] = await previewSheets(a, 'customers', fields, [
      [['Relleno', uid(), '', ''], ['María', 'Gómez', '', '300 111 2233']],
      [['MARIA', 'gomez', '', '+57 300 111 2233'], ['María', 'Gómez', '', '3029998877']],
    ]);
    expect(states(await rowsOf(a, one))).toEqual(['create', 'create']);
    const second = await rowsOf(a, two);
    expect(states(second)).toEqual(['skip:name', 'create']);
    expect(second[0].match).toEqual({ by: 'name', same_file_row: one.refs[1] });
    expect(second[0].issues[0].message).toContain('Posible repetido de la fila 3 de «Hoja 1»');
    expect(second[1].issues.map((i) => i.message)).toEqual(['La fila 3 de «Hoja 1» tiene el mismo nombre con otro teléfono: se crean las dos.']);
    expect((await load(a, one)).counters).toMatchObject({ created: 3, skipped: 1, errors: 0 });
    expect(await db().users.count({ where: { organization_id: a.organization_id, first_name: { in: ['María', 'MARIA', 'Maria'] } } })).toBe(2);
  });

  it('las hojas siguientes se vuelven a evaluar al editar, excluir, omitir o cambiar de módulo la hoja anterior', async () => {
    const a = await createStore('A');
    const fields = ['first_name', 'email', 'phone'];
    const [one, two, three] = await previewSheets(a, 'customers', fields, [
      [['María', '', '3001112233']],
      [['María', '', '']],
      [['María', '', '3001112233'], ['María', '', '3024445566']],
    ]);
    const all = async () => [states(await rowsOf(a, one)), states(await rowsOf(a, two)), states(await rowsOf(a, three))].flat();
    const decided = ['create', 'skip:name', 'skip:name', 'create'];
    expect(await all()).toEqual(decided);
    // Editing a row of the first sheet.
    await edit(a, one, 0, { '0': 'Lucía' });
    expect(await all()).toEqual(['create', 'create', 'skip:name', 'skip:name']);
    await edit(a, one, 0, { '0': 'María' });
    expect(await all()).toEqual(decided);
    expect(codes((await rowsOf(a, three))[1])).toEqual(['same_name_in_file']);
    // Excluding it.
    await exclude(a, one, 0, true);
    expect((await all()).slice(1)).toEqual(['create', 'skip:name', 'skip:name']);
    await exclude(a, one, 0, false);
    expect(await all()).toEqual(decided);
    // Leaving the whole sheet out, and bringing it back.
    const move = async (target_key: string | null) => {
      const { revision } = await current(one);
      await inStore(a, () => staging.moveTable(one.run.public_id, one.table_id, { revision, target_key } as any));
    };
    await move(null);
    expect((await all()).slice(1)).toEqual(['create', 'skip:name', 'skip:name']);
    await move('customers');
    expect(await all()).toEqual(decided);
    // Moving it to another module.
    await move('suppliers');
    expect((await all()).slice(1)).toEqual(['create', 'skip:name', 'skip:name']);
  });

  it('dos archivos de la misma importación también comparan repetidos y homónimos entre sí (M11)', async () => {
    const a = await createStore('A');
    // Customers: homonym across two files names the first file.
    const p = await preview(a, 'customers', ['first_name', 'phone'], [['María', '3001112233']]);
    const other = await db().import_sources.create({
      data: { store_id: a.store_id, organization_id: a.organization_id, run_id: p.run.id, file_name: 'otra.xlsx', sha256: 'b'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    const q = await addSheet(a, p.run, other.id, 'customers', ['first_name', 'phone'], [['María', '3001112233']], 1);
    const qRows = await rowsOf(a, q);
    expect(states(qRows)).toEqual(['skip:name']);
    expect(qRows[0].issues[0].message).toContain('del archivo «lista.xlsx»');

    // Products: duplicate SKU across two files is flagged on the second file.
    const prodA = await preview(a, 'products', ['name', 'sku', 'base_price'], [['Café', 'CAF-X1', 1000]]);
    const otherProd = await db().import_sources.create({
      data: { store_id: a.store_id, organization_id: a.organization_id, run_id: prodA.run.id, file_name: 'sede_sur.xlsx', sha256: 'c'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    const prodB = await addSheet(a, prodA.run, otherProd.id, 'products', ['name', 'sku', 'base_price'], [['Café sur', 'CAF-X1', 1200]], 1);
    const prodBRows = await rowsOf(a, prodB);
    expect(codes(prodBRows[0])).toContain('sku_repeated_in_file');

    // Suppliers: duplicate NIT across two files is flagged on the second file.
    const supNit = nit();
    const supA = await preview(a, 'suppliers', ['name', 'tax_id'], [['Prov Norte', supNit]]);
    const otherSup = await db().import_sources.create({
      data: { store_id: a.store_id, organization_id: a.organization_id, run_id: supA.run.id, file_name: 'prov_sur.xlsx', sha256: 'd'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    const supB = await addSheet(a, supA.run, otherSup.id, 'suppliers', ['name', 'tax_id'], [['Prov Sur', supNit]], 1);
    const supBRows = await rowsOf(a, supB);
    expect(codes(supBRows[0])).toContain('tax_id_repeated_in_file');
  });

  // ─── Tiendas y organizaciones ───────────────────────────────────────────

  it('un cliente de otra tienda de la organización: la respuesta no trae su nombre, su id ni sus valores', async () => {
    const a = await createStore('A');
    const b = await createStore('B', a.organization_id);
    const doc = String(70_000_000 + ++sequence);
    const secret = await customer(b, { first_name: 'Secreta', last_name: 'Reservada', document_type: 'CC', document_number: doc, phone: '3209998877' });
    const p = await preview(a, 'customers', ['first_name', 'document_type', 'document_number', 'email'], [['Fila', 'CC', doc, ''], ['Fila', '', '', secret.email], ['Secreta Reservada', '', '', '']]);
    const result = await page(a, p);
    expect(result.rows[0].match).toEqual({ by: 'document', other_store: true });
    expect(result.rows[1].match).toEqual({ by: 'email', other_store: true });
    expect(result.rows[0]).not.toHaveProperty('changes');
    expect(result.rows[0].issues[0].message).toBe('Ya existe en otra tienda de tu organización. Elige «Actualizar» para agregarlo a esta tienda, sin cambiar sus datos.');
    const answer = JSON.stringify(result.rows.slice(0, 2));
    for (const hidden of ['Secreta', 'Reservada', '3209998877', `:${secret.id}`]) expect(answer).not.toContain(hidden);
    // The name is only compared inside the store: it would tell who is in the other one.
    expect(result.rows[2].action).toBe('create');
    expect(await tableOf(a, p)).toMatchObject({ existing: { existing: 0, possible: 0, other_store: 2 } });
    expect((await page(a, p, { match: 'other_store' })).total).toBe(2);
    expect((await load(a, p)).counters).toMatchObject({ created: 1, skipped: 2 });
    expect(await db().store_users.count({ where: { store_id: a.store_id, user_id: secret.id } })).toBe(0);
  });

  it('llaves cruzadas con un cliente archivado de otra tienda: error sin su id y sin proponer un movimiento apagado', async () => {
    const a = await createStore('A');
    const b = await createStore('B', a.organization_id);
    const doc = String(60_000_000 + ++sequence);
    const secret = await customer(b, { first_name: 'Secreta', document_type: 'CC', document_number: doc, state: 'archived' });
    const mine = await customer(a, { first_name: 'Propio' });
    const p = await preview(a, 'customers', ['first_name', 'document_type', 'document_number', 'email'], [['Cruce', 'CC', doc, mine.email]]);
    const [row] = await rowsOf(a, p);
    expect(row).toMatchObject({ action: 'error', status: 'error' });
    expect(row).not.toHaveProperty('match');
    expect(codes(row)).toContain('match_conflict');
    expect(row.issues.map((i) => i.message).join()).not.toContain('Crear o actualizar');
    for (const hidden of ['Secreta', `:${secret.id}`]) expect(JSON.stringify(row)).not.toContain(hidden);
    expect((await db().import_staging_rows.findFirstOrThrow({ where: { table_id: p.table_id } })).existing_id).toBeNull();
  });

  it('otra organización nunca coincide, y dos tiendas tienen cada una sus productos', async () => {
    const a = await createStore('A');
    const b = await createStore('B', a.organization_id);
    const c = await createStore('C');
    const code = barcode();
    const doc = String(80_000_000 + ++sequence);
    const id = nit();
    for (const other of [b, c]) await product(other, { name: 'Igual', sku: 'IGUAL', barcode: code });
    await customer(c, { first_name: 'Igual', document_type: 'CC', document_number: doc });
    await db().suppliers.create({ data: { organization_id: c.organization_id, name: 'Igual', code: 'IGUAL', tax_id: id } });
    // A supplier only another store of the organization sees.
    await db().suppliers.create({ data: { organization_id: a.organization_id, store_id: b.store_id, name: 'De B', code: 'DE-B' } });

    const products = await preview(a, 'products', ['name', 'sku', 'barcode', 'base_price'], [['Igual', 'IGUAL', code, 1]]);
    const customers = await preview(a, 'customers', ['first_name', 'document_type', 'document_number'], [['Igual', 'CC', doc]]);
    const suppliers = await preview(a, 'suppliers', ['name', 'code', 'tax_id'], [['Igual', 'IGUAL', id], ['De B', 'DE-B', '']]);
    for (const p of [products, customers, suppliers]) {
      expect((await rowsOf(a, p)).every((r) => r.action === 'create' && r.issues.length === 0)).toBe(true);
    }
    expect((await load(a, products)).counters).toMatchObject({ created: 1, errors: 0 });
    expect(await db().products.count({ where: { sku: 'IGUAL', store_id: { in: [a.store_id, b.store_id, c.store_id] } } })).toBe(3);
  });

  // ─── La carga lo comprueba otra vez ─────────────────────────────────────

  it('lo que apareció entre la vista previa y la carga se omite como existente, sin crear su categoría', async () => {
    const a = await createStore('A');
    const code = barcode();
    const category = `Cat ${uid()}`;
    const p = await preview(
      a,
      'products',
      ['name', 'sku', 'barcode', 'base_price', 'category_names'],
      [['Tarde', 'T-1', code, 1, category], ['Cruzada', 'T-2', '7000', 1, ''], ['Libre', 'T-3', '', 1, '']],
    );
    expect(states(await rowsOf(a, p))).toEqual(['create', 'create', 'create']);
    const late = await product(a, { barcode: code });
    await product(a, { sku: 'T-2' });
    await product(a, { barcode: '7000' });
    const before = await photo([late.id]);
    const { counters, items } = await load(a, p);
    expect(counters).toMatchObject({ created: 1, updated: 0, skipped: 1, errors: 1 });
    expect(items.map((i) => i.entity)).toEqual(['products']);
    expect(await photo([late.id])).toBe(before);
    expect(await db().categories.count({ where: { store_id: a.store_id, name: category } })).toBe(0);
    const rows = await rowsOf(a, p);
    expect(rows[0].match).toMatchObject({ by: 'barcode', existing_id: late.id });
    expect(rows[1]).toMatchObject({ status: 'error', issues: expect.arrayContaining([expect.objectContaining({ code: 'match_conflict' })]) });

    const people = await preview(a, 'customers', ['first_name', 'email'], [['Eva', ''], ['Iván', `ivan-${uid()}@harness.test`]]);
    await customer(a, { first_name: 'Eva', last_name: '-' });
    expect((await load(a, people)).counters).toMatchObject({ created: 1, skipped: 1 });
    expect(await db().users.count({ where: { organization_id: a.organization_id, first_name: 'Eva' } })).toBe(1);

    const suppliers = await preview(a, 'suppliers', ['name', 'code'], [['Prov', 'PX']]);
    await db().suppliers.create({ data: { organization_id: a.organization_id, name: 'Otro', code: 'px' } });
    expect((await load(a, suppliers)).counters).toMatchObject({ created: 0, skipped: 1 });
  });

  it('al omitir una fila durante la carga se conserva el aviso de su SKU derivado', async () => {
    const a = await createStore('A');
    const code = barcode();
    const p = await preview(a, 'products', ['name', 'barcode', 'base_price'], [['Tarde', code, 1_000], ['Libre', barcode(), 1]]);
    await product(a, { name: 'Tarde', barcode: code });
    expect((await load(a, p)).counters).toMatchObject({ created: 1, skipped: 1, errors: 0 });
    const [row] = await rowsOf(a, p);
    expect(codes(row)).toEqual(['derived_key', 'already_exists']);
    expect(cell(row, '@sku')).toEqual({ column: '@sku', value: code, derived: true });
    expect(row.changes).toEqual([]);
  });

  it('si el escritor rechaza la página, la fila repetida sigue diciendo «Ya existe» y no cuenta como error', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'suppliers', ['name', 'code'], [['Tarde', 'T-1'], ['Falla', 'T-2']]);
    await db().suppliers.create({ data: { organization_id: a.organization_id, name: 'Otro', code: 'T-1' } });
    const handler = app.get(ImportTargetRegistry, { strict: false }).require('suppliers') as any;
    const failing = jest.spyOn(handler, 'applyPage').mockRejectedValue(new Error('rechazada'));
    // Only a page of an exact writer becomes row errors; the others stop the load.
    const undo = jest.replaceProperty(handler, 'undo', 'exact');
    try {
      expect((await load(a, p)).counters).toMatchObject({ created: 0, skipped: 1, errors: 1 });
    } finally {
      failing.mockRestore();
      undo.restore();
    }
    const rows = await rowsOf(a, p);
    expect(states(rows)).toEqual(['skip:code', 'create']);
    expect(codes(rows[0])).toEqual(['already_exists']);
    expect(rows.map((r) => r.status)).toEqual(['warning', 'error']);
  });

  it('el mismo SKU en dos hojas: se crea una vez y la otra fila dice por qué no, sin proponer un movimiento apagado', async () => {
    const a = await createStore('A');
    const [one, two] = await previewSheets(a, 'products', ['name', 'sku', 'base_price'], [[['Uno', 'H-1', 1]], [['Dos', 'H-1', 2]]]);
    expect((await load(a, one)).counters).toMatchObject({ created: 1, errors: 1 });
    expect(await db().products.count({ where: { store_id: a.store_id, sku: 'H-1' } })).toBe(1);
    const failed = [...(await rowsOf(a, one)), ...(await rowsOf(a, two))].filter((r) => r.status === 'error');
    expect(failed).toHaveLength(1);
    expect(failed[0].issues.map((i) => i.message)).toContain('Ya existe un producto con este SKU. La fila no se cargó y ese producto queda igual.');
  });

  it('ningún adaptador recibe `update`: una fila guardada así por un borrador viejo se crea o se omite', async () => {
    const a = await createStore('A');
    const p = await preview(a, 'suppliers', ['name', 'code'], [['Viejo', 'V-1']]);
    await db().import_staging_rows.updateMany({ where: { run_id: p.run.id }, data: { action: 'update', existing_id: 1 } });
    const handler = app.get(ImportTargetRegistry, { strict: false }).require('suppliers') as any;
    const received = jest.spyOn(handler, 'applyPage');
    const { items } = await load(a, p);
    expect((received.mock.calls[0][0] as any[]).map((r) => r.action)).toEqual(['create']);
    expect(items.map((i) => i.action)).toEqual(['created']);
    received.mockRestore();
  });

  // ─── Variante sin SKU (u6-25) y «lo importado» ──────────────────────────

  it('un producto con una sola variante sin SKU y con cantidad: usa su código de barras, o la variante queda con error', async () => {
    const a = await createStore('A');
    const code = barcode();
    const fields = ['name', 'sku', 'barcode', 'row_type', 'variant_size', 'base_price', 'stock_quantity', 'cost_price'];
    const p = await preview(a, 'products', fields, [
      ['Con barra', 'CB', '', '', '', 1_000, '', ''],
      ['', '', code, 'Variante', 'M', '', 5, 300],
      ['Sin nada', 'SN', '', '', '', 1_000, '', ''],
      ['', '', '', 'Variante', 'M', '', 5, 300],
    ]);
    const rows = await rowsOf(a, p);
    expect(rows.map((r) => r.action)).toEqual(['create', 'create', 'create', 'error']);
    expect(rows[3].issues).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'sku', code: 'required', message: expect.stringContaining('SKU de la variante') })]));

    const { items } = await load(a, p);
    const [variant] = await db().product_variants.findMany({ where: { products: { store_id: a.store_id } } });
    expect(variant).toMatchObject({ sku: code });
    expect(items.filter((i) => i.entity === 'product_variants').map((i) => i.entity_id)).toEqual([variant.id]);
    const stock = items.filter((i) => i.entity === 'inventory_adjustments');
    expect(stock).toHaveLength(1);
    expect(await db().stock_levels.findFirstOrThrow({ where: { product_variant_id: variant.id } })).toMatchObject({ quantity_on_hand: 5 });
    // The quantity is already a column of the product's own item.
    expect(stock[0].normalized_row).toEqual([{ row_ref: p.refs[1], data: {} }]);
  });

  it('categorías y marcas que ya existen se vinculan y no se editan', async () => {
    const a = await createStore('A');
    const category = await db().categories.create({ data: { store_id: a.store_id, name: 'Bebidas', slug: 'bebidas', description: 'mía' } });
    const brand = await db().brands.create({ data: { store_id: a.store_id, name: 'Postobón', slug: `pos-${uid()}`.toLowerCase(), description: 'mía' } });
    const p = await preview(a, 'products', ['name', 'sku', 'base_price', 'category_names', 'brand_name'], [['Gaseosa', 'G-1', 1, 'bebidas', 'POSTOBÓN']]);
    await load(a, p);
    const saved = await db().products.findFirstOrThrow({ where: { store_id: a.store_id, sku: 'G-1' }, include: { product_categories: true } });
    expect(saved.brand_id).toBe(brand.id);
    expect(saved.product_categories.map((c: any) => c.category_id)).toEqual([category.id]);
    expect(await db().categories.findUniqueOrThrow({ where: { id: category.id } })).toEqual(category);
    expect(await db().brands.findUniqueOrThrow({ where: { id: brand.id } })).toEqual(brand);
  });

  // ─── u5-24 · buscar repetidos sin comparar uno por uno ──────────────────

  it('una lista larga encuentra lo mismo que cada fila sola: tildes, dígito de verificación, razón social, correo en mayúsculas y otra organización', async () => {
    const [a, b] = [await createStore('A'), await createStore('B')];
    const { computeNitDv } = await import('@common/utils/nit.util');
    const [plainNit, dottedNit, otherNit] = [nit(), nit(), nit()];
    const tag = uid();
    await customer(a, { first_name: 'José', last_name: 'Ñáñez' });
    await customer(a, { first_name: 'X', last_name: '-', legal_name: `Café ${tag} S.A.S.`, document_type: 'NIT', document_number: plainNit });
    await customer(a, { document_type: 'CC', document_number: `CE${tag}`, email: `Mayus-${tag}@Harness.test` });
    // Staff of the organization: not a customer, but the email is taken.
    await db().users.create({
      data: { organization_id: a.organization_id, username: `emp-${tag}`, email: `Empleado-${tag}@harness.test`, first_name: 'E', last_name: 'M', password: 'x', state: 'active' },
    });
    await customer(b, { email: `ajeno-${tag}@harness.test`, document_type: 'NIT', document_number: otherNit });
    const fields = ['document_number', 'first_name', 'last_name', 'legal_name', 'email', 'person_type'];
    const list: Cells[] = [
      ['', 'jose', 'ÑAÑEZ', '', '', ''],
      [`${plainNit}-${computeNitDv(plainNit)}`, '', '', 'Otra razón', '', 'JURIDICA'],
      ['', '', '', `CAFE ${tag} S.A.S.`, '', 'JURIDICA'],
      [`ce${tag}`, 'Uno', 'Dos', '', '', ''],
      ['', 'Tres', 'Cuatro', '', `MAYUS-${tag}@harness.TEST`, ''],
      ['', 'Cinco', 'Seis', '', `EMPLEADO-${tag}@harness.test`, ''],
      ['', 'Siete', 'Ocho', '', `ajeno-${tag}@harness.test`, ''],
      [otherNit, '', '', 'De la otra', '', 'JURIDICA'],
      ...Array.from({ length: 12 }, (_, i): Cells => [nit(), `Nuevo ${tag}`, `N${i}`, '', `nuevo-${tag}-${i}@harness.test`, '']),
    ];
    const said = (row: StagingRowView) => [states([row])[0], codes(row)];
    const whole = (await rowsOf(a, await preview(a, 'customers', fields, list))).map(said);
    const alone: unknown[] = [];
    for (const cells of list) alone.push(said((await rowsOf(a, await preview(a, 'customers', fields, [cells])))[0]));
    expect(whole).toEqual(alone);
    expect(whole.slice(0, 8).map(([state]) => state)).toEqual(['skip:name', 'skip:document', 'skip:name', 'skip:document', 'skip:email', 'error', 'create', 'create']);
    expect(whole[5][1]).toContain('email_in_use');

    const code = `Cód-${tag}`;
    await db().suppliers.createMany({
      data: [
        { organization_id: a.organization_id, store_id: a.store_id, name: 'Panadería Ñandú', code, tax_id: `${dottedNit.replace(/(\d{3})(\d{3})(\d{3})/, '$1.$2.$3')}-${computeNitDv(dottedNit)}` },
        { organization_id: b.organization_id, store_id: b.store_id, name: 'Ajeno', code: `AJ-${tag}`, tax_id: otherNit },
      ],
    });
    const vendors: Cells[] = [
      [code.toUpperCase(), 'Uno', ''],
      [`N1-${tag}`, 'Dos', dottedNit],
      ['', 'panaderia  ñandu', ''],
      [`aj-${tag}`, 'Tres', otherNit],
      ...Array.from({ length: 12 }, (_, i): Cells => [`P${i}-${tag}`, `Proveedor ${tag} ${i}`, nit()]),
    ];
    const vendorsWhole = (await rowsOf(a, await preview(a, 'suppliers', ['code', 'name', 'tax_id'], vendors))).map(said);
    const vendorsAlone: unknown[] = [];
    for (const cells of vendors) vendorsAlone.push(said((await rowsOf(a, await preview(a, 'suppliers', ['code', 'name', 'tax_id'], [cells])))[0]));
    expect(vendorsWhole).toEqual(vendorsAlone);
    expect(vendorsWhole.slice(0, 4).map(([state]) => state)).toEqual(['skip:code', 'skip:nit', 'skip:name', 'create']);
  });

  it.each([
    { target: 'suppliers' as const, fields: ['code', 'name'], cells: (key: string): Cells => [key, 'Nombre'] },
    { target: 'products' as const, fields: ['sku', 'name', 'base_price'], cells: (key: string): Cells => [key, `Nombre ${key}`, 1] },
    { target: 'customers' as const, fields: ['document_number', 'document_type', 'first_name'], cells: (key: string): Cells => [key, 'PA', 'Nombre'] },
  ])('$target: el registro de cada llave es el mismo en una página larga y fila por fila, solo de su tienda y sin comodines', async ({ target, fields, cells }) => {
    const [a, b] = [await createStore('A'), await createStore('B')];
    const tag = uid().toUpperCase();
    const save = async (store: SpecStore, key: string): Promise<number> => {
      if (target === 'products') return (await product(store, { sku: key })).id;
      if (target === 'customers') return (await customer(store, { document_type: 'PA', document_number: key })).id;
      return (await db().suppliers.create({ data: { organization_id: store.organization_id, store_id: store.store_id, name: key, code: key } })).id;
    };
    const saved: number[] = [];
    for (let i = 0; i < 12; i += 1) saved.push(await save(a, `K${tag}X${i}`));
    await save(b, `OTRA${tag}`);
    // `_` is any letter for ILIKE, and never a match here.
    const keys = [...saved.map((_, i) => `k${tag.toLowerCase()}x${i}`), `OTRA${tag}`, `K${tag}_1`];
    const p = await preview(a, target, fields, keys.map(cells));
    const stored: any[] = await db().import_staging_rows.findMany({ where: { table_id: p.table_id }, orderBy: { id: 'asc' } });
    const rows = stored.map((r) => ({ ...r, id: Number(r.id), table_id: String(r.table_id), action: 'create', status: 'valid', existing_id: null, issues: [] }));
    const handler = app.get(ImportTargetRegistry, { strict: false }).require(target) as any;
    const scope = { table_id: String(p.table_id), run_id: p.run.id, movement: 'upsert' };
    // It also answers for the rows that share a key with the asked ones.
    const found = async (asked: any[]) => {
      const answers = await inStore<any[]>(a, () => handler.validateRows(asked, scope));
      return asked.map((row) => answers.find((v) => String(v.row_id) === String(row.id))?.existing_id ?? null);
    };
    const whole = await found(rows);
    expect(whole).toEqual([...saved, null, null]);
    const alone: unknown[] = [];
    for (const row of rows) alone.push(...(await found([row])));
    expect(alone).toEqual(whole);
  });

  it('un SKU en dos hojas: el aviso nombra la que se carga primero, también cuando ese orden no es el de las hojas', async () => {
    const a = await createStore('A');
    const sku = `DH-${uid()}`;
    const [one, two] = await previewSheets(a, 'products', ['name', 'sku', 'base_price'], [[['Uno', sku, 1]], [['Dos', sku, 2]]]);
    const warned = async () => [await rowsOf(a, one), await rowsOf(a, two)].map(([row]) => row.issues.find((i) => i.code === 'sku_repeated_in_file')?.message);
    expect(await warned()).toEqual([undefined, expect.stringContaining('fila 2 de «Hoja 1», que se carga primero')]);
    // The order of a load that already started.
    await db().import_tables.update({ where: { id: one.table_id }, data: { apply_order: 2 } });
    await db().import_tables.update({ where: { id: two.table_id }, data: { apply_order: 1 } });
    await inStore(a, async () => validation.revalidateTable(await current(one), one.table_id));
    expect(await warned()).toEqual([expect.stringContaining('fila 2 de «Hoja 2», que se carga primero'), undefined]);
  });

  it('el mismo proveedor en dos hojas: una dice que la otra va primero y la otra que va después', async () => {
    const a = await createStore('A');
    const [id, code] = [nit(), `PR-${uid()}`];
    const [one, two] = await previewSheets(a, 'suppliers', ['name', 'code', 'tax_id'], [[['Granos', code, id]], [['Granos', code, id]]]);
    const warned = [await rowsOf(a, one), await rowsOf(a, two)].map(([row]) => row.issues.find((i) => i.code === 'tax_id_repeated_in_file')?.message);
    expect(warned).toEqual([expect.stringContaining('se carga después. Si es el mismo, excluye solo una'), expect.stringContaining('se carga primero. Si es el mismo, excluye solo una')]);
  });

  it('el aviso de repetido entre dos hojas aparece y se va igual al editar en cualquiera de las dos', async () => {
    const a = await createStore('A');
    const [sku, other] = [`E-${uid()}`, `E-${uid()}`];
    const [one, two] = await previewSheets(a, 'products', ['name', 'sku', 'base_price'], [[['Uno', sku, 1]], [['Dos', other, 2]]]);
    const warned = async () => [await rowsOf(a, one), await rowsOf(a, two)].map(([row]) => codes(row).includes('sku_repeated_in_file'));
    expect(await warned()).toEqual([false, false]);
    await edit(a, two, 0, { '1': sku });
    expect(await warned()).toEqual([false, true]);
    await edit(a, one, 0, { '1': other });
    expect(await warned()).toEqual([false, false]);
    await edit(a, one, 0, { '1': sku });
    expect(await warned()).toEqual([false, true]);
    await edit(a, two, 0, { '1': other });
    expect(await warned()).toEqual([false, false]);
  });

  // ─── Conteos ─────────────────────────────────────────────────────────────

  /** A product with 7 units in the warehouse of the store. */
  async function counted(store: SpecStore): Promise<any> {
    const created = await product(store);
    const location = await db().inventory_locations.findFirstOrThrow({ where: { store_id: store.store_id } });
    await db().stock_levels.create({ data: { product_id: created.id, location_id: location.id, quantity_on_hand: 7, quantity_available: 7, quantity_reserved: 0 } });
    return created;
  }
  const onHand = async (p: any) => Number((await db().stock_levels.findFirstOrThrow({ where: { product_id: p.id } })).quantity_on_hand);

  it('un producto repetido en una hoja de conteo: «Quedarme con la última» carga la última', async () => {
    const a = await createStore('A');
    const [twice, once] = [await counted(a), await counted(a)];
    const [p] = await previewSheets(a, 'inventory_adjustments', ['sku', 'quantity'], [[[twice.sku, 8], [once.sku, 10], [twice.sku, 12]]], 'stock_count');
    const rows = await rowsOf(a, p);
    expect(rows.map((row) => [row.action, codes(row).includes('duplicate_in_file')])).toEqual([['skip', true], ['create', false], ['create', false]]);
    // Reading the table again says the same.
    await inStore(a, async () => validation.revalidateTable(await current(p), p.table_id));
    expect((await rowsOf(a, p)).map((row) => row.action)).toEqual(['skip', 'create', 'create']);
    await load(a, p);
    expect([await onHand(twice), await onHand(once)]).toEqual([12, 10]);
  });

  it('un producto contado en dos hojas: la segunda avisa que queda solo su cantidad', async () => {
    const a = await createStore('A');
    const [both, alone] = [await counted(a), await counted(a)];
    const [one, two] = await previewSheets(a, 'inventory_adjustments', ['sku', 'quantity'], [[[both.sku, 5], [alone.sku, 2]], [[both.sku, 4]]], 'stock_count');
    const warned = async () => [...(await rowsOf(a, one)), ...(await rowsOf(a, two))].map((row) => row.issues.find((i) => i.code === 'counted_in_another_sheet')?.message);
    expect(await warned()).toEqual([undefined, undefined, expect.stringContaining('fila 2 de «Hoja 1»')]);
    await exclude(a, one, 0, true);
    expect(await warned()).toEqual([undefined, undefined, undefined]);
  });

  it('un producto contado en dos archivos avisa, y deja de avisar cuando se quita el otro archivo', async () => {
    const a = await createStore('A');
    const p = await counted(a);
    const [one] = await previewSheets(a, 'inventory_adjustments', ['sku', 'quantity'], [[[p.sku, 10]]], 'stock_count');
    const run = await current(one);
    const tenant = { store_id: a.store_id, organization_id: a.organization_id };
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'conteo-mostrador.csv', sha256: 'b'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    const two = await addSheet(a, run, source.id, 'inventory_adjustments', ['sku', 'quantity'], [[p.sku, 5]], 1, 'stock_count');
    const warned = async () => [...(await rowsOf(a, one)), ...(await rowsOf(a, two))].map((row) => row.issues.find((i) => i.code === 'counted_in_another_sheet')?.message);
    expect(await warned()).toEqual([undefined, expect.stringContaining('fila 2 del archivo «lista.xlsx», hoja «Hoja 1»')]);
    await db().import_staging_rows.deleteMany({ where: { table_id: one.table_id } });
    await inStore(a, async () => validation.syncFileRepeats(await current(two)));
    expect((await rowsOf(a, two))[0].issues.map((i) => i.code)).not.toContain('counted_in_another_sheet');
  });

  it('en una hoja, el mismo SKU escrito «AB» y «ab» lejos uno del otro también avisa', async () => {
    const a = await createStore('A');
    const p = await counted(a);
    const far = Array.from({ length: 520 }, (_, i): Cells => [`NO-EXISTE-${i}`, 1]);
    const [sheet] = await previewSheets(a, 'inventory_adjustments', ['sku', 'quantity'], [[[p.sku.toUpperCase(), 10], ...far, [p.sku.toLowerCase(), 5]]], 'stock_count');
    const last = await db().import_staging_rows.findFirstOrThrow({ where: { table_id: sheet.table_id }, orderBy: { row_number: 'desc' } });
    expect(last.errors.map((i: any) => i.message)).toEqual([expect.stringContaining('contado en la fila 2:')]);
  });

  it('un ajuste suma: el mismo producto en dos hojas no avisa nada', async () => {
    const a = await createStore('A');
    const p = await counted(a);
    const sheets = await previewSheets(a, 'inventory_adjustments', ['sku', 'quantity'], [[[p.sku, 5], [p.sku, 1]], [[p.sku, 4]]], 'stock_adjustment');
    const rows = (await Promise.all(sheets.map((sheet) => rowsOf(a, sheet)))).flat();
    expect(rows.map((row) => [row.action, codes(row).filter((code) => /duplicate|another_sheet/.test(code))])).toEqual([['create', []], ['create', []], ['create', []]]);
  });
});
